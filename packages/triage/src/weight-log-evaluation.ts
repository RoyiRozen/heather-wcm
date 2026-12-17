/**
 * Weight log evaluation, persistence, and optional auto-escalation.
 * Voice calls evaluate synchronously (using phase-cached prior weight), then persist async.
 */

import type { Patient, WeightLog } from '../../storage/src/db';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { weightLogRepository } from '../../storage/src/repositories/weight-log-repository';
import { devPatientTestingRepository } from '../../storage/src/repositories/dev-patient-testing-repository';
import { createLogger } from '../../common/src/logger';
import type { CreateEscalationToolResult } from './escalation-prompts';
import {
  classifyDanielsWeightGain,
  DANIELS_WEIGHT_YELLOW_MULTI_DAY_HOURS,
  DANIELS_WEIGHT_YELLOW_ONE_DAY_HOURS,
} from './weight-gain-policy';

const logger = createLogger('weight-log-evaluation');

export const WEIGHT_GAIN_ESCALATION_PROMPT_TYPE = 'weight-gain-rapid';

// Plausible adult weight range. Values outside this band are almost certainly a
// mis-heard/mis-typed number (ASR "one ninety" → 119, a dropped digit, etc.).
// We refuse to escalate or persist them so a garbage reading can neither fabricate
// an escalation nor poison the baseline for the next real comparison.
export const MIN_PLAUSIBLE_WEIGHT_LBS = 50;
export const MAX_PLAUSIBLE_WEIGHT_LBS = 600;
export const MAX_UNCONFIRMED_WEIGHT_CHANGE_LBS = 10;
export const MAX_TRANSCRIPT_WEIGHT_DIFFERENCE_LBS = 5;
// Same gate as MAX_UNCONFIRMED_WEIGHT_CHANGE_LBS, but measured against the
// patient's baseline so it still fires when the previous-reading lookup comes back
// empty. A 250 lb reading was persisted against a 150 lb baseline on 2026-07-29
// precisely because there was no previous row to compare with: 250 is inside the
// plausible band, so nothing else objected, and the bogus row then became the
// comparison point for every later reading. Wider than the previous-reading gate
// because real baseline drift over a long enrollment is legitimate.
export const MAX_UNCONFIRMED_BASELINE_CHANGE_LBS = 25;

// Window bounds applied when the ONLY comparison available is the patient's
// baseline (discharge) weight — the Day 0 case, where no reading has been logged
// yet. Escalation used to compare weight_logs rows to each other exclusively, so
// "I'm up five pounds since I got home" on the first call produced no alert at
// all: there was no second row to subtract from.
//
// A baseline is a real measurement with a real date, so it is a legitimate
// comparison — but only while it is still recent enough to describe acute fluid
// gain. Older than the multi-day window and a drift from discharge weight says
// nothing about the last few days, so we decline to use it rather than page the
// team (MAX). Fresher than a day and we apply the stricter one-day threshold
// instead of dividing by a near-zero interval (MIN).
export const MIN_BASELINE_COMPARISON_WINDOW_HOURS = DANIELS_WEIGHT_YELLOW_ONE_DAY_HOURS;
export const MAX_BASELINE_COMPARISON_WINDOW_HOURS = DANIELS_WEIGHT_YELLOW_MULTI_DAY_HOURS;

export function isPlausibleWeightLbs(weightLbs: number): boolean {
  return (
    Number.isFinite(weightLbs) &&
    weightLbs >= MIN_PLAUSIBLE_WEIGHT_LBS &&
    weightLbs <= MAX_PLAUSIBLE_WEIGHT_LBS
  );
}

export type WeightSnapshot = {
  weightLbs: number;
  loggedAt: string;
  baselineWeightLbs: number | null;
  source?: string;
};

export type WeightLogEvaluation = {
  newWeightLbs: number;
  reportedAt: string;
  previous: WeightSnapshot | null;
  changeFromPrevious: number | null;
  changeFromBaseline: number | null;
  hoursSincePrevious: number | null;
  matchedComparison: WeightSnapshot | null;
  matchedGainLbs: number | null;
  matchedWindowHours: number | null;
  triageZone: 'yellow' | null;
  alertTriggered: boolean;
  escalationRecommended: boolean;
  escalationLevel: 'emergency' | 'urgent' | 'moderate' | null;
  escalationPromptType: typeof WEIGHT_GAIN_ESCALATION_PROMPT_TYPE | null;
  previousLoggedAtDisplay: string | null;
  message: string;
  persistence: 'sync' | 'async';
  // True when the reported weight is outside the plausible range — the value is
  // not escalated and not persisted; the assistant should ask the patient to re-confirm.
  needsConfirmation: boolean;
  confirmationReason:
    | 'implausible'
    | 'transcript_mismatch'
    /** A weight was reported but the patient never said a number (2026-08-25). */
    | 'no_transcript_evidence'
    | 'large_change'
    | 'baseline_jump'
    | null;
  transcribedWeightLbs: number | null;
  transcribedWeightCandidatesLbs: number[];
};

function isConcerningWeightGainWithinWindow(
  changeFromPrevious: number | null,
  hoursSincePrevious: number | null
): boolean {
  if (
    changeFromPrevious == null ||
    hoursSincePrevious == null ||
    !Number.isFinite(hoursSincePrevious) ||
    hoursSincePrevious <= 0
  ) {
    return false;
  }

  return classifyDanielsWeightGain({
    gainLbs: changeFromPrevious,
    hours: hoursSincePrevious,
  }) === 'yellow';
}

function parseWeightLbs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = parseFloat(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function snapshotFromLog(
  log: WeightLog,
  baselineWeightLbs: number | null
): WeightSnapshot {
  return {
    weightLbs: parseFloat(String(log.weightLbs)),
    loggedAt: new Date(log.loggedAt).toISOString(),
    baselineWeightLbs,
    source: log.source ?? undefined,
  };
}

/**
 * Build a comparison snapshot from the patient's baseline (discharge) weight, for
 * use when no measured reading exists to compare against. Returns null when the
 * baseline is missing, non-numeric, or too old to describe an acute change — see
 * MIN/MAX_BASELINE_COMPARISON_WINDOW_HOURS.
 *
 * The returned snapshot's loggedAt is the clamped comparison instant, not the raw
 * anchor date, so the caller's window arithmetic lands inside the Daniels tiers.
 */
export function buildBaselineComparisonSnapshot(params: {
  baselineWeightLbs: number | null;
  baselineAsOf: Date | string | null | undefined;
  reportedAt: Date;
}): WeightSnapshot | null {
  const { baselineWeightLbs, baselineAsOf, reportedAt } = params;
  if (baselineWeightLbs == null || !isPlausibleWeightLbs(baselineWeightLbs)) return null;
  if (baselineAsOf == null) return null;

  const anchor = new Date(baselineAsOf);
  if (Number.isNaN(anchor.getTime())) return null;

  const rawWindowHours = (reportedAt.getTime() - anchor.getTime()) / (1000 * 60 * 60);
  // A baseline stamped after the reading (clock skew, a back-dated discharge
  // record) cannot describe a gain — decline rather than invent a window.
  if (rawWindowHours < 0) return null;
  if (rawWindowHours > MAX_BASELINE_COMPARISON_WINDOW_HOURS) return null;

  const windowHours = Math.max(rawWindowHours, MIN_BASELINE_COMPARISON_WINDOW_HOURS);
  return {
    weightLbs: baselineWeightLbs,
    loggedAt: new Date(reportedAt.getTime() - windowHours * 60 * 60 * 1000).toISOString(),
    baselineWeightLbs,
    source: 'baseline',
  };
}

export function formatWeightLoggedAtForPrompt(
  loggedAtIso: string,
  language: 'en' | 'es' = 'en',
  referenceNow: Date = new Date()
): string {
  const date = new Date(loggedAtIso);
  if (Number.isNaN(date.getTime())) return loggedAtIso;

  const now = referenceNow;
  const daysAgo = Math.max(
    0,
    Math.floor((now.getTime() - date.getTime()) / (1000 * 60 * 60 * 24))
  );

  const datePart = date.toLocaleDateString(language === 'es' ? 'es-US' : 'en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });

  if (daysAgo === 0) {
    return language === 'es' ? `${datePart} (hoy)` : `${datePart} (today)`;
  }
  if (daysAgo === 1) {
    return language === 'es' ? `${datePart} (ayer)` : `${datePart} (yesterday)`;
  }
  return language === 'es'
    ? `${datePart} (hace ${daysAgo} días)`
    : `${datePart} (${daysAgo} days ago)`;
}

/**
 * MED-6: a spoken "271" transcribed as 71 was logged as a 199 lb overnight
 * loss. The transcript cross-check catches it server-side, but a read-back also
 * catches it in the conversation — and reads as ordinary care rather than a
 * machine double-checking itself.
 */
export const WEIGHT_DIGIT_READBACK_RULE_EN =
  'If the weight you heard differs from the last recorded weight by more than about 10 lb, read the number back one digit at a time ("that is two-seven-one, is that right?") and wait for confirmation BEFORE logging it. Mis-heard numbers are common on the phone.';

export const WEIGHT_DIGIT_READBACK_RULE_ES =
  'Si el peso que escuchaste difiere del último peso registrado en más de unas 10 libras, repite el número dígito por dígito ("es dos-siete-uno, ¿correcto?") y espera confirmación ANTES de registrarlo. Es común escuchar mal los números por teléfono.';

export function buildAssessmentWeightPromptBlock(
  snapshot: WeightSnapshot,
  language: 'en' | 'es' = 'en'
): string {
  const when = formatWeightLoggedAtForPrompt(snapshot.loggedAt, language);
  if (language === 'es') {
    return `=== ÚLTIMO PESO REGISTRADO (úsalo al hablar de peso; no preguntes como si no lo supieras) ===
Último peso en el expediente: ${snapshot.weightLbs} lb el ${when}.
Menciónalo con naturalidad antes de pedir el peso de hoy.
${WEIGHT_DIGIT_READBACK_RULE_ES}`;
  }
  return `=== LAST RECORDED WEIGHT (use when discussing weight; do not ask as if unknown) ===
Last weight on file: ${snapshot.weightLbs} lb on ${when}.
When you reach the weight check, mention this prior weight before asking for the patient's most recent or today's weight.
${WEIGHT_DIGIT_READBACK_RULE_EN}`;
}

/**
 * Load the latest weight log for assessment-phase caching.
 *
 * Trial/demo-patient upkeep is intentionally NOT done here: it already runs at
 * call placement (voice route) and on dashboard load, so re-running the
 * (advisory-locked) demo reseed on the live weight path only added latency.
 */
export async function loadWeightSnapshotForPatient(
  patientId: string,
  options: { useDevPatientClock?: boolean } = {}
): Promise<WeightSnapshot | null> {
  const patient = await patientRepository.findById(patientId);
  if (!patient) return null;

  const asOf = await devPatientTestingRepository.nowForPatient(patientId, {
    useDevOverride: options.useDevPatientClock === true,
  });

  const latest = await weightLogRepository.findLatestByPatientId(patientId, { asOf });
  if (!latest) return null;

  const baseline = patient.baselineWeightLbs
    ? parseFloat(String(patient.baselineWeightLbs))
    : null;

  return snapshotFromLog(latest, Number.isNaN(baseline!) ? null : baseline);
}

export interface PatientWeightContext {
  /** The latest MEASURED reading — the only thing cachedWeightSnapshot may hold. */
  latest: WeightSnapshot | null;
  /** The discharge/clinician baseline on file, independent of any log rows. */
  baseline: {
    weightLbs: number;
    asOf: Date | null;
    source: string | null;
  } | null;
}

/**
 * 4.1 (2026-08-20): the discharge weight IS stored, but the old snapshot
 * loader returned null until a weight_logs row existed — so the prompt said
 * "No prior weight on file, ask for a baseline" to a patient whose summary
 * carried one. This loader returns both halves.
 */
export async function loadWeightContextForPatient(
  patientId: string,
  options: { useDevPatientClock?: boolean } = {}
): Promise<PatientWeightContext> {
  const patient = await patientRepository.findById(patientId);
  if (!patient) return { latest: null, baseline: null };

  const asOf = await devPatientTestingRepository.nowForPatient(patientId, {
    useDevOverride: options.useDevPatientClock === true,
  });
  const latestLog = await weightLogRepository.findLatestByPatientId(patientId, { asOf });

  const baselineNum =
    patient.baselineWeightLbs != null && patient.baselineWeightLbs !== ''
      ? parseFloat(String(patient.baselineWeightLbs))
      : null;
  const baseline =
    baselineNum != null && !Number.isNaN(baselineNum)
      ? {
          weightLbs: baselineNum,
          asOf: patient.baselineWeightAsOf ?? patient.dischargeDate ?? null,
          source: patient.baselineWeightSource ?? null,
        }
      : null;

  return {
    latest: latestLog ? snapshotFromLog(latestLog, baselineNum) : null,
    baseline,
  };
}

/**
 * Prompt block from the full weight context. With no daily reading yet, the
 * discharge weight is the anchor Heather NAMES — never "ask for a baseline".
 */
export function buildWeightPromptBlockFromContext(
  context: PatientWeightContext,
  language: 'en' | 'es' = 'en',
  now: Date = new Date()
): string {
  const readback = language === 'es' ? WEIGHT_DIGIT_READBACK_RULE_ES : WEIGHT_DIGIT_READBACK_RULE_EN;
  const baselineDate = context.baseline?.asOf
    ? formatWeightLoggedAtForPrompt(new Date(context.baseline.asOf).toISOString(), language, now)
    : language === 'es'
      ? 'fecha no registrada'
      : 'date not recorded';

  if (!context.latest && context.baseline) {
    const w = context.baseline.weightLbs;
    return language === 'es'
      ? `=== PESO ===\nPeso de alta en el expediente: ${w} lb (medido ${baselineDate}). Aún no hay lectura diaria. Menciónelo antes de preguntar: "Al alta usted pesaba ${w} — ¿cuál es el número de hoy?" No llame a la lectura de hoy una primera línea base.\n${readback}`
      : `=== WEIGHT ===\nDischarge weight on file: ${w} lb (measured ${baselineDate}). No daily reading yet. Mention it before asking: "At discharge you were ${w} — what's today's number?" Do not call today's reading a first baseline.\n${readback}`;
  }

  if (context.latest && context.baseline) {
    const when = formatWeightLoggedAtForPrompt(context.latest.loggedAt, language, now);
    return language === 'es'
      ? `=== PESO ===\nÚltima lectura ${context.latest.weightLbs} lb el ${when}. Peso de alta ${context.baseline.weightLbs} lb (${baselineDate}). Enmarque el número de hoy contra ambos.\n${readback}`
      : `=== WEIGHT ===\nLast reading ${context.latest.weightLbs} lb on ${when}. Discharge weight ${context.baseline.weightLbs} lb (${baselineDate}). Frame today's number against both.\n${readback}`;
  }

  if (context.latest) {
    const when = formatWeightLoggedAtForPrompt(context.latest.loggedAt, language, now);
    return language === 'es'
      ? `=== ÚLTIMO PESO REGISTRADO (úsalo al hablar de peso; no preguntes como si no lo supieras) ===\nÚltimo peso en el expediente: ${context.latest.weightLbs} lb el ${when}.\nMenciónalo con naturalidad antes de pedir el peso de hoy.\n${WEIGHT_DIGIT_READBACK_RULE_ES}`
      : `=== LAST RECORDED WEIGHT (use when discussing weight; do not ask as if unknown) ===\nLast weight on file: ${context.latest.weightLbs} lb on ${when}.\nWhen you reach the weight check, mention this prior weight before asking for the patient's most recent or today's weight.\n${WEIGHT_DIGIT_READBACK_RULE_EN}`;
  }

  return language === 'es'
    ? "=== ÚLTIMO PESO REGISTRADO ===\nNo hay un peso previo en el expediente. Pida el peso de hoy como lectura inicial."
    : "=== LAST RECORDED WEIGHT ===\nNo prior weight on file. Ask for today's weight as a baseline reading.";
}

export async function buildAssessmentWeightPromptBlockForPatient(
  patientId: string,
  snapshot: WeightSnapshot,
  language: 'en' | 'es' = 'en',
  options: { useDevPatientClock?: boolean } = {}
): Promise<string> {
  const now = await devPatientTestingRepository.nowForPatient(patientId, {
    useDevOverride: options.useDevPatientClock === true,
  });
  const when = formatWeightLoggedAtForPrompt(snapshot.loggedAt, language, now);
  return language === 'es'
    ? `=== ÚLTIMO PESO REGISTRADO (úsalo al hablar de peso; no preguntes como si no lo supieras) ===\nÚltimo peso en el expediente: ${snapshot.weightLbs} lb el ${when}.\nMenciónalo con naturalidad antes de pedir el peso de hoy.\n${WEIGHT_DIGIT_READBACK_RULE_ES}`
    : `=== LAST RECORDED WEIGHT (use when discussing weight; do not ask as if unknown) ===\nLast weight on file: ${snapshot.weightLbs} lb on ${when}.\nWhen you reach the weight check, mention this prior weight before asking for the patient's most recent or today's weight.\n${WEIGHT_DIGIT_READBACK_RULE_EN}`;
}

export function evaluateWeightChange(params: {
  newWeightLbs: number;
  reportedAt?: Date;
  patient: Pick<Patient, 'baselineWeightLbs'>;
  cachedPrevious?: WeightSnapshot | null;
  comparisonCandidates?: WeightSnapshot[];
  /**
   * When the baseline weight was taken (discharge date, else enrollment). Enables
   * the baseline fallback comparison for patients with no logged reading yet.
   * Omit to keep the previous behaviour of comparing measured readings only.
   */
  baselineAsOf?: Date | string | null;
}): WeightLogEvaluation {
  const reportedAt = params.reportedAt ?? new Date();
  const baseline =
    params.patient.baselineWeightLbs != null && params.patient.baselineWeightLbs !== ''
      ? parseFloat(String(params.patient.baselineWeightLbs))
      : null;

  const previous = params.cachedPrevious ?? null;

  let changeFromBaseline: number | null = null;
  if (baseline != null && !Number.isNaN(baseline)) {
    changeFromBaseline = params.newWeightLbs - baseline;
  }

  let changeFromPrevious: number | null = null;
  let hoursSincePrevious: number | null = null;
  let alertTriggered = false;

  if (previous) {
    changeFromPrevious = params.newWeightLbs - previous.weightLbs;
    hoursSincePrevious =
      (reportedAt.getTime() - new Date(previous.loggedAt).getTime()) / (1000 * 60 * 60);
  }

  const measuredCandidates = [
    ...(previous ? [previous] : []),
    ...(params.comparisonCandidates ?? []),
  ].filter(
    (candidate, index, all) =>
      all.findIndex((other) => other.loggedAt === candidate.loggedAt) === index
  );

  // 4.1 (2026-08-20): the discharge baseline joins the comparison ALONGSIDE
  // measured readings whenever its date is inside the Daniels 168 h window —
  // it no longer needs "no reading on file". `matched` still takes the single
  // largest gain, so there is still exactly one alert (never a second one for
  // the baseline next to a measured hit).
  const baselineCandidate = buildBaselineComparisonSnapshot({
    baselineWeightLbs: baseline != null && !Number.isNaN(baseline) ? baseline : null,
    baselineAsOf: params.baselineAsOf ?? null,
    reportedAt,
  });
  const candidates = [...measuredCandidates, ...(baselineCandidate ? [baselineCandidate] : [])];
  const matchingComparisons = candidates
    .map((candidate) => {
      const gainLbs = params.newWeightLbs - candidate.weightLbs;
      const windowHours =
        (reportedAt.getTime() - new Date(candidate.loggedAt).getTime()) / (1000 * 60 * 60);
      return { candidate, gainLbs, windowHours };
    })
    .filter(({ gainLbs, windowHours }) =>
      isConcerningWeightGainWithinWindow(gainLbs, windowHours)
    )
    .sort((left, right) => right.gainLbs - left.gainLbs);
  const matched = matchingComparisons[0] ?? null;
  const escalationRecommended = matched != null;
  alertTriggered = escalationRecommended;

  // Concerning weight gain is YELLOW/urgent when it meets a time-bounded
  // threshold on its own. The numbers live in weight-gain-policy.ts and are
  // applied by classifyDanielsWeightGain — do not restate them here; this
  // comment previously said ">=4-5 lb over a few days", which stopped being the
  // operational threshold on 2026-08-13 (now >=3 lb over a week, MED-32).
  // Reserve emergency only for weight gain clustered with severe associated
  // symptoms, handled by the escalation triage flow.
  const escalationLevel: 'emergency' | 'urgent' | 'moderate' | null = escalationRecommended
    ? 'urgent'
    : null;
  const escalationPromptType = escalationRecommended ? WEIGHT_GAIN_ESCALATION_PROMPT_TYPE : null;

  // With no measured prior reading, the escalation (if any) was derived from the
  // baseline, so report the baseline's anchor date rather than "nothing on file".
  const escalatedOnBaseline = matched?.candidate.source === 'baseline';
  const previousLoggedAtDisplay = previous
    ? formatWeightLoggedAtForPrompt(previous.loggedAt)
    : escalatedOnBaseline
      ? formatWeightLoggedAtForPrompt(matched!.candidate.loggedAt)
      : null;

  let message: string;
  if (escalationRecommended && matched) {
    const delta = `${matched.gainLbs >= 0 ? '+' : ''}${matched.gainLbs.toFixed(1)} lb over ${Math.round(matched.windowHours)} hours`;
    const comparedWith = escalatedOnBaseline
      ? `no reading logged yet, compared against baseline weight ${matched.candidate.weightLbs} lb from ${previousLoggedAtDisplay}`
      : `last on file ${previous?.weightLbs ?? matched.candidate.weightLbs} lb on ${previousLoggedAtDisplay}`;
    message =
      `Recorded ${params.newWeightLbs} lb (${delta}, ${comparedWith}). ` +
      `ESCALATION RECOMMENDED: this meets the concerning weight-gain window. Call create_escalation immediately with promptType="${WEIGHT_GAIN_ESCALATION_PROMPT_TYPE}", level="urgent" without first claiming an alert. Wait for its result, then acknowledge a confirmed success once. Follow-ups come from the escalation handoff.`;
  } else if (!previous) {
    message =
      changeFromBaseline != null
        ? `Recorded ${params.newWeightLbs} lb (${changeFromBaseline >= 0 ? '+' : ''}${changeFromBaseline.toFixed(1)} lb since the discharge/baseline weight of ${baseline} lb; no daily reading on file yet). No escalation threshold met.`
        : `Recorded ${params.newWeightLbs} lb (no prior weight on file for a time-based comparison).`;
  } else {
    // 4.1: carry the change-from-baseline too, so Heather can say "+2 since
    // discharge" instead of only the day-over-day delta.
    const baselineSuffix =
      changeFromBaseline != null
        ? `; ${changeFromBaseline >= 0 ? '+' : ''}${changeFromBaseline.toFixed(1)} lb vs the discharge/baseline weight ${baseline} lb`
        : '';
    message =
      `Recorded ${params.newWeightLbs} lb (${changeFromPrevious != null ? `${changeFromPrevious >= 0 ? '+' : ''}${changeFromPrevious.toFixed(1)}` : 'n/a'} lb vs last on file ` +
      `${previous.weightLbs} lb on ${previousLoggedAtDisplay}${baselineSuffix}). No escalation threshold met.`;
  }

  return {
    newWeightLbs: params.newWeightLbs,
    reportedAt: reportedAt.toISOString(),
    previous,
    changeFromPrevious,
    changeFromBaseline,
    hoursSincePrevious,
    matchedComparison: matched?.candidate ?? null,
    matchedGainLbs: matched?.gainLbs ?? null,
    matchedWindowHours: matched?.windowHours ?? null,
    triageZone: escalationRecommended ? 'yellow' : null,
    alertTriggered,
    escalationRecommended,
    escalationLevel,
    escalationPromptType,
    previousLoggedAtDisplay,
    message,
    persistence: 'sync',
    needsConfirmation: false,
    confirmationReason: null,
    transcribedWeightLbs: null,
    transcribedWeightCandidatesLbs: [],
  };
}

/**
 * Build a non-escalating evaluation for a weight reading that falls outside the
 * plausible range. Nothing is persisted and no escalation fires; the message
 * steers the assistant to ask the patient to re-confirm the number.
 */
export function buildImplausibleWeightEvaluation(
  weightLbs: number,
  reportedAt: Date
): WeightLogEvaluation {
  return {
    newWeightLbs: weightLbs,
    reportedAt: reportedAt.toISOString(),
    previous: null,
    changeFromPrevious: null,
    changeFromBaseline: null,
    hoursSincePrevious: null,
    matchedComparison: null,
    matchedGainLbs: null,
    matchedWindowHours: null,
    triageZone: null,
    alertTriggered: false,
    escalationRecommended: false,
    escalationLevel: null,
    escalationPromptType: null,
    previousLoggedAtDisplay: null,
    message:
      `Reported weight ${weightLbs} lb is outside the plausible range ` +
      `(${MIN_PLAUSIBLE_WEIGHT_LBS}-${MAX_PLAUSIBLE_WEIGHT_LBS} lb). ` +
      `Not recorded and not escalated — ask the patient to re-confirm their weight before logging.`,
    persistence: 'sync',
    needsConfirmation: true,
    confirmationReason: 'implausible',
    transcribedWeightLbs: null,
    transcribedWeightCandidatesLbs: [],
  };
}

export function extractWeightCandidatesFromTranscript(transcript?: string): number[] {
  if (!transcript?.trim()) return [];
  const candidates = Array.from(transcript.matchAll(/\b(\d{2,3}(?:\.\d+)?)\b/g))
    .map((match) => Number(match[1]))
    .filter(isPlausibleWeightLbs);
  return [...new Set(candidates)];
}

export function weightMatchesTranscriptCandidates(
  weightLbs: number,
  candidates: number[]
): boolean {
  return candidates.some(
    (candidate) => Math.abs(candidate - weightLbs) <= MAX_TRANSCRIPT_WEIGHT_DIFFERENCE_LBS
  );
}

export function buildWeightConfirmationEvaluation(params: {
  weightLbs: number;
  reportedAt: Date;
  reason: 'transcript_mismatch' | 'no_transcript_evidence' | 'large_change' | 'baseline_jump';
  transcribedWeightLbs?: number | null;
  transcribedWeightCandidatesLbs?: number[];
  previous?: WeightSnapshot | null;
  baselineWeightLbs?: number | null;
}): WeightLogEvaluation {
  const previous = params.previous ?? null;
  const transcriptCandidates = params.transcribedWeightCandidatesLbs ??
    (params.transcribedWeightLbs == null ? [] : [params.transcribedWeightLbs]);
  let reasonMessage: string;
  if (params.reason === 'transcript_mismatch') {
    reasonMessage = `Heather heard ${params.weightLbs} lb, while the live transcript contains ${transcriptCandidates.join(', ')} lb.`;
  } else if (params.reason === 'no_transcript_evidence') {
    reasonMessage =
      `The patient did not say a weight on this call — the live transcript contains no number at all, ` +
      `but log_daily_weight was called with ${params.weightLbs} lb.`;
  } else if (params.reason === 'baseline_jump') {
    reasonMessage =
      `The reported ${params.weightLbs} lb differs by at least ${MAX_UNCONFIRMED_BASELINE_CHANGE_LBS} lb ` +
      `from this patient's baseline weight${params.baselineWeightLbs != null ? ` of ${params.baselineWeightLbs} lb` : ''}, ` +
      `and there is no recent reading to compare against.`;
  } else {
    reasonMessage = `The reported ${params.weightLbs} lb differs by at least ${MAX_UNCONFIRMED_WEIGHT_CHANGE_LBS} lb from the last recorded weight${previous ? ` of ${previous.weightLbs} lb` : ''}.`;
  }
  return {
    newWeightLbs: params.weightLbs,
    reportedAt: params.reportedAt.toISOString(),
    previous,
    changeFromPrevious: previous ? params.weightLbs - previous.weightLbs : null,
    changeFromBaseline: null,
    hoursSincePrevious: null,
    matchedComparison: null,
    matchedGainLbs: null,
    matchedWindowHours: null,
    triageZone: null,
    alertTriggered: false,
    escalationRecommended: false,
    escalationLevel: null,
    escalationPromptType: null,
    previousLoggedAtDisplay: previous ? formatWeightLoggedAtForPrompt(previous.loggedAt) : null,
    message: `${reasonMessage} Not recorded and not escalated. Ask the patient to repeat the weight, then call log_daily_weight again with confirmedByPatient=true only after explicit confirmation.`,
    persistence: 'sync',
    needsConfirmation: true,
    confirmationReason: params.reason,
    transcribedWeightLbs: transcriptCandidates.length === 1 ? transcriptCandidates[0] : null,
    transcribedWeightCandidatesLbs: transcriptCandidates,
  };
}

export async function maybeAutoEscalateWeightGain(params: {
  patientId: string;
  evaluation: WeightLogEvaluation;
  transcriptId?: string;
  aiResponse?: string;
  /** Block 15: who is actually notified, for the result's spoken sentence. */
  destinationLabel?: string;
}): Promise<CreateEscalationToolResult | undefined> {
  if (!params.evaluation.escalationRecommended || !params.evaluation.escalationPromptType) {
    return undefined;
  }

  const level = params.evaluation.escalationLevel || 'urgent';
  const promptType = params.evaluation.escalationPromptType;

  const prev = params.evaluation.matchedComparison ?? params.evaluation.previous;
  const delta =
    params.evaluation.matchedGainLbs != null
      ? `${params.evaluation.matchedGainLbs >= 0 ? '+' : ''}${params.evaluation.matchedGainLbs.toFixed(1)} lb`
      : params.evaluation.changeFromBaseline != null
        ? `${params.evaluation.changeFromBaseline >= 0 ? '+' : ''}${params.evaluation.changeFromBaseline.toFixed(1)} lb from baseline`
        : 'significant gain';

  const reason =
    prev == null
      ? `Weight ${delta}. Current weight ${params.evaluation.newWeightLbs} lb.`
      : prev.source === 'baseline'
        ? `Weight ${delta} versus baseline (discharge) weight ${prev.weightLbs} lb from ${params.evaluation.previousLoggedAtDisplay}; no daily reading logged yet, so the interval is taken from the baseline date. Current weight ${params.evaluation.newWeightLbs} lb.`
        : `Weight ${delta} since last recorded ${prev.weightLbs} lb (${params.evaluation.previousLoggedAtDisplay}). Current weight ${params.evaluation.newWeightLbs} lb.`;

  const patientMessage = `Patient reported weight ${params.evaluation.newWeightLbs} lbs`;

  const { processEscalationToolCall } = await import('./escalation-detector');
  const result = await processEscalationToolCall(
    params.patientId,
    params.transcriptId,
    { promptType, level, reason, patientMessage },
    params.aiResponse ||
      'Auto-escalation: weight gain threshold met during log_daily_weight persistence.',
    { returnDetailed: true, destinationLabel: params.destinationLabel, raisedBy: 'weight_tool' }
  );

  // The direct path owns the matching YELLOW/RED notification behavior.
  return result;
}

export async function persistWeightLogFromEvaluation(
  patientId: string,
  evaluation: WeightLogEvaluation,
  options?: {
    transcriptId?: string;
    aiResponse?: string;
    autoEscalate?: boolean;
    /** Block 15: who is actually notified, for the escalation result's sentence. */
    destinationLabel?: string;
  }
): Promise<{
  weightLogId: string | null;
  escalationId?: string;
  /** Set when the auto-escalation ran: the single writer's outcome. */
  escalationStatus?: CreateEscalationToolResult['status'];
  escalationSpeakToPatient?: string;
  skipped?: boolean;
}> {
  // Implausible readings are never persisted — they'd corrupt the baseline used
  // for the next real comparison. Caller already surfaced the re-confirm message.
  if (evaluation.needsConfirmation) {
    logger.warn('Skipping weight persistence for implausible reading', {
      patientId,
      weightLbs: evaluation.newWeightLbs,
    });
    return { weightLogId: null, skipped: true };
  }

  const weightLog = await weightLogRepository.create({
    patientId,
    weightLbs: evaluation.newWeightLbs.toString(),
    loggedAt: new Date(evaluation.reportedAt),
    source: 'ai',
    changeFromBaseline:
      evaluation.changeFromBaseline != null ? evaluation.changeFromBaseline.toString() : null,
    changeFromPrevious:
      evaluation.changeFromPrevious != null ? evaluation.changeFromPrevious.toString() : null,
    alertTriggered: evaluation.alertTriggered,
    createdAt: new Date(),
  });

  // Promote the first self-reported weight to the patient's baseline when none is
  // on file (e.g. no discharge weight). Per protocol the day-0 report IS the
  // baseline; without this, changeFromBaseline never resolves and Heather keeps
  // saying "no weight on file". Only a plausible, confirmed reading reaches here
  // (implausible / needs-confirmation readings returned early), so this cannot
  // seed a garbage baseline. Best-effort: never fail persistence over it.
  try {
    const promoted = await patientRepository.setBaselineWeightIfUnset(
      patientId,
      evaluation.newWeightLbs,
      { loggedAt: new Date(evaluation.reportedAt) }
    );
    if (promoted) {
      logger.info('Promoted first recorded weight to patient baseline', {
        patientId,
        baselineWeightLbs: evaluation.newWeightLbs,
      });
    }
  } catch (error) {
    logger.warn('Failed to promote first weight to baseline', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  let escalationResult: CreateEscalationToolResult | undefined;
  if (options?.autoEscalate !== false) {
    escalationResult = await maybeAutoEscalateWeightGain({
      patientId,
      evaluation,
      transcriptId: options?.transcriptId,
      aiResponse: options?.aiResponse,
      destinationLabel: options?.destinationLabel,
    });
  }

  return {
    weightLogId: weightLog.id,
    escalationId: escalationResult?.escalationId ?? undefined,
    escalationStatus: escalationResult?.status,
    escalationSpeakToPatient: escalationResult?.speakToPatient,
  };
}

export async function evaluateWeightLogForPatient(
  patientId: string,
  functionArgs: string | object,
  options?: {
    cachedPrevious?: WeightSnapshot | null;
    persistence?: 'sync' | 'async';
    reportedTranscript?: string;
    useDevPatientClock?: boolean;
  }
): Promise<WeightLogEvaluation> {
  let args: Record<string, unknown>;
  if (typeof functionArgs === 'string') {
    args = JSON.parse(functionArgs) as Record<string, unknown>;
  } else {
    args = functionArgs as Record<string, unknown>;
  }

  const weightLbs = parseWeightLbs(args.weightLbs);
  if (weightLbs == null) {
    throw new Error('weightLbs must be a finite number');
  }

  // These three reads do not depend on each other, so they go out together. Run
  // sequentially they added ~3 round trips to a Neon instance on the model's wait
  // path — the dead air a caller hears between reporting a weight and Heather
  // speaking again. Rejections are marked handled up front because the plausibility
  // and transcript-mismatch checks below can return before these are awaited.
  const reportedAtOverride =
    typeof args.reportedAt === 'string' && args.reportedAt.trim()
      ? new Date(args.reportedAt)
      : null;
  const reportedAtPromise = reportedAtOverride
    ? Promise.resolve(reportedAtOverride)
    : devPatientTestingRepository.nowForPatient(patientId, {
        useDevOverride: options?.useDevPatientClock === true,
      });
  const newestOnFilePromise = weightLogRepository.findLatestByPatientId(patientId);
  const patientPromise = patientRepository.findById(patientId);
  newestOnFilePromise.catch(() => undefined);
  patientPromise.catch(() => undefined);

  let reportedAtRaw = await reportedAtPromise;
  const confirmedByPatient = args.confirmedByPatient === true;

  // Refuse implausible readings before any write — don't escalate, don't persist.
  // The reads above are already in flight and are simply abandoned here.
  if (!isPlausibleWeightLbs(weightLbs)) {
    logger.warn('Weight reading outside plausible range — skipping persistence/escalation', {
      patientId,
      weightLbs,
    });
    const evaluation = buildImplausibleWeightEvaluation(weightLbs, reportedAtRaw);
    evaluation.persistence = options?.persistence ?? 'sync';
    return evaluation;
  }

  // The patient time-travel harness may legitimately move the clock FORWARD to
  // simulate later protocol days. Moving it backward behind readings already on
  // file silently reorders history: the row lands before rows recorded earlier in
  // real time, so "last weight on file" resolves to whichever row happens to sort
  // last, and the 5-day comparison window below looks at a stretch of simulated
  // time that contains nothing. That is how a stale 250 lb row ended up being
  // quoted to a 154 lb patient on 2026-07-31. Clamp to wall clock and say so.
  const newestOnFile = await newestOnFilePromise;
  if (newestOnFile && reportedAtRaw.getTime() < new Date(newestOnFile.loggedAt).getTime()) {
    const wallClockNow = new Date();
    logger.warn('Ignoring back-dated weight timestamp that would reorder history', {
      patientId,
      weightLbs,
      requestedReportedAt: reportedAtRaw.toISOString(),
      newestOnFileLoggedAt: new Date(newestOnFile.loggedAt).toISOString(),
      fallbackReportedAt: wallClockNow.toISOString(),
      usedDevPatientClock: options?.useDevPatientClock === true,
    });
    reportedAtRaw = wallClockNow;
  }

  const transcribedWeightCandidatesLbs = extractWeightCandidatesFromTranscript(
    options?.reportedTranscript
  );
  const matchesAnyTranscribedWeight = weightMatchesTranscriptCandidates(
    weightLbs,
    transcribedWeightCandidatesLbs
  );
  if (
    !confirmedByPatient &&
    transcribedWeightCandidatesLbs.length > 0 &&
    !matchesAnyTranscribedWeight
  ) {
    const evaluation = buildWeightConfirmationEvaluation({
      weightLbs,
      reportedAt: reportedAtRaw,
      reason: 'transcript_mismatch',
      transcribedWeightCandidatesLbs,
    });
    evaluation.persistence = options?.persistence ?? 'sync';
    return evaluation;
  }
  // The patient said NO number at all, yet a weight was reported. The mismatch
  // check above cannot catch this: with an empty candidate list its
  // `length > 0` guard is false, so a fabricated reading sailed through, was
  // persisted, and could auto-escalate — a patient who said "I haven't told
  // you my weight" was paged to the care team as a 25 lb gain (2026-08-25).
  //
  // Only fires when a transcript was actually supplied and contains no
  // plausible weight: callers with no transcript at all (SMS, async retries,
  // backfills) are unchanged, and an explicit patient confirmation still wins.
  if (
    !confirmedByPatient &&
    typeof options?.reportedTranscript === 'string' &&
    options.reportedTranscript.trim().length > 0 &&
    transcribedWeightCandidatesLbs.length === 0
  ) {
    logger.warn('Refusing a weight the patient never stated', {
      patientId,
      weightLbs,
      transcriptLength: options.reportedTranscript.trim().length,
    });
    const evaluation = buildWeightConfirmationEvaluation({
      weightLbs,
      reportedAt: reportedAtRaw,
      reason: 'no_transcript_evidence',
      transcribedWeightCandidatesLbs,
    });
    evaluation.persistence = options?.persistence ?? 'sync';
    return evaluation;
  }

  // NB: trial/demo reseed is handled at call placement + dashboard load, not here.
  // Running it on every reported weight added an advisory-locked med reseed to the
  // model's wait path and could stall the turn tens of seconds under back-to-back load.
  // Lookback must cover the widest window the classifier can call yellow, or a
  // reading it would have matched is never fetched to be compared against.
  const [patient, comparisonLogs] = await Promise.all([
    patientPromise,
    weightLogRepository.findByPatientIdAndDateRange(
      patientId,
      new Date(
        reportedAtRaw.getTime() - DANIELS_WEIGHT_YELLOW_MULTI_DAY_HOURS * 60 * 60 * 1000
      ),
      reportedAtRaw
    ),
  ]);
  if (!patient) {
    throw new Error('Patient not found');
  }

  let cachedPrevious = options?.cachedPrevious ?? null;
  const baseline = patient.baselineWeightLbs
    ? parseFloat(String(patient.baselineWeightLbs))
    : null;
  const comparisonCandidates = comparisonLogs.map((log) =>
    snapshotFromLog(log, Number.isNaN(baseline!) ? null : baseline)
  );
  if (!cachedPrevious) {
    const previousLog =
      comparisonLogs[0] ??
      (await weightLogRepository.findLatestByPatientId(patientId, { asOf: reportedAtRaw }));
    if (previousLog) {
      cachedPrevious = snapshotFromLog(previousLog, Number.isNaN(baseline!) ? null : baseline);
    }
  }

  if (!confirmedByPatient && cachedPrevious && Math.abs(weightLbs - cachedPrevious.weightLbs) >= MAX_UNCONFIRMED_WEIGHT_CHANGE_LBS) {
    const evaluation = buildWeightConfirmationEvaluation({
      weightLbs,
      reportedAt: reportedAtRaw,
      reason: 'large_change',
      previous: cachedPrevious,
    });
    evaluation.persistence = options?.persistence ?? 'sync';
    return evaluation;
  }

  // No previous reading to compare against is exactly the case the gate above
  // cannot cover, and it is not rare: first call of an enrollment, a gap longer
  // than the lookback window, or a comparison window that landed on empty time.
  // Fall back to the baseline so a wildly-off number still has to be confirmed
  // before it is written and becomes the next call's comparison point.
  if (
    !confirmedByPatient &&
    !cachedPrevious &&
    baseline != null &&
    !Number.isNaN(baseline) &&
    Math.abs(weightLbs - baseline) >= MAX_UNCONFIRMED_BASELINE_CHANGE_LBS
  ) {
    logger.warn('Weight differs sharply from baseline with no prior reading — asking to confirm', {
      patientId,
      weightLbs,
      baselineWeightLbs: baseline,
    });
    const evaluation = buildWeightConfirmationEvaluation({
      weightLbs,
      reportedAt: reportedAtRaw,
      reason: 'baseline_jump',
      baselineWeightLbs: baseline,
    });
    evaluation.persistence = options?.persistence ?? 'sync';
    return evaluation;
  }

  const evaluation = evaluateWeightChange({
    newWeightLbs: weightLbs,
    reportedAt: reportedAtRaw,
    patient,
    cachedPrevious,
    comparisonCandidates,
    // The baseline window is TIME FROM DISCHARGE (Dr. Jawad, Aug 20): the
    // recorded measurement date when one exists (for a summary-extracted
    // weight that IS the discharge date, 0087), else the discharge date
    // itself. Consent/creation dates were dropped as anchors — they are
    // record-keeping dates that INVENT a window (a patient enrolled yesterday
    // but discharged weeks ago got the strict one-day tier against a stale
    // weight). With neither date on file, the baseline informs the prompt but
    // never fires an escalation; measured readings still escalate normally.
    baselineAsOf: patient.baselineWeightAsOf ?? patient.dischargeDate ?? null,
  });

  evaluation.persistence = options?.persistence ?? 'sync';
  return evaluation;
}

/**
 * Structured tool output for realtime voice — omits auto-escalation ids and guides
 * the next action (silent compare, create_escalation, then truthful acknowledgement).
 */
export function formatVoiceWeightLogToolResult(
  evaluation: WeightLogEvaluation,
  language: 'en' | 'es' = 'en',
  options?: {
    destinationLabel?:
      | { en: string; es: string; commitmentEn?: string; commitmentEs?: string }
      | string;
    /**
     * Set when the weight escalation was already created synchronously (the
     * weight tool is the single writer, 2026-08-20): the result then TELLS the
     * model the alert exists instead of instructing a create_escalation call.
     */
    escalationOutcome?: {
      status: CreateEscalationToolResult['status'];
      escalationId: string | null;
    };
  }
): Record<string, unknown> {
  const labelInput = options?.destinationLabel;
  // Block 1.2 (CTP #3): the spoken line uses the COMMITMENT form of the label
  // ("Kay, Jeanette, and your care team") when the resolver provides one.
  const labelEn =
    (typeof labelInput === 'string'
      ? labelInput
      : (labelInput?.commitmentEn ?? labelInput?.en))?.trim() || 'your care team';
  const labelEs =
    (typeof labelInput === 'string'
      ? labelInput
      : (labelInput?.commitmentEs ?? labelInput?.es))?.trim() ||
    'su equipo de cuidado';
  // ONE confirmation script (2026-08-20): destination acknowledgement + the
  // MED-13 one-line why + one next step. The old WEIGHT_GAIN_RAPID_PATIENT_LINE
  // said "I've recorded it for your care team", which duplicated the label
  // sentence and left three competing scripts fighting in one result.
  const patientLine =
    language === 'es'
      ? `He avisado a ${labelEs}. Su equipo de atención le dará seguimiento — ¿este es el número correcto para que le llamen? Un aumento rápido así suele significar que se está acumulando líquido, y eso hace que su corazón trabaje más. Por hoy: vuelva a pesarse mañana por la mañana, antes del desayuno, y anote el número.`
      : `I've notified ${labelEn}. Your care team will follow up with you — is this the right number for them? A quick gain like that usually means fluid is building up, which makes your heart work harder. For today: weigh yourself again tomorrow morning, before breakfast, and write the number down.`;

  const base = {
    newWeightLbs: evaluation.newWeightLbs,
    changeFromPrevious: evaluation.changeFromPrevious,
    changeFromBaseline: evaluation.changeFromBaseline,
    alertTriggered: evaluation.alertTriggered,
    escalationRecommended: evaluation.escalationRecommended,
    escalationLevel: evaluation.escalationLevel,
    escalationPromptType: evaluation.escalationPromptType,
    triageZone: evaluation.triageZone,
    matchedGainLbs: evaluation.matchedGainLbs,
    matchedWindowHours: evaluation.matchedWindowHours,
    previousLoggedAtDisplay: evaluation.previousLoggedAtDisplay,
    persistence: evaluation.persistence,
    needsConfirmation: evaluation.needsConfirmation,
    confirmationReason: evaluation.confirmationReason,
    transcribedWeightLbs: evaluation.transcribedWeightLbs,
    transcribedWeightCandidatesLbs: evaluation.transcribedWeightCandidatesLbs,
  };

  // Uncertain reading: not logged. Heather owns the next turn and should ask the
  // patient to repeat the number rather than acknowledging a weight we didn't record.
  if (evaluation.needsConfirmation) {
    return {
      ...base,
      message: evaluation.message,
      speakToPatient:
        language === 'es'
          ? 'Ese peso no parece correcto. Pídale al paciente que lo repita y confirme antes de registrarlo.'
          : evaluation.confirmationReason === 'transcript_mismatch'
            ? `You heard ${evaluation.newWeightLbs} pounds, but the live transcript contains ${evaluation.transcribedWeightCandidatesLbs.join(' or ')}. Ask which number is correct; do not move on or alert the care team yet.`
            : "That weight may not have been heard correctly. Ask the patient to repeat and confirm their weight; do not move on or alert the care team yet.",
    };
  }

  // Single-writer path (2026-08-20): the escalation row already exists — the
  // model has nothing to call, only one sentence to say. This kills the race
  // where the background auto-escalation and the model's own create_escalation
  // competed and the model saw duplicate_existing ("I cannot confirm…").
  if (evaluation.escalationRecommended && options?.escalationOutcome) {
    return {
      ...base,
      message: evaluation.message,
      recorded: true,
      escalationStatus: options.escalationOutcome.status,
      severityCoordination:
        'This weight alert stands alone only when no emergency finding applies. If an emergency escalation already exists (or is required) for this clinical episode, treat the weight as associated evidence of that alert and do not speak a second, lower-severity alert line.',
      speakToPatient: `The care-team alert for this weight is ALREADY recorded — do not call create_escalation or triage_escalation for it, and never say anything failed or is unconfirmed. Say once, then continue: "${patientLine}"`,
      afterEscalationSuccess: patientLine,
    };
  }

  if (evaluation.escalationRecommended) {
    return {
      ...base,
      message: evaluation.message,
      doNotSayToPatient: [
        'Do not say you are comparing, checking, or looking up their previous weight.',
        'Do not claim an alert or ask swelling/breathing follow-ups before create_escalation succeeds.',
      ],
      severityCoordination:
        "This urgent recommendation is for weight by itself. Consider the whole current statement. If create_escalation already succeeded at urgent or emergency level for this clinical episode, do not create another weight alert; keep one alert and include weight as associated evidence. If an emergency finding applies, keep only the emergency alert and do not repeat a lower-severity concern line.",
      callBeforeSpeaking: `Only when no successful urgent or emergency escalation already covers this clinical episode, call create_escalation(promptType="${WEIGHT_GAIN_ESCALATION_PROMPT_TYPE}", level="urgent") without first saying or promising that an alert is being sent`,
      afterEscalationSuccess: patientLine,
      // Honest failure line (2026-08-20): only a status:'error' result means
      // the alert did not go through — and then the patient gets a concrete
      // action, never a vague "needs follow-up".
      ifEscalationFails:
        language === 'es'
          ? `Diga: "No pude enviar eso a ${labelEs} en este momento, así que llámelos usted hoy sobre este cambio de peso — y si empeora, llame al nueve-uno-uno." No diga que el equipo fue avisado.`
          : `Say: "I wasn't able to send that to ${labelEn} just now, so please call them yourself today about this weight change — and if it gets worse, call nine-one-one." Do not say the team has been notified.`,
    };
  }

  // What made this sound wrong was never the acknowledgement — it was an
  // acknowledgement left STANDING ALONE after the tool's pause, so the caller
  // heard silence and then a phrase carrying no information. Banning it outright
  // (an earlier attempt here) overcorrected into question-after-question
  // delivery that sounds robotic. A short human beat is fine; it just has to
  // ride in the same breath as the next question.
  //
  // Separately, below-threshold is not good news when the weight went up, so
  // approving language stays banned — scoped to a rise.
  const change = evaluation.changeFromPrevious ?? evaluation.changeFromBaseline;
  const rose = change != null && change > 0;
  const bridgeThenAsk =
    language === 'es'
      ? 'Reconozca en pocas palabras y haga la siguiente pregunta del chequeo en la MISMA intervención (p. ej. "Bien, gracias — ¿cómo le ha ido con sus medicamentos?"). El acuse de recibo nunca puede ser el turno completo.'
      : 'Acknowledge in a few words and ask the next check-in question in the SAME reply — e.g. "Okay, thanks — how have you been doing with your medications?". The acknowledgement must never be the whole turn on its own.';
  const doNotApprove =
    language === 'es'
      ? ' No diga que está bien ni que suena bien: el peso subió, aunque no alcance el umbral de alerta.'
      : ' Do not call it good news — no "sounds good", "great", or "perfect". The weight went up, it just has not crossed an alert threshold.';

  // "Pearl" framing. The only time a patient heard WHY the daily weight matters
  // was when it had already crossed a threshold — education arrived exclusively
  // as a warning. A stable weight is the natural teaching moment, so allow ONE
  // short reason here. It rides in the same reply as the next question, so the
  // acknowledgement still never becomes the whole turn, and it is explicitly
  // once-per-call so it cannot turn into a recital.
  const pearl =
    language === 'es'
      ? ' Si aún no lo ha explicado en esta llamada, puede añadir UNA frase breve sobre por qué el peso diario ayuda (detecta la retención de líquido antes de que se sienta), en la misma intervención. Solo una vez por llamada y nunca si ya lo sabe.'
      : ' If you have not already explained it on this call, you may add ONE short sentence on why the daily weight helps (it catches fluid building up before they can feel it), in the same reply. Once per call only, and skip it if they already know.';

  return {
    ...base,
    message: evaluation.message,
    speakToPatient: rose ? bridgeThenAsk + doNotApprove : bridgeThenAsk + pearl,
  };
}
