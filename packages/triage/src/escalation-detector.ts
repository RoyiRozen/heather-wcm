/**
 * Escalation Detector
 * Handles OpenAI function calling for escalation detection
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import {
  buildCreateEscalationToolResult,
  escalationLevelRank,
  escalationNamesSymptom,
  escalationPrompts,
  findDuplicateEscalation,
  getEscalationPrompt,
  normalizeEscalationCategory,
  POST_CALL_REVIEW_PROMPT_TYPE,
  EMERGENCY_REFERRAL_PROMPT_TYPE,
  type CreateEscalationToolResult,
} from './escalation-prompts';
import { getFluidIntakeTool, isProbeSpecificsEnabled } from './fluid-quantifier';
import { MISSED_DOSE_REASONS, isMissedDoseReason } from './missed-dose-reason';
import { isQuoteGroundedInPatientTurns } from './symptom-grounding';
import { getTriageEscalationTool } from './escalation-triage-tool';
import { getContactPreferencesTool } from './contact-preferences-tool';
import { getNextCallTimeTool } from './next-call-time-tool';
import { getAppointmentStatusTool } from './appointment-status-tool';
import { getAppointmentAvailabilityTool } from './appointment-availability-tool';
import {
  MEDICATION_REFILL_REQUEST_PROMPT_TYPE,
  MEDICATION_ACCESS_REASONS,
  isMedicationAccessReason,
  buildRefillRequestText,
} from './medication-access';
import { escalationRepository } from '../../storage/src/repositories/escalation-repository';
import { isEdSafetyOpsEnabled, isEdTeachbackOnePassEnabled, isEdWhereToGoEnabled } from './ed-pilot/settings';
import { edOverdoseDestinationLine } from './ed-pilot/overdose-text';
import { ED_CALL_911_NOW_LINE, emergencyOverridesOverdose } from './ed-pilot/emergency-wins';
import { edAlertRowDecision } from './ed-pilot/alert-routing';
import { resolveForConversation } from './where-to-go/resolve';
import { namesOverdose } from './where-to-go/lines';
import type { WhereToGoConversation } from './where-to-go/types';
import {
  medicationRepository,
  missedDoseEventRepository,
} from '../../storage/src/repositories/medication-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import {
  canonicalizeConcernKey,
  clinicalConcernRepository,
} from '../../storage/src/repositories/clinical-concern-repository';
import { getClinicalKnowledgeTool, getPatientEducationTool } from './knowledge-tools';
import { getMotivationalQuestionTool, getMotivationalStrategyTool } from './motivation-tools';
import { getPatientMemoryTopicTool, normalized as normalizeQuoteText } from './patient-memory-v2';
import { medicationResolutionKey } from '../../models/src/clinical-knowledge';
import { AS_NEEDED_DECLINED_RESULT, caseContextLinesFor, declinedAsNeededSkipsAlert } from './ed-as-needed-medicine';
import { getSchedulingTool, getUpdateAppointmentTool } from './scheduling-detector';
import { getScheduledMessageTool } from './scheduled-message-tool';
import { getResolveEscalationTool } from './escalation-resolution';
import {
  getConfirmEscalationOutcomeTool,
  isVerificationCallbackEnabled,
} from './escalation-verification';
import { formatCareTeamSummaryShort } from './care-team-summary-formatter';
import { createLogger } from '../../common/src/logger';
import { emitEscalationCreated } from './event-registry';
import { notificationStatusFromResult, sendCareTeamNonPagingNotice } from './clinician-sms';
import { buildGuardedClinicianPageSender } from './clinician-page-sender';
import { escalationRoutingForLevel, type EscalationLevel } from './escalation-zones';
import {
  isDispositionRoutingEnabled,
  recommendDisposition,
  withDispositionNote,
  type DispositionRecommendation,
} from './disposition-routing';
import { classifyDanielsWeightGain, extractReportedWeightGain } from './weight-gain-policy';
import {
  evaluateWeightLogForPatient,
  persistWeightLogFromEvaluation,
  type WeightLogEvaluation,
  type WeightSnapshot,
} from './weight-log-evaluation';

const logger = createLogger('escalation-detector');
const RECENT_ESCALATION_DEDUP_WINDOW_MINUTES = 30;
const ENCOUNTER_SEVERITY_CONSOLIDATION_MS = 60 * 1000;

/**
 * Marks work done on behalf of an explicitly flagged time-travel test call
 * (Twilio `useDevPatientClock=true`). Every escalation raised inside it — by
 * create_escalation, the medication/weight/wound tools, or their background
 * persistence — is stamped on the patient's simulated clock, in production too.
 * Real calls never enter it, so the paging path still adds no lookup there.
 */
const devPatientClockContext = new AsyncLocalStorage<true>();

export function runWithDevPatientClock<T>(fn: () => T): T {
  return devPatientClockContext.run(true, fn);
}

function isDevPatientClockActive(): boolean {
  return devPatientClockContext.getStore() === true;
}

type SafetyEscalationCandidate = {
  promptType: string;
  level: 'urgent' | 'emergency';
  reason: string;
  patientMessage: string;
  matchedSignals: string[];
};

/**
 * Which mechanism raised an alert (escalations.raised_by, migration 0128).
 * Measurement only: nothing routes, pages or dedups on it. Absent = not tagged
 * (rows from before Nov 22, 2026, and the dev and simulator surfaces).
 */
export const ESCALATION_SOURCES = [
  'heather_tool', // Heather called create_escalation herself
  'triage_tool', // triage_escalation: the rules table over what Heather passed
  'listener_regex', // the patient-words keyword net
  'listener_model', // the listener's classifier model
  'speech_net', // Heather said 9-1-1 and the patient's words carried an emergency sign
  'speech_net_review', // Heather said 9-1-1, the patient's words carried no sign (non-paging)
  'sms_rubric', // the keyword rubric on an inbound text
  'ed_sms_assessment', // assess_ed_symptom on a text
  'ed_after_hours', // the ED after-hours text reply
  'weight_tool',
  'medication_tool',
  'wound_check',
  'symptom_check',
  'second_reader',
  'safety_audit',
  'consumer',
  'public_chat',
  'voice_lab',
] as const;
export type EscalationSource = (typeof ESCALATION_SOURCES)[number];

type ProcessEscalationToolCallOptions =
  | {
      returnDetailed: true;
      /** Which mechanism is raising this alert (measurement only). */
      raisedBy?: EscalationSource;
      /**
       * The patient's user turns from THIS transcript (most recent last).
       * When provided, an emergency-level escalation is created only when the
       * live turns actually carry the RED finding — memory text can never
       * supply it (live-evidence gate, 2026-08-20).
       */
      livePatientTurns?: string[];
      /** Who is notified — threaded into the spoken acknowledgement lines. */
      destinationLabel?: string;
      /**
       * Block 1.4 (CTP #3): false once the callback number is confirmed for
       * this call (or already verified on the record), so the result stops
       * appending "is this the right number for them?".
       */
      includeNumberCheck?: boolean;
      /**
       * ED discharge lane (Oct 15, 2026): the spoken acknowledgement sends the
       * patient to their own doctor and promises no follow-up. Resolved by the
       * caller with the destination label it already awaits; never looked up
       * here, so nothing new sits before a page.
       */
      lane?: 'ed_discharge';
      /**
       * G8 (FEATURE_ED_TRANSITIONS): the CALLER already resolved, from data it
       * holds for this conversation, that the patient is on the ED transitions
       * lane. Opt-in and purely additive: when true (and the flag is on) the
       * clinician page body becomes the five-line ED page. Never looked up
       * here — nothing awaited may sit before a page (fix queue item 2) — so
       * omitting it simply keeps `buildClinicianSMSBody`, byte for byte.
       */
      edTransitionsLane?: boolean;
      /** ED pilot program (F13): see the non-detailed member below. */
      usePatientClock?: boolean;
      /**
       * ED_WHERE_TO_GO (WS-B): this conversation's where-to-go inputs, resolved
       * by the caller from data it already holds (never looked up here, so
       * nothing new sits before a page). ED lane only: the spoken
       * acknowledgement names where to go for the reported sign, and the row
       * records `patientDestination`. The level and who is paged never change.
       */
      whereToGo?: WhereToGoConversation;
      /**
       * Nov 27, 2026 (Royi's Day 2 call): the triage decision on this call
       * already told the patient where to go (a YELLOW: "flagging it for your
       * care team to look at today"). The acknowledgement names no place, so
       * the where-to-go pick cannot turn it into "call nine-one-one now".
       */
      decisionNamedPlace?: boolean;
      /**
       * FEATURE_SYMPTOM_CHECK (dark): the conversation's symptom-check guard,
       * passed by the caller only when the check runs on the conversation and
       * a check tool is registered. Asked before any row for a model's request;
       * a non-null answer means "ask the check first": no row, status
       * needs_symptom_check. Callers without live turns (the nets, background
       * jobs, the check's own runner) never pass it.
       */
      symptomCheckGuard?: (request: {
        promptType: string;
        level: string;
        reason: string;
        patientMessage: string;
        floorSign: string | null;
      }) => Promise<{ speakToPatient: string; reasonForHeather: string } | null>;
      /**
       * FEATURE_SYMPTOM_CHECK (dark), invariant 16: the symptom check's runner
       * asks to page again for an episode's new floor sign or RED that the
       * existing row did not carry. When the dedup finds that row, the evidence
       * is appended and the on-call page is sent again (never fewer pages than
       * today). Absent = today's dedup.
       */
      repage?: boolean;
    }
  | {
      returnDetailed?: false;
      /** Which mechanism is raising this alert (measurement only). */
      raisedBy?: EscalationSource;
      /**
       * ED pilot program (F13, 2026-10-16): read the patient's simulated clock
       * (time-travel test patients) for the dedup window and the row's stamp,
       * even in production. Passed by the ED text path; one primary-key lookup,
       * null for real patients (real time is used). Voice uses
       * runWithDevPatientClock instead.
       */
      usePatientClock?: boolean;
    };

/**
 * ED pilot program (F13): the ED categories fold a new warning sign only into a
 * row that is still UNREVIEWED and inside the 30-minute window on the patient's
 * own clock. A reviewed or resolved row never swallows a new alert, and a row
 * stamped on another simulated day never counts as recent. Other categories
 * keep today's dedup exactly.
 */
const ED_DEDUP_CATEGORIES = new Set(['ed-red-flag', 'ed-comprehension-gap', 'ed-followup-gap']);

function isEdDedupCategory(promptType: string): boolean {
  return ED_DEDUP_CATEGORIES.has(normalizeEscalationCategory(promptType));
}

/** True when `createdAt` lies within the window ending at `clockNowMs` (a small skew allowed). */
function withinPatientClockWindow(createdAt: Date | string, clockNowMs: number, windowMs: number): boolean {
  const t = new Date(createdAt).getTime();
  return Number.isFinite(t) && t >= clockNowMs - windowMs && t <= clockNowMs + 60 * 1000;
}

const EMERGENCY_SAFETY_PATTERNS: Array<{
  signal: string;
  positive: RegExp[];
  negative: RegExp[];
}> = [
  {
    signal: 'chest pain',
    positive: [
      /\bchest pain\b/i,
      /\bpain in (?:my )?chest\b/i,
      /\bchest pressure\b/i,
      /\bpressure in (?:my )?chest\b/i,
      /\bchest tightness\b/i,
      /\btightness in (?:my )?chest\b/i,
      /\bchest squeezing\b/i,
      /\bsqueezing in (?:my )?chest\b/i,
    ],
    negative: [
      /\b(?:no|denies?|without)\s+(?:any\s+)?(?:chest pain|pain in (?:my )?chest|chest pressure|pressure in (?:my )?chest|chest tightness|tightness in (?:my )?chest)\b/i,
      /\b(?:do not|don't|did not|didn't|have not|haven't|not)\s+(?:have|having|had|feel|feeling)\s+(?:any\s+)?(?:chest pain|pain in (?:my )?chest|chest pressure|pressure in (?:my )?chest|chest tightness|tightness in (?:my )?chest)\b/i,
    ],
  },
  {
    signal: 'syncope',
    positive: [
      /\bsyncope\b/i,
      /\bfainted\b/i,
      /\bfainting\b/i,
      /\bpassed out\b/i,
      /\bpassing out\b/i,
      /\bblacked out\b/i,
      /\bblacking out\b/i,
      /\blost consciousness\b/i,
    ],
    negative: [
      /\b(?:no|denies?|without)\s+(?:any\s+)?(?:syncope|fainting|passing out|blacking out|loss of consciousness)\b/i,
      /\b(?:did not|didn't|have not|haven't|never)\s+(?:faint|pass out|black out|lose consciousness)\b/i,
    ],
  },
  {
    signal: 'arrhythmia',
    positive: [
      /\bpalpitations\b/i,
      /\birregular heartbeat\b/i,
      /\birregular pulse\b/i,
      /\brapid(?: and| or)? irregular (?:heartbeat|pulse|heart rate)\b/i,
      /\bheart racing\b/i,
      /\bracing heart\b/i,
      /\bpounding heart\b/i,
      /\bfluttering heart\b/i,
    ],
    negative: [
      /\b(?:no|denies?|without)\s+(?:any\s+)?(?:palpitations|irregular heartbeat|irregular pulse|heart racing|racing heart|pounding heart)\b/i,
      /\b(?:do not|don't|did not|didn't|have not|haven't|not)\s+(?:have|having|feel|feeling)\s+(?:any\s+)?(?:palpitations|irregular heartbeat|irregular pulse|heart racing|racing heart|pounding heart)\b/i,
    ],
  },
  {
    signal: 'severe dyspnea',
    positive: [
      // UNAMBIGUOUS — these keep the fast path to 911 even under SOB_PROBING_V2.
      /\b(?:can't|cannot|cant)\s+breathe\b/i,
      /\bcan't catch my breath\b/i,
      /\bgasping\b/i,
      // AMBIGUOUS — a COPD patient describing a stable bad day says exactly
      // this. Under SOB_PROBING_V2 these route to the triage tool to be probed
      // instead of auto-firing an emergency (see AMBIGUOUS_DYSPNEA_PATTERNS).
      /\b(?:severe|terrible)\s+(?:shortness of breath|breathing trouble)\b/i,
      /\bshortness of breath at rest\b/i,
    ],
    negative: [
      /\b(?:no|not|without|denies?)\s+(?:any\s+)?(?:severe\s+)?(?:shortness of breath|breathing trouble)\b/i,
    ],
  },
  {
    signal: 'confusion',
    positive: [
      /\bnew confusion\b/i,
      /\b(?:i am|i'm|im|feeling|feel) confused\b/i,
      /\bdisoriented\b/i,
      /\bhard to wake\b/i,
    ],
    negative: [
      /\b(?:no|not|without|denies?)\s+(?:any\s+)?confusion\b/i,
      /\bnot confused\b/i,
    ],
  },
  {
    // Airway obstruction / choking — unambiguous, immediate 9-1-1. Never
    // ambiguous the way dyspnea is, so it always keeps the fast path.
    signal: 'airway obstruction',
    positive: [
      /\bchoking\b/i,
      /\bcan(?:'|no)?t\s+swallow\b/i,
      /\b(?:something|food|a pill|an object|it(?:'s| is))\s+(?:is\s+)?stuck\s+in\s+(?:my\s+)?throat\b/i,
      /\bstuck\s+in\s+my\s+throat\b/i,
    ],
    negative: [
      /\b(?:no|not|without|denies?)\s+(?:trouble\s+)?(?:choking|swallowing)\b/i,
      /\bnothing\s+stuck\b/i,
    ],
  },
  {
    // Anaphylaxis / severe allergic reaction — throat or face swelling.
    signal: 'anaphylaxis',
    positive: [
      /\b(?:throat|tongue|lips?|face)\s+(?:is\s+)?(?:swelling|swollen|closing|tightening)\b/i,
      /\bthroat\s+(?:is\s+)?closing\b/i,
      /\banaphylaxis\b/i,
      /\b(?:severe\s+)?allergic reaction\b/i,
    ],
    negative: [
      /\b(?:no|not|without|denies?)\s+(?:any\s+)?(?:swelling|allergic reaction)\b/i,
    ],
  },
];

// ===========================================================================
// Deterministic, transcript-level escalation signals (no model tool call
// required). The realtime escalation listener calls
// detectAutoSafetyEscalationFromTranscript on every patient turn BEFORE the
// LLM classifier, so these fire even when the model never emits log_daily_weight
// / log_medication_adherence. Live traces showed the model narrating "I'll note
// the weight" / "log this correctly" without actually calling the tool, which
// left rapid weight gain and outright non-adherence un-escalated. These keep the
// care-team alert robust to that.
//
// Realtime transcription spells numbers out ("two hundred fifty pounds", "three
// more pounds"), so the weight detector understands worded numbers, not just
// digits. Patterns are conservative (negation-guarded) to avoid over-firing on
// chit-chat; processEscalationToolCall dedups within the 30-min window.
// ===========================================================================

// Associated severe symptoms that turn a rapid weight gain from YELLOW (same-day)
// into RED (emergency), per Dr. Daniels: "Rapid weight gain ... PLUS severe
// dyspnea, chest discomfort, or confusion." Overt chest pain / syncope is already
// caught by Priority 1 above; this is the weight-specific cluster check.
const WEIGHT_GAIN_RED_CLUSTER_PATTERNS: RegExp[] = [
  /\b(?:can't|cannot|cant)\s+breathe\b/i,
  /\bcan't catch my breath\b/i,
  /\b(?:severe|terrible)\s+(?:shortness of breath|breathing trouble)\b/i,
  /\bshortness of breath at rest\b/i,
  /\bstruggling to breathe\b/i,
  /\bgasping\b/i,
  /\bchest (?:pain|pressure|tightness|discomfort)\b/i,
  /\bconfus(?:ed|ion)\b/i,
  /\bdisoriented\b/i,
];

// Loose chain of determiner / quantifier words so phrasings like "any of my",
// "a couple of", "all of my" are absorbed before the medication noun. Gated by
// a non-adherence verb on the left and a medication noun on the right, so the
// permissiveness does not cause over-firing.
const MED_DET = '(?:(?:any|all|some|my|your|his|her|their|the|of|a|few|couple|several)\\s+)*';
const MED_NOUN = '(?:medication|medications|meds|med|pills?|doses?|prescriptions?)';

function buildMedNonAdherencePositives(noun: string): RegExp[] {
  return [
  new RegExp(`\\b(?:haven't|have not|hadn't|had not)\\s+(?:been\\s+)?(?:taking|taken)\\s+${MED_DET}${noun}\\b`, 'i'),
  new RegExp(`\\b(?:i\\s*(?:am|'m)|im|they\\s*(?:are|'re)|theyre|he\\s*(?:is|'s)|hes|she\\s*(?:is|'s)|shes)\\s+not\\s+(?:taking|using)\\s+${MED_DET}(?:these\\s+|those\\s+)?${noun}\\b`, 'i'),
  new RegExp(`\\b(?:not\\s+taking|not\\s+using)\\s+${MED_DET}(?:these\\s+|those\\s+)?${noun}\\b`, 'i'),
  new RegExp(`\\b(?:forgot|forgotten)\\s+(?:to\\s+take\\s+)?${MED_DET}${noun}\\b`, 'i'),
  new RegExp(`\\b(?:missed|skipped)\\s+${MED_DET}${noun}\\b`, 'i'),
  new RegExp(`\\b(?:stopped|quit)\\s+(?:taking\\s+)?${MED_DET}${noun}\\b`, 'i'),
  new RegExp(`\\b(?:ran out of|out of)\\s+${MED_DET}(?:${noun}|refills?)\\b`, 'i'),
];
}
const MED_NONADHERENCE_POSITIVE: RegExp[] = buildMedNonAdherencePositives(MED_NOUN);

const MED_NONADHERENCE_NEGATIVE: RegExp[] = [
  // "haven't missed any", "didn't skip", "never forgot", "haven't run out"
  /\b(?:haven't|have not|hadn't|had not|did not|didn't|never|not)\s+(?:missed|skipped|forgotten|forgot|stopped|run out|ran out)\b/i,
  // affirmations of adherence
  /\b(?:taking|taken|take)\s+(?:them|all|every|my)\b[\w\s]{0,30}\b(?:every day|each day|daily|on time|as prescribed|regularly|like (?:i'm|i am) supposed)\b/i,
];

// The log_medication_adherence tool reports a single `medicationName`, but the
// model sometimes passes a blanket phrase ("all my medications", "everything",
// "none") — or a specific drug it inferred from chart context even though the
// patient said "any of my medications". Either way, when the patient reports
// taking NOTHING, the escalation must say so verbatim rather than narrowing it
// to one drug (a statin is far less urgent than a skipped diuretic/ACE-i). This
// recognizes a blanket non-adherence phrase so the reason is not narrowed.
const MED_BLANKET_NONADHERENCE = new RegExp(
  `^\\s*(?:${MED_DET}(?:${MED_NOUN}|things?|stuff)|all|any|everything|none|nothing|them all|them|my (?:heart )?(?:${MED_NOUN}))\\s*$`,
  'i'
);

/**
 * Block 27: reuse the medication non-adherence patterns above for the needs
 * assessment (extend, don't duplicate). Returns the matching clause or null.
 */
export function detectMedicationNonAdherenceInText(
  text: string,
  options: { extraNouns?: string[] } = {}
): string | null {
  // The escalation net's own noun set is HF-shaped (medication|meds|pills|
  // doses|prescriptions). Callers such as the ED needs assessment may extend
  // it (antibiotic(s), inhaler(s)) WITHOUT changing what the live net escalates
  // on — the extension applies to this call only.
  const positives = options.extraNouns?.length
    ? buildMedNonAdherencePositives(`(?:${MED_NOUN.slice(3, -1)}|${options.extraNouns.join('|')})`)
    : MED_NONADHERENCE_POSITIVE;
  for (const clause of splitTranscriptIntoClauses(text)) {
    if (MED_NONADHERENCE_NEGATIVE.some((re) => re.test(clause))) continue;
    if (positives.some((re) => re.test(clause))) return clause;
  }
  return null;
}

export function isBlanketMedicationNonAdherence(medicationName?: string): boolean {
  if (!medicationName || !medicationName.trim()) {
    // No specific drug named at all → treat as blanket so we never under-report.
    return true;
  }
  return MED_BLANKET_NONADHERENCE.test(medicationName.trim());
}

/**
 * Build a faithful escalation reason + patient message for a reported medication
 * miss. When the report is blanket (no specific drug, or "all/any of my meds"),
 * the wording reflects TOTAL non-adherence — it never silently narrows to a
 * single medication, and never downgrades "took nothing" to "missed some doses".
 */
export function buildMedicationNonAdherenceText(medicationName?: string): {
  reason: string;
  patientMessage: string;
} {
  if (isBlanketMedicationNonAdherence(medicationName)) {
    return {
      reason:
        'Patient reported NOT taking ANY of their heart medications (blanket non-adherence) — full medication list at risk, not a single drug.',
      patientMessage: 'Reported not taking any of their medications.',
    };
  }
  const name = medicationName!.trim();
  return {
    reason: `Patient reported missing doses of ${name}.`,
    patientMessage: `Reported not taking ${name}.`,
  };
}

export function splitTranscriptIntoClauses(transcript: string): string[] {
  return transcript
    .split(/[\n.!?;,]+|\bbut\b/gi)
    .map((clause) => clause.trim())
    .filter(Boolean);
}

/**
 * Every negation guard from EMERGENCY_SAFETY_PATTERNS, flattened. Shared with
 * the triage tool's RED rule matching so "no chest pain" in a patient
 * statement can never satisfy a RED criterion there either.
 */
export const EMERGENCY_SAFETY_NEGATIVE_PATTERNS: RegExp[] = EMERGENCY_SAFETY_PATTERNS.flatMap(
  (pattern) => pattern.negative
);

export function clauseMatchesPattern(
  clause: string,
  pattern: {
    positive: RegExp[];
    negative: RegExp[];
  }
): boolean {
  if (pattern.negative.some((negative) => negative.test(clause))) {
    return false;
  }

  return pattern.positive.some((positive) => positive.test(clause));
}

const TRUE_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);

/** SOB probe-before-911 (MED-26). Dark by default — see escalation-triage-tool. */
function isSobProbingV2Enabled(): boolean {
  return TRUE_FLAG_VALUES.has((process.env.SOB_PROBING_V2 || '').trim().toLowerCase());
}

/**
 * Dyspnea wording that a chronically breathless patient uses about a stable
 * bad day. Under SOB_PROBING_V2 these do NOT auto-fire an emergency from the
 * regex net; they fall through so the triage tool can probe severity first.
 *
 * The unambiguous phrases ("can't breathe", "gasping") are deliberately absent
 * — those keep the fast path no matter what the flag says.
 */
const AMBIGUOUS_DYSPNEA_PATTERNS: RegExp[] = [
  /\b(?:severe|terrible)\s+(?:shortness of breath|breathing trouble)\b/i,
  /\bshortness of breath at rest\b/i,
];

const UNAMBIGUOUS_DYSPNEA_PATTERNS: RegExp[] = [
  /\b(?:can't|cannot|cant)\s+breathe\b/i,
  /\bcan't catch my breath\b/i,
  /\bgasping\b/i,
];

/**
 * Should this 'severe dyspnea' regex hit be deferred to the triage tool?
 *
 * Only when the flag is on, the wording is ambiguous, and NO unambiguous
 * phrase is also present — "I'm gasping and short of breath at rest" still
 * goes straight to 911.
 */
export function shouldDeferDyspneaToTriage(transcript: string): boolean {
  if (!isSobProbingV2Enabled()) return false;
  if (UNAMBIGUOUS_DYSPNEA_PATTERNS.some((p) => p.test(transcript))) return false;
  return AMBIGUOUS_DYSPNEA_PATTERNS.some((p) => p.test(transcript));
}

/**
 * Teach-back recitation guard (Block 1, 2026-08-18).
 *
 * The ED discharge protocol asks the patient to say BACK when they would call
 * 9-1-1 ("teach-back"). A correct answer necessarily names an emergency symptom
 * — "I'd call 911 if I had chest pain" — which the EMERGENCY_SAFETY_PATTERNS
 * above match verbatim, so every correct teach-back answer raised a real
 * Emergency-1 page on the first live ED call. 4d936d7 fixed the mirror image of
 * this on Heather's OWN speech (emergency-referral-detection.ts); it never
 * touched the patient stream, which is why the false page kept firing.
 *
 * This is deliberately GRAMMATICAL, not stage-based: a real emergency can happen
 * during the teach-back stage and must still page, so the conversation phase is
 * used only to LABEL the log line, never to suppress.
 *
 * Suppression requires ALL of:
 *   1. the clause is irrealis — a hypothetical marker ("if", "should", "in
 *      case", "whenever") or a conditional modal ("I'd call", "I would call")
 *      appearing BEFORE the symptom in the SAME clause; and
 *   2. the turn anchors on calling 9-1-1 / the ER, i.e. it reads as a recitation
 *      of the taught criteria rather than a hedged complaint ("I think I should
 *      call someone about this chest pain" is NOT anchored and still pages); and
 *   3. the clause does NOT presuppose a symptom the patient already has.
 *
 * (3) is the one that matters clinically. "If I KEEP having THIS chest pain"
 * is grammatically an if-clause but presupposes a live symptom, so deictic
 * determiners and continuation verbs override the guard and page. Every
 * ambiguity resolves toward paging.
 */
const HYPOTHETICAL_LEAD = /\b(?:if|should i|in case|in the event|whenever|when ever|any ?time|were i)\b/i;

/** "I'd call", "I would call", "you'd want to", "I should call" — irrealis modals. */
const CONDITIONAL_MODAL =
  /\b(?:i|you|we|he|she|they)\s*(?:'d|\u2019d|\s+would|\s+should|\s+might|\s+may)\b/i;

/**
 * Presupposition markers: the symptom is being referred to as one the patient
 * ALREADY has. These override the guard — errors fall toward paging.
 */
const PRESUPPOSED_SYMPTOM =
  /\b(?:this|that|the|my|these|those)\s+(?:\w+\s+){0,2}(?:chest\s+(?:pain|pressure|tightness|discomfort)|pain|pressure|tightness|breathing|shortness of breath|palpitations|swelling)\b/i;

/** Continuation / persistence: "keeps happening", "still", "won't go away". */
const CONTINUATION =
  /\b(?:keeps?|keep|still|again|continues?|persist(?:s|ing)?|won'?t (?:go away|stop)|not going away|getting worse|gets? worse|worsening)\b/i;

/** Present-tense first-person assertion of a live symptom — always pages. */
const PRESENT_ASSERTION =
  /\b(?:i'?m having|i am having|i'?m feeling|i am feeling|i have|i'?ve got|i feel|it hurts|hurts? right now|right now|currently|at the moment|as we speak)\b/i;

/**
 * Does this clause recite taught criteria rather than report a live symptom?
 *
 * `anchored` is computed over the WHOLE turn (the patient may put the symptom
 * and the "call 911" in adjacent clauses), but the irrealis marker must sit in
 * the same clause as the symptom and before it, so a hypothetical in clause N
 * can never suppress a real report in clause N+1 ("I have chest pain, I'd call
 * 911" still pages).
 */
function isTeachBackRecitationClause(clause: string, anchored: boolean): boolean {
  if (!anchored) return false;
  // A live symptom stated outright wins over any conditional framing.
  if (PRESENT_ASSERTION.test(clause)) return false;
  if (PRESUPPOSED_SYMPTOM.test(clause) || CONTINUATION.test(clause)) return false;

  const leadIndex = clause.search(HYPOTHETICAL_LEAD);
  const modalIndex = clause.search(CONDITIONAL_MODAL);
  const markerIndex = [leadIndex, modalIndex].filter((i) => i >= 0).sort((a, b) => a - b)[0];
  if (markerIndex === undefined) return false;

  // The marker must PRECEDE the symptom inside this clause.
  const symptomIndex = EMERGENCY_SAFETY_PATTERNS.reduce((earliest, pattern) => {
    for (const positive of pattern.positive) {
      const idx = clause.search(positive);
      if (idx >= 0 && (earliest < 0 || idx < earliest)) return idx;
    }
    return earliest;
  }, -1);
  if (symptomIndex < 0) return false;

  return markerIndex < symptomIndex;
}

/** Is the turn anchored on calling 9-1-1 / the ER (a taught-criteria recitation)? */
function mentionsEmergencyServices(transcript: string): boolean {
  return (
    /\b(?:9\s*-?\s*1\s*-?\s*1|911|nine[\s-]*(?:one|1)[\s-]*(?:one|1))\b/i.test(transcript) ||
    /\b(?:emergency room|emergency department|\bER\b|A&E)\b/i.test(transcript)
  );
}

export function detectAutoSafetyEscalationFromTranscript(
  transcript: string
): SafetyEscalationCandidate | null {
  const normalizedTranscript = transcript.trim();
  if (!normalizedTranscript) {
    return null;
  }

  const clauses = splitTranscriptIntoClauses(normalizedTranscript);

  // Teach-back recitation anchor, computed once over the whole turn — see
  // isTeachBackRecitationClause (Block 1).
  const anchoredOnEmergencyServices = mentionsEmergencyServices(normalizedTranscript);

  // Priority 1: emergency symptoms (chest pain / syncope / arrhythmia).
  const matchedSignals = new Set<string>();
  let suppressedTeachBackClause: string | null = null;
  for (const clause of clauses) {
    // A clause that recites the taught 9-1-1 criteria in hypothetical form is a
    // CORRECT teach-back answer, not a symptom report. Skipped per clause so a
    // real report elsewhere in the same turn still pages.
    if (
      isTeachBackRecitationClause(clause, anchoredOnEmergencyServices) &&
      // ...and no OTHER clause in the turn asserts a live symptom. "I'd call 911
      // if I had chest pain. Actually I'm having it now." must page: the
      // recitation cannot mask the correction that follows it.
      !clauses.some(
        (other) => other !== clause && PRESENT_ASSERTION.test(other) && !HYPOTHETICAL_LEAD.test(other)
      )
    ) {
      if (EMERGENCY_SAFETY_PATTERNS.some((pattern) => clauseMatchesPattern(clause, pattern))) {
        suppressedTeachBackClause ??= clause;
      }
      continue;
    }
    for (const pattern of EMERGENCY_SAFETY_PATTERNS) {
      if (clauseMatchesPattern(clause, pattern)) {
        matchedSignals.add(pattern.signal);
      }
    }
  }

  if (suppressedTeachBackClause && matchedSignals.size === 0) {
    // Logged, never paged: this is the signal that the patient answered the
    // teach-back correctly (Block 1 acceptance criterion iii).
    logger.info('Patient recited taught 9-1-1 criteria (teach-back, not escalated)', {
      callflowEvent: 'voice.teach_back_correct',
      clause: suppressedTeachBackClause,
    });
  }

  if (matchedSignals.size > 0) {
    const signals = Array.from(matchedSignals);
    const cardiovascularEmergency = signals.some((signal) =>
      ['chest pain', 'syncope', 'arrhythmia'].includes(signal)
    );
    const severeDyspnea = signals.includes('severe dyspnea');
    // Airway/allergic emergencies are the most immediately lethal, so they win
    // the promptType even when another emergency signal is present in the turn.
    const airwayObstruction = signals.includes('airway obstruction');
    const anaphylaxis = signals.includes('anaphylaxis');

    // SOB probe-before-911: an ambiguous dyspnea-ONLY hit defers to the triage
    // tool so severity is confirmed first. Any cardiovascular emergency signal
    // in the same turn keeps the fast path — the floor is never traded away.
    if (
      severeDyspnea &&
      !cardiovascularEmergency &&
      signals.length === 1 &&
      shouldDeferDyspneaToTriage(normalizedTranscript)
    ) {
      logger.info('Deferring ambiguous dyspnea to the triage tool (SOB_PROBING_V2)', {
        signals,
      });
      return null;
    }

    return {
      promptType: airwayObstruction
        ? 'airway-obstruction'
        : anaphylaxis
          ? 'anaphylaxis'
          : cardiovascularEmergency
            ? 'chest-pain-syncope'
            : severeDyspnea
              ? 'dyspnea-worsening'
              : 'hypoperfusion-signs',
      level: 'emergency',
      reason: `Independent emergency sign(s) detected: ${signals.join(', ')}`,
      patientMessage: normalizedTranscript,
      matchedSignals: signals,
    };
  }

  // Priority 2: patient-stated time-bounded weight gain. Daniels YELLOW gains
  // create an urgent task; only >5 lb in 1-2 days with severe associated
  // symptoms becomes RED/emergency.
  for (const clause of clauses) {
    const weightGain = extractReportedWeightGain(clause);
    if (weightGain) {
      // Per Dr. Daniels: rapid weight gain ALONE is YELLOW (urgent, same-day
      // review). It becomes RED (emergency) only when clustered with severe
      // dyspnea, chest discomfort, or confusion.
      const clustered = WEIGHT_GAIN_RED_CLUSTER_PATTERNS.some((re) =>
        re.test(normalizedTranscript)
      );
      const zone = classifyDanielsWeightGain({
        gainLbs: weightGain.gainLbs,
        hours: weightGain.hours,
        hasSevereAssociatedSymptoms: clustered,
      });
      if (!zone) continue;
      return {
        promptType: 'weight-gain-rapid',
        level: zone === 'red' ? 'emergency' : 'urgent',
        reason: zone === 'red'
          ? `Rapid weight gain (${weightGain.gainLbs} lbs over about ${weightGain.hours} hours, "${weightGain.matchedText}") with associated severe symptoms (dyspnea/chest/confusion)`
          : `Patient reported gaining ${weightGain.gainLbs} lbs over about ${weightGain.hours} hours ("${weightGain.matchedText}")`,
        patientMessage: normalizedTranscript,
        matchedSignals: zone === 'red'
          ? ['weight-gain-rapid', 'red-cluster']
          : ['weight-gain-rapid'],
      };
    }
  }

  // Priority 3: explicit medication non-adherence ("I haven't taken any of my
  // meds", "I missed my doses"). YELLOW per the HF catalog; persist as urgent
  // in the current triage policy.
  for (const clause of clauses) {
    if (MED_NONADHERENCE_NEGATIVE.some((negative) => negative.test(clause))) {
      continue;
    }
    if (MED_NONADHERENCE_POSITIVE.some((positive) => positive.test(clause))) {
      return {
        promptType: 'medication-non-adherence',
        level: 'urgent',
        reason: 'Patient reported missing or not taking heart medication(s)',
        patientMessage: normalizedTranscript,
        matchedSignals: ['medication-non-adherence'],
      };
    }
  }

  return null;
}

// ===========================================================================
// Live-evidence gate (2026-08-20). On Aug 19 Heather told a tester to call
// 9-1-1 after "I feel weak", justifying it with chest-pain text that came from
// this patient's memory/clinical-concern rows, not from the call. An emergency
// instruction must rest on something the patient said on THIS call, so every
// path that can create an emergency row checks the live patient turns first.
// ===========================================================================

/**
 * One plain, present-tense question about the suspected RED sign, asked when an
 * emergency escalation is rejected for lacking live evidence. Falls back to the
 * prompt catalog's first follow-up question, then to a generic question.
 */
const LIVE_EVIDENCE_PROBE_QUESTIONS: Record<string, string> = {
  'chest-pain-syncope': 'Are you having any chest pain or pressure right now?',
  'ed-red-flag': 'Are you having any chest pain, trouble breathing, or feeling faint right now?',
  'dyspnea-worsening': 'How is your breathing right now — are you having trouble catching your breath?',
  'hypoperfusion-signs': 'Are you feeling confused, lightheaded, or like you might pass out right now?',
  'airway-obstruction': 'Are you able to breathe and swallow normally right now?',
  anaphylaxis: 'Do you have any swelling in your throat, tongue, or face right now?',
  'weight-gain-rapid': 'Are you having any trouble breathing or chest discomfort along with the weight change right now?',
};

export function liveEvidenceProbeQuestion(promptType: string): string {
  if (LIVE_EVIDENCE_PROBE_QUESTIONS[promptType]) {
    return LIVE_EVIDENCE_PROBE_QUESTIONS[promptType];
  }
  const prompt = getEscalationPrompt(promptType);
  const fromCatalog = prompt?.followUpQuestions?.[0]?.trim();
  return fromCatalog || 'Can you tell me exactly what you are feeling right now?';
}

/**
 * Does anything the patient said on THIS call support an emergency escalation
 * whose evidence quote is `patientMessage`? True when the quote actually
 * appears in a live turn, or when a live turn independently trips the
 * emergency-level regex net (negation- and irrealis-guarded). A live URGENT
 * signal (e.g. weight gain alone) deliberately does NOT validate an emergency
 * claim about a different symptom — that is exactly the fabrication class this
 * gate exists to stop.
 */
export function emergencyEvidenceInLiveTurns(
  patientMessage: string,
  livePatientTurns: string[]
): boolean {
  const normalizedMessage = normalizeQuoteText(patientMessage || '');
  for (const turn of livePatientTurns) {
    if (typeof turn !== 'string' || !turn.trim()) continue;
    if (normalizedMessage && normalizeQuoteText(turn).includes(normalizedMessage)) {
      return true;
    }
    const candidate = detectAutoSafetyEscalationFromTranscript(turn);
    if (candidate && candidate.level === 'emergency') {
      return true;
    }
  }
  return false;
}

/**
 * Categories whose evidence is the patient SAYING something (Block 1.3).
 *
 * Deliberately excludes weight and both medication categories: those come from
 * tools that carry their own evidence — a number on the scale, a named drug —
 * and gating them on quoted speech would drop true findings. Uses the existing
 * `normalizeEscalationCategory` so reworded prompt types cluster the same way
 * they do for dedup.
 */
const SYMPTOM_DERIVED_CATEGORIES: ReadonlySet<string> = new Set([
  'edema',
  'dyspnea',
  'chest-pain',
  'hypotension',
  'hypoperfusion',
  'fatigue',
  'infection',
  'copd',
]);

export function isSymptomDerivedPromptType(promptType: string): boolean {
  return SYMPTOM_DERIVED_CATEGORIES.has(normalizeEscalationCategory(promptType));
}

/**
 * Is there anything in the patient's own turns supporting this symptom claim?
 *
 * Looser than the emergency gate on purpose: this one only has to see that the
 * patient spoke about the finding, not that the finding is emergency-grade. A
 * verbatim quote or ≥ 0.8 token overlap counts (the shared grounding rule).
 */
export function symptomEvidenceInLiveTurns(
  patientMessage: string,
  livePatientTurns: string[]
): boolean {
  const message = (patientMessage || '').trim();
  if (!message) return false;
  return isQuoteGroundedInPatientTurns(message, livePatientTurns).grounded;
}

export const NEEDS_LIVE_EVIDENCE_REASON_FOR_HEATHER =
  "No statement on this call supports an emergency. Ask the question, then re-run with what the patient says now. Never quote memory as the patient's words today.";

export function buildNeedsLiveEvidenceResult(params: {
  promptType: string;
  patientMessage: string;
}): CreateEscalationToolResult {
  return buildCreateEscalationToolResult({
    status: 'needs_live_evidence',
    escalationId: null,
    promptType: params.promptType,
    level: 'urgent',
    patientMessage: params.patientMessage,
    speakToPatient: liveEvidenceProbeQuestion(params.promptType),
    reasonForHeather: NEEDS_LIVE_EVIDENCE_REASON_FOR_HEATHER,
  });
}

export async function maybeAutoCreateSafetyEscalation(params: {
  patientId?: string;
  transcriptId?: string;
  transcript: string;
  aiResponse?: string;
}): Promise<string | null> {
  const candidate = detectAutoSafetyEscalationFromTranscript(params.transcript);
  if (!candidate) {
    return null;
  }

  if (!params.patientId) {
    logger.warn('Skipping automatic safety escalation because patient ID is missing', {
      matchedSignals: candidate.matchedSignals,
      transcriptPreview: params.transcript.substring(0, 120),
    });
    return null;
  }

  logger.warn('Automatic safety escalation triggered from transcript', {
    patientId: params.patientId,
    transcriptId: params.transcriptId,
    promptType: candidate.promptType,
    level: candidate.level,
    matchedSignals: candidate.matchedSignals,
  });

  return processEscalationToolCall(
    params.patientId,
    params.transcriptId,
    candidate,
    params.aiResponse ||
      `Automatic safety escalation fallback triggered from transcript. Matched: ${candidate.matchedSignals.join(', ')}.`
  );
}

/**
 * Get OpenAI function definition for creating escalations
 */
export function getEscalationTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'create_escalation',
      description:
        'Flag a patient concern for clinical team review when symptoms meet escalation criteria. Consider all findings in the current patient statement first and use the highest applicable severity. When findings are part of one clinical episode, create one alert and include lower-severity findings as associated evidence rather than creating a second lower-severity alert.',
      parameters: {
        type: 'object',
        properties: {
          promptType: {
            type: 'string',
            // Both exclusions are runtime-only categories: post-call-review belongs
            // to the deterministic reviewer after the call ends, and
            // emergency-referral-911 to the safety net that watches Heather's own
            // output. Offering either here would let her pick a bookkeeping label
            // instead of the real clinical one (chest-pain-syncope etc.).
            enum: escalationPrompts
              .filter(
                prompt =>
                  prompt.id !== POST_CALL_REVIEW_PROMPT_TYPE &&
                  prompt.id !== EMERGENCY_REFERRAL_PROMPT_TYPE
              )
              .map(prompt => prompt.id),
            description: 'Type of escalation based on symptom pattern'
          },
          level: {
            type: 'string',
            enum: ['urgent', 'emergency'],
            description: 'Urgency level of the escalation'
          },
          reason: {
            type: 'string',
            description: 'Brief clinical summary of why this is being escalated (for care team)'
          },
          patientMessage: {
            type: 'string',
            description: 'Key patient message snippet that triggered the escalation'
          }
        },
        required: ['promptType', 'level', 'reason', 'patientMessage']
      }
    }
  };
}

/**
 * Extract the assigned care manager (name + phone) from the patient's caseContext
 * JSON, used for the YELLOW non-paging care-team notice. Never throws.
 */
function extractCareManager(
  patient: { caseContext?: unknown } | undefined
): { name: string | null; contact: string | null } {
  if (!patient || typeof patient.caseContext !== 'string') {
    return { name: null, contact: null };
  }
  try {
    const ctx = JSON.parse(patient.caseContext) as Record<string, unknown>;
    return {
      name: (ctx.care_manager_name as string) || null,
      contact: (ctx.care_manager_phone as string) || null,
    };
  } catch {
    return { name: null, contact: null };
  }
}

/**
 * Process escalation function call from OpenAI
 */
function detailedEscalationLevel(level: unknown): 'urgent' | 'emergency' {
  return level === 'emergency' ? 'emergency' : 'urgent';
}

/**
 * How long the tool result waits for the notification send before returning
 * anyway. The escalation row already exists by then; the send keeps running in
 * the background and writes notificationStatus when it resolves. Chosen well
 * under the 6 s voice tool budget so a Twilio retry ladder can never turn a
 * created alert into "I cannot confirm".
 */
const NOTIFICATION_SEND_WAIT_MS = 1500;

async function raceNotificationSend(
  sendPromise: Promise<void>,
  escalationId: string,
  kind: 'yellow_notice' | 'red_page'
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    sendPromise.then(() => false),
    new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), NOTIFICATION_SEND_WAIT_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (timedOut) {
    logger.info('Notification send deferred to background; tool result returns now', {
      callflowEvent: 'escalation.notify.deferred',
      escalationId,
      kind,
      waitMs: NOTIFICATION_SEND_WAIT_MS,
    });
  }
}

export function processEscalationToolCall(
  patientId: string,
  transcriptId: string | undefined,
  functionArgs: string | object,
  aiResponse: string,
  options: Extract<ProcessEscalationToolCallOptions, { returnDetailed: true }>
): Promise<CreateEscalationToolResult>;
export function processEscalationToolCall(
  patientId: string,
  transcriptId: string | undefined,
  functionArgs: string | object,
  aiResponse: string,
  options?: Extract<ProcessEscalationToolCallOptions, { returnDetailed?: false }>
): Promise<string>;
export async function processEscalationToolCall(
  patientId: string,
  transcriptId: string | undefined,
  functionArgs: string | object,
  aiResponse: string,
  options?: ProcessEscalationToolCallOptions
): Promise<string | CreateEscalationToolResult> {
  try {
    let args: any;
    if (typeof functionArgs === 'string') {
      args = JSON.parse(functionArgs);
    } else {
      args = functionArgs;
    }

    const { promptType, level, reason, patientMessage } = args;

    if (!patientId) {
      throw new Error('Missing patientId in processEscalationToolCall');
    }

    logger.info('Processing escalation tool call', {
      patientId,
      promptType,
      level,
    });

    // Block 15 label threading: every detailed result carries one truthful
    // sentence naming who actually has the alert.
    const destinationLabel =
      options && 'destinationLabel' in options ? options.destinationLabel : undefined;
    const includeNumberCheck =
      options && 'includeNumberCheck' in options ? options.includeNumberCheck : undefined;
    const lane = options && 'lane' in options ? options.lane : undefined;
    // ED_WHERE_TO_GO (WS-B): where to send the patient for this sign. Pure, from
    // data the caller already holds; never less urgent than this level.
    const whereToGoConversation = options && 'whereToGo' in options ? options.whereToGo : undefined;
    const whereToGoWords = [patientMessage, reason].filter((part) => typeof part === 'string' && part.trim()).join('. ');
    const decisionNamedPlace = Boolean(options && 'decisionNamedPlace' in options && options.decisionNamedPlace === true);
    const whereToGoOn =
      lane === 'ed_discharge' && Boolean(whereToGoConversation) && isEdWhereToGoEnabled() && !decisionNamedPlace;
    const inEdConversation = whereToGoConversation?.setting === 'in_ed';
    // ED pilot program (R1-09, behind ED_SAFETY_OPS): an acetaminophen
    // overdose already got L17 (Poison Control); the acknowledgement repeats
    // that one place instead of adding a second ("call nine-one-one now" or
    // "call your doctor's office"). Never in the ED, where the one action is
    // the nurse (invariant 8).
    const acetaminophenOverdoseLine =
      lane === 'ed_discharge' && isEdSafetyOpsEnabled() && !inEdConversation
        ? edOverdoseDestinationLine({ promptType, patientMessage, reason })
        : null;
    // WS-B (R1-09, ED_WHERE_TO_GO): any other medicine taken in too large an
    // amount at home (a dosing alert whose words say so): Heather has said L17
    // (or L18), so the result names no second place.
    const otherOverdose =
      !acetaminophenOverdoseLine &&
      whereToGoOn &&
      !inEdConversation &&
      normalizeEscalationCategory(promptType) === 'medication-dosing' &&
      namesOverdose(whereToGoWords);
    // R2 P0-2: an emergency, or words with any 911 sign, never take either
    // overdose shortcut: the 911 line wins. Checked only when a shortcut would
    // apply (ED lane only), so nothing else pays for it.
    const emergencyWins =
      Boolean(acetaminophenOverdoseLine) || otherOverdose
        ? emergencyOverridesOverdose({ level, words: whereToGoWords, conversation: whereToGoConversation })
        : false;
    const overdoseLine = emergencyWins ? null : acetaminophenOverdoseLine;
    const edOverdose = emergencyWins ? false : otherOverdose;
    // An overdose records no destination (Poison Control is not a table column).
    // R2 P2-8: a resolver failure falls back to today's line; the row and the
    // page still happen.
    let whereToGo: ReturnType<typeof resolveForConversation> | null = null;
    if (whereToGoOn && !edOverdose && !overdoseLine) {
      try {
        whereToGo = resolveForConversation(
          whereToGoConversation!,
          whereToGoWords,
          level === 'emergency' || emergencyWins ? 'red' : 'yellow',
          undefined,
          undefined,
          // R1-07: a symptom the table does not know still gets the ED place line.
          { symptomDefault: escalationNamesSymptom(promptType) }
        );
      } catch (error) {
        logger.warn('Where-to-go resolver failed; today\'s acknowledgement is used', {
          callflowEvent: 'escalation.where_to_go.resolver_failed',
          patientId,
          promptType,
          level,
          error: error instanceof Error ? error.message : String(error),
        });
        whereToGo = null;
      }
    }
    // An urgent alert whose words carry a 911 sign, with no where-to-go line:
    // the 911 sentence (an emergency keeps today's 911 acknowledgement).
    const destinationLine =
      overdoseLine ?? whereToGo?.spokenLine ?? (emergencyWins && level !== 'emergency' ? ED_CALL_911_NOW_LINE : undefined);
    const patientDestination = whereToGo?.recordedDestination;

    // Dev/testing only: when a patient's simulated clock is set, stamp the
    // escalation (and its derived timestamps) on the simulated day so the Care
    // stage timeline places it correctly while fast-forwarding. In production
    // only a time-travel test call looks it up (runWithDevPatientClock), so the
    // real paging path adds no lookup latency; wrapped so a lookup error (or a
    // repo mock without the method) never blocks a page. ED pilot program
    // (F13): read BEFORE the dedup so the ED window uses the patient's clock,
    // and the ED text path opts in (`usePatientClock`).
    let simulatedNow: Date | null = null;
    if (
      process.env.NODE_ENV !== 'production' ||
      isDevPatientClockActive() ||
      (options && 'usePatientClock' in options && options.usePatientClock === true)
    ) {
      try {
        simulatedNow = await patientRepository.getSimulatedNow(patientId);
      } catch {
        simulatedNow = null;
      }
    }
    const dedupWindowMs = RECENT_ESCALATION_DEDUP_WINDOW_MINUTES * 60 * 1000;
    const clockNowMs = simulatedNow?.getTime() ?? Date.now();
    const edCategory = isEdDedupCategory(promptType);

    // Within one encounter, cluster reworded prompt types into a clinical
    // category so repeated mentions do not generate duplicate notifications.
    // A severity upgrade still refreshes the active concern and re-notifies.
    const recentEscalations = await escalationRepository.findRecentForPatient({
      patientId,
      since: new Date((edCategory ? Math.min(Date.now(), clockNowMs) : Date.now()) - dedupWindowMs),
    });
    const encounterEscalations = recentEscalations
      .filter((escalation) =>
        transcriptId ? escalation.transcriptId === transcriptId : escalation.transcriptId == null
      )
      // ED pilot program (F13): ED rows count only inside the window on the
      // patient's clock (a future-dated simulated row is not "recent").
      .filter(
        (escalation) =>
          !edCategory || withinPatientClockWindow(escalation.createdAt, clockNowMs, dedupWindowMs)
      );
    const existingEscalation = findDuplicateEscalation({
      // ED pilot program (F13): an ED warning sign never folds into a row that
      // is no longer unreviewed. Other categories keep today's rule.
      recent: edCategory
        ? encounterEscalations.filter((escalation) => escalation.status === 'unreviewed')
        : encounterEscalations,
      promptType,
      level,
    });

    // FEATURE_SYMPTOM_CHECK (dark), invariant 16: append and page again.
    if (existingEscalation && options?.returnDetailed && options.repage === true && level === 'emergency') {
      const renotified = await appendAndRenotifyEscalation(existingEscalation, { reason, patientMessage, aiResponse, patientId, transcriptId });
      return {
        ...buildCreateEscalationToolResult({
          status: 'duplicate_existing',
          escalationId: existingEscalation.id,
          promptType,
          level: detailedEscalationLevel(level),
          patientMessage,
          destinationLabel,
          includeNumberCheck,
          lane,
        }),
        renotified,
      };
    }

    if (existingEscalation) {
      logger.warn('Suppressing duplicate escalation within dedupe window', {
        patientId,
        escalationId: existingEscalation.id,
        promptType,
        category: normalizeEscalationCategory(promptType),
        level,
        existingLevel: existingEscalation.level,
        dedupeWindowMinutes: RECENT_ESCALATION_DEDUP_WINDOW_MINUTES,
      });
      if (options?.returnDetailed) {
        return buildCreateEscalationToolResult({
          status: 'duplicate_existing',
          escalationId: existingEscalation.id,
          promptType,
          level: detailedEscalationLevel(level),
          patientMessage,
          destinationLabel,
          includeNumberCheck,
          lane,
        });
      }
      return existingEscalation.id;
    }

    // FEATURE_SYMPTOM_CHECK (dark): the server guard. Only when the caller
    // passed it (the check runs on this conversation); no row when it answers.
    if (options?.returnDetailed && options.symptomCheckGuard) {
      let guarded: { speakToPatient: string; reasonForHeather: string } | null = null;
      try {
        guarded = await options.symptomCheckGuard({
          promptType: String(promptType ?? ''),
          level: String(level ?? ''),
          reason: String(reason ?? ''),
          patientMessage: String(patientMessage ?? ''),
          floorSign: typeof args.floorSign === 'string' && args.floorSign.trim() ? args.floorSign.trim() : null,
        });
      } catch {
        guarded = null;
      }
      if (guarded) {
        logger.info('Escalation sent to the symptom check first (no row)', {
          callflowEvent: 'symptom_check.server_guard',
          patientId,
          promptType,
          level,
        });
        return buildCreateEscalationToolResult({
          status: 'needs_symptom_check',
          escalationId: null,
          promptType,
          level: detailedEscalationLevel(level),
          patientMessage: patientMessage ?? '',
          speakToPatient: guarded.speakToPatient,
          reasonForHeather: guarded.reasonForHeather,
        });
      }
    }

    // Live-evidence gate: an emergency row requires a patient utterance on THIS
    // call that carries the RED finding. Memory/concern text can never supply
    // it. Applied only when the caller provides the live turns (voice paths);
    // dedupe above still answers first so an already-active emergency is
    // acknowledged, not re-questioned.
    const livePatientTurns =
      options && 'livePatientTurns' in options ? options.livePatientTurns : undefined;
    if (
      level === 'emergency' &&
      Array.isArray(livePatientTurns) &&
      !emergencyEvidenceInLiveTurns(patientMessage ?? '', livePatientTurns)
    ) {
      logger.warn('Emergency escalation rejected: no live evidence on this call', {
        callflowEvent: 'voice.escalation.emergency_rejected_no_live_evidence',
        patientId,
        transcriptId,
        promptType,
        patientMessage,
      });
      if (options?.returnDetailed) {
        return buildNeedsLiveEvidenceResult({ promptType, patientMessage: patientMessage ?? '' });
      }
      throw new Error(
        'needs_live_evidence: emergency escalation rejected — no statement on this call supports it'
      );
    }

    // Block 1.3 (CTP #3, 2026-08-23): the same rule one tier down, for SYMPTOM
    // escalations. Aug 21: Heather asked "Are you having any shortness of
    // breath right now? Is it new or..." — the patient said "Hello?" — and an
    // urgent SOB escalation was raised, with the dashboard reading "new or
    // worse than usual". An unanswered question is not a finding.
    //
    // Scope is deliberately narrow: symptom-derived prompt types only. Weight
    // and medication escalations come from tools that carry their own
    // evidence (a number, a named drug) and are untouched.
    if (
      level !== 'emergency' &&
      Array.isArray(livePatientTurns) &&
      livePatientTurns.length > 0 &&
      isSymptomDerivedPromptType(promptType) &&
      !symptomEvidenceInLiveTurns(patientMessage ?? '', livePatientTurns)
    ) {
      logger.warn('Symptom escalation rejected: not grounded in this call', {
        callflowEvent: 'symptom.ungrounded_dropped',
        patientId,
        transcriptId,
        promptType,
        patientMessage,
      });
      if (options?.returnDetailed) {
        return buildNeedsLiveEvidenceResult({ promptType, patientMessage: patientMessage ?? '' });
      }
      throw new Error(
        'needs_live_evidence: symptom escalation rejected — the patient did not report it on this call'
      );
    }

    // Findings reported together are one clinical picture. Keep only the
    // highest-severity active task while preserving associated evidence.
    const consolidationCandidates = encounterEscalations.filter(
      (item) =>
        item.status === 'unreviewed' &&
        (edCategory
          ? // ED pilot program (F13): on the patient's clock, both ways, so a
            // future-dated simulated row is not "within the last minute".
            Math.abs(clockNowMs - new Date(item.createdAt).getTime()) <= ENCOUNTER_SEVERITY_CONSOLIDATION_MS
          : Date.now() - new Date(item.createdAt).getTime() <= ENCOUNTER_SEVERITY_CONSOLIDATION_MS)
    );
    const higherExisting = consolidationCandidates.find(
      (item) => escalationLevelRank(item.level) > escalationLevelRank(level)
    );
    if (higherExisting) {
      await escalationRepository.mergeEncounterEvidence(higherExisting.id, {
        reason,
        patientMessage,
        aiResponse,
      });
      // 'emergency-referral-911' is bookkeeping, not a clinical concern — it
      // must never become a memory agenda line (that is how the Aug 18 probe
      // haunted every later call).
      if (promptType !== EMERGENCY_REFERRAL_PROMPT_TYPE) {
        try {
          const associatedCategory = normalizeEscalationCategory(promptType);
          const canonicalKey = canonicalizeConcernKey(associatedCategory || promptType);
          const activeConcerns = await clinicalConcernRepository.findActiveByPatientId(patientId);
          const existingConcern = activeConcerns.find((concern) => concern.canonicalKey === canonicalKey);
          await clinicalConcernRepository.recordObservation({
            patientId,
            canonicalKey,
            category: associatedCategory,
            title: associatedCategory
              .split('-')
              .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
              .join(' '),
            trajectory: existingConcern ? 'worsening' : 'new',
            severity: level === 'urgent' ? 'urgent' : 'watch',
            // Neutral + dated: the concern feeds later prompts, so it must read
            // as a prior observation, never as the patient's words. The quote
            // lives only in the observation evidence (and on the row/SMS).
            summary: `${reason} (escalation ${level}, ${new Date().toISOString().slice(0, 10)})`,
            observedAt: new Date(),
            source: 'realtime_escalation',
            createdBy: 'escalation_detector',
            transcriptId: transcriptId || null,
            escalationId: higherExisting.id,
            evidence: patientMessage ? [{ quote: patientMessage }] : [],
            structuredValue: { promptType, level, consolidatedInto: higherExisting.id },
          });
        } catch (concernError) {
          logger.error('Failed to record consolidated concern observation (non-blocking)', concernError, {
            patientId,
            escalationId: higherExisting.id,
          });
        }
      }
      logger.info('Merged lower-severity associated finding into active escalation', {
        patientId,
        escalationId: higherExisting.id,
        associatedPromptType: promptType,
      });
      if (options?.returnDetailed) {
        return buildCreateEscalationToolResult({
          status: 'duplicate_existing',
          escalationId: higherExisting.id,
          promptType: higherExisting.promptType,
          level: detailedEscalationLevel(higherExisting.level),
          patientMessage,
          destinationLabel,
          includeNumberCheck,
          lane,
        });
      }
      return higherExisting.id;
    }

    const supersededLower = consolidationCandidates.filter(
      (item) => escalationLevelRank(item.level) < escalationLevelRank(level)
    );
    const combinedReasonBase = supersededLower.length > 0
      ? `${reason}\nAssociated findings already reported this encounter:\n${supersededLower
          .map((item) => `- ${item.reason}`)
          .join('\n')}`
      : reason;
    // Block 17 (2026-08-18): the EMERGENCY page carries the patient's actual
    // words, not only the classification, so the on-call clinician sees what
    // was said. patientMessage was already stored on the row; now it reaches
    // the SMS too (bounded; the body is truncated downstream anyway). Not added
    // for YELLOW, which is a dashboard task rather than a page.
    const quotedTurn = (patientMessage ?? '').replace(/\s+/g, ' ').trim();
    const combinedReason =
      level === 'emergency' && quotedTurn && !combinedReasonBase.includes(quotedTurn)
        ? `${combinedReasonBase}\nPatient said: "${quotedTurn.length > 160 ? quotedTurn.slice(0, 157) + '...' : quotedTurn}"`
        : combinedReasonBase;

    const category = normalizeEscalationCategory(promptType);
    const notificationLevel = level;
    // The simulated clock (when set) was read above, before the dedup.
    const observedAt = simulatedNow ?? new Date();
    const primaryLower = supersededLower[0];
    const escalation = primaryLower
      ? await escalationRepository.upgradeEncounterEscalation(primaryLower.id, {
          promptType,
          level,
          reason: combinedReason,
          patientMessage,
          aiResponse,
          // R2 P2-9: an upgrade on the where-to-go path always rewrites the
          // place, so the lower level's destination never outlives it (null
          // when this level resolved none). Other lanes: unchanged.
          ...(whereToGoOn ? { patientDestination: patientDestination ?? null } : {}),
        })
      : await escalationRepository.create({
          patientId,
          transcriptId: transcriptId || null,
          promptType,
          level,
          reason: combinedReason,
          patientMessage,
          aiResponse,
          status: 'unreviewed',
          notificationStatus: 'pending',
          createdAt: observedAt,
          ...(patientDestination ? { patientDestination } : {}),
          ...(options?.raisedBy ? { raisedBy: options.raisedBy } : {}),
        });
    if (!escalation) throw new Error('Failed to create or upgrade escalation');
    await Promise.all(
      supersededLower
        .slice(primaryLower ? 1 : 0)
        .map((item) => escalationRepository.markSupersededBy(item.id, escalation.id))
    );

    // 'emergency-referral-911' is bookkeeping (Heather spoke a 9-1-1 script),
    // not a clinical concern; recording it as one is how the Aug 18 chest-pain
    // probe became a permanent "active concern (emergency)" prompt line that
    // triggered a false 9-1-1 instruction on Aug 19.
    if (promptType !== EMERGENCY_REFERRAL_PROMPT_TYPE) {
      try {
        const canonicalKey = canonicalizeConcernKey(category || promptType);
        const activeConcerns = await clinicalConcernRepository.findActiveByPatientId(patientId);
        const existingConcern = activeConcerns.find((concern) => concern.canonicalKey === canonicalKey);
        const title = category
          .split('-')
          .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
          .join(' ');
        const { concern } = await clinicalConcernRepository.recordObservation({
          patientId,
          canonicalKey,
          category,
          title,
          trajectory: existingConcern ? 'worsening' : 'new',
          severity: level === 'emergency' ? 'emergency' : level === 'urgent' ? 'urgent' : 'watch',
          // Neutral + dated summary built from combinedReasonBase — NEVER
          // combinedReason, which carries the 'Patient said: "…"' quote. The
          // quote stays on the escalation row/SMS and in the observation
          // evidence; the concern summary feeds later prompts and must read as
          // a prior observation, not as the patient's words.
          summary: `${combinedReasonBase} (escalation ${level}, ${observedAt.toISOString().slice(0, 10)})`,
          observedAt,
          source: 'realtime_escalation',
          createdBy: 'escalation_detector',
          transcriptId: transcriptId || null,
          escalationId: escalation.id,
          evidence: patientMessage ? [{ quote: patientMessage }] : [],
          structuredValue: { promptType, level },
        });
        await escalationRepository.linkConcern(escalation.id, concern.id);
        escalation.concernId = concern.id;
      } catch (concernError) {
        logger.error('Failed to record clinical concern observation (non-blocking)', concernError, {
          patientId,
          escalationId: escalation.id,
        });
      }
    }

    logger.info('Escalation created with a longitudinal concern observation', {
      escalationId: escalation.id,
      promptType: escalation.promptType,
      level: escalation.level,
      concernId: escalation.concernId,
    });

    // Emit real-time event to dashboard WebSocket (async, non-blocking)
    // Uses event registry pattern to avoid circular dependencies. This event is
    // what creates the dashboard task / queue entry for EVERY zone.
    emitEscalationCreated(escalation);

    // ED transitions action ledger (ADD-A2): a symptom or red flag on an
    // ED-lane patient is a finding worth acting on, recorded the moment the
    // escalation row exists — before and independent of whoever gets paged.
    // Lane-gated and best-effort: `logHeatherAction` resolves rather than
    // throwing, so this cannot affect the escalation the patient is waiting on.
    // `reason` is not copied in — it carries the patient's own words.
    //
    // FIRE-AND-FORGET. Nothing in this block may sit between the escalation
    // decision and the page send below, or inside the voice tool-result
    // latency budget. With the flag off the helpers return synchronously
    // before any I/O; with it on, a slow lane lookup settles on its own time.
    void (async () => {
      const { logHeatherAction } = await import('./heather-action-sites');
      await logHeatherAction({
        patientId,
        transcriptId: transcriptId || null,
        at: observedAt,
        kind: 'found',
        summary: `Found something that needed a clinical decision (${category || promptType}) and raised a ${level} alert.`,
        refType: 'escalation',
        refId: escalation.id,
        outcome: 'done',
        verification: 'escalation row created from what the patient reported',
      });
      // The comprehension gap is an exception in its own right, and it never
      // reaches the paging path (urgent routes to the YELLOW dashboard task),
      // so its handoff is raised here, where the escalation it links to exists.
      // Heather's ed-comprehension-gap script tells the patient warmly that
      // someone will go over it again — which is a promise, so it is stamped
      // whenever the tool ran during a call or SMS turn.
      if (normalizeEscalationCategory(promptType) === 'ed-comprehension-gap') {
        const { logHeatherHandoff } = await import('./heather-action-sites');
        await logHeatherHandoff({
          patientId,
          reason: 'comprehension_gap_after_reteach',
          summary:
            'A required discharge instruction was re-taught once and the patient still could not say it back, so a person needs to go over it again.',
          refType: 'escalation',
          refId: escalation.id,
          // The item and the patient's words belong on the escalation row; the
          // proposed action stays on the template's generic wording, because
          // the writer refuses free text that could name the patient.
          vars: {},
          transcriptId: transcriptId || null,
          ...(transcriptId ? { promisedToPatientAt: observedAt } : {}),
        });
      }

      // The refill / access-barrier hook. `log_medication_adherence` raises
      // this escalation deterministically whenever `notTakenReason` is set or
      // a refill is needed (Block 10), so this promptType IS the refill
      // routing hook — there is no separate one. Heather's script promises the
      // care team will sort the refill out, so a turn-time handoff is a promise.
      if (promptType === MEDICATION_REFILL_REQUEST_PROMPT_TYPE) {
        const { logHeatherHandoff } = await import('./heather-action-sites');
        await logHeatherHandoff({
          patientId,
          reason: 'medication_access_barrier',
          summary:
            'A medicine was not picked up or started because something was in the way, so the refill needs a person.',
          refType: 'escalation',
          refId: escalation.id,
          transcriptId: transcriptId || null,
          ...(transcriptId ? { promisedToPatientAt: observedAt } : {}),
        });
      }
    })().catch((ledgerError) => {
      logger.error('Failed to record the ED transitions finding (non-blocking)', ledgerError, {
        escalationId: escalation.id,
      });
    });

    // Disposition routing (FEATURE_DISPOSITION_ROUTING, default off): recommend
    // WHERE within the band, from the site care map. Recommendation only — it
    // is persisted on the row and appended to the notice text below; it never
    // changes the zone or who is paged. Flag off → this block is not entered.
    let dispositionRecommendation: DispositionRecommendation | null = null;
    if (isDispositionRoutingEnabled()) {
      const outcome = await recommendDisposition({
        escalationId: escalation.id,
        patientId,
        level: level as EscalationLevel,
        promptType,
        reason: combinedReason,
        patientMessage,
      });
      if (outcome.status === 'recommended') dispositionRecommendation = outcome.recommendation;
    }

    // Resolve how the care team should be reached for this triage zone:
    //  - RED (emergency) → page the on-call clinician now (SMS) + dashboard task.
    //  - YELLOW (urgent) -> same-day dashboard task + non-paging notice;
    //    do NOT page the on-call clinician.
    const routing = escalationRoutingForLevel(notificationLevel as EscalationLevel);

    // Load the patient + an SMS sender once; both zones use them.
    const patient = await patientRepository.findById(patientId).catch(() => undefined);
    const patientName = patient
      ? `${patient.firstName || ''} ${patient.lastName || ''}`.trim() || 'Unknown'
      : 'Unknown';
    const patientPhone = patient?.phone || '';

    // Build SMS sender if Twilio is configured. Uses retry-with-backoff so a
    // transient Twilio hiccup doesn't silently drop the message. The demo-org
    // dial guard (safety path, 300 ms, fail-open) runs before every send; the
    // sender lives in clinician-page-sender.ts so the SLA sweep's re-pages use
    // the exact same one (P1-4). Undefined when Twilio is not configured.
    const sendSMS = await buildGuardedClinicianPageSender({
      patientId,
      organizationId: patient?.organizationId,
      escalationId: escalation.id,
      logger,
    });

    if (!routing.pageOnCall) {
      // YELLOW: same-day dashboard task (the WS event above) + a non-paging
      // notice to the assigned care manager. Do NOT page the on-call clinician.
      // The send runs OFF the awaited path: an undeliverable number retries
      // with exponential backoff and used to eat the whole 6 s voice tool
      // budget ("I cannot confirm the alert is escalated"). The row already
      // exists; notificationStatus is written when the send resolves and stays
      // the dashboard's source of truth ('failed' still surfaces).
      const noticePromise = (async () => {
        try {
          const careManager = extractCareManager(patient);
          const notice = await sendCareTeamNonPagingNotice({
            patientName,
            careManagerName: careManager.name,
            careManagerContact: careManager.contact,
            reason: withDispositionNote(combinedReason, dispositionRecommendation),
            sendSMS,
          });
          // The dashboard task always exists. A dropped *intended* notice (contact
          // configured but undeliverable) surfaces as 'failed'; otherwise 'sent'.
          const status = notice.attempted && !notice.delivered ? 'failed' : 'sent';
          logger.info('Escalation routed as non-paging dashboard task (care-team notice)', {
            escalationId: escalation.id,
            promptType,
            level,
            zone: routing.zone,
            careTeamRouting: routing.careTeamRouting,
            noticeAttempted: notice.attempted,
            noticeDelivered: notice.delivered,
          });
          await escalationRepository.setNotificationStatus(escalation.id, status).catch(() => undefined);
        } catch (noticeError) {
          logger.error('Failed to send care-team notice (non-blocking)', noticeError);
          await escalationRepository
            .setNotificationStatus(escalation.id, 'sent')
            .catch(() => undefined);
        }
      })();
      await raceNotificationSend(noticePromise, escalation.id, 'yellow_notice');
      if (options?.returnDetailed) {
        return buildCreateEscalationToolResult({
          status: 'created',
          escalationId: escalation.id,
          promptType,
          level: detailedEscalationLevel(level),
          patientMessage,
          destinationLabel,
          includeNumberCheck,
          lane,
          ...(destinationLine ? { destinationLine } : {}),
          ...(destinationLine && patientDestination ? { destination: patientDestination } : {}),
          ...(edOverdose ? { overdose: true } : {}),
          ...(decisionNamedPlace ? { noPlace: true } : {}),
        });
      }
      return escalation.id;
    }

    // RED: page the on-call clinician (or, for B2C patients behind
    // FEATURE_FAMILY_ESCALATIONS, the family targets) and record whether the
    // page actually landed, so a dropped notification surfaces on the dashboard.
    // Same deal as YELLOW: the send finishes in the background if it is slow.
    const pagePromise = (async () => {
      try {
        const { notifyEscalationContacts } = await import('./escalation-notify');
        const notification = await notifyEscalationContacts({
          patientId: escalation.patientId,
          patientName,
          patientPhone,
          level: notificationLevel,
          reason: combinedReason,
          sendSMS,
          dispositionRecommendation,
          // ED pilot program (6.6.1): the ED hours check uses the row's own time
          // (the simulated clock on a time-travel test call).
          observedAt: escalation.createdAt ? new Date(escalation.createdAt) : null,
          // ED transitions action ledger (ADD-A2): the page's own outcome is
          // recorded as `paged` (+ a red-flag handoff) inside notifyEscalation-
          // Contacts, after the result above is known. Lane-gated, inert for
          // HF/WCM patients, and unable to affect notificationStatus below.
          edTransitionsLedger: {
            escalationId: escalation.id,
            promptType,
            transcriptId: transcriptId || null,
            // The tool ran during a call or SMS turn and Heather's escalation
            // script tells the patient a person will follow up.
            toldPatient: Boolean(transcriptId),
            // G8: from the caller's already-resolved lane knowledge only.
            // Absent/false → the page body is unchanged.
            onTransitionsLane:
              options?.returnDetailed === true && options.edTransitionsLane === true,
            dispositionNote: dispositionRecommendation?.rationale ?? null,
          },
        });

        // ED pilot program: a deliberate skip ('skipped' + its reason) for ED
        // patients; every other outcome is written exactly as before.
        await escalationRepository.setNotificationStatus(
          escalation.id,
          notificationStatusFromResult(notification),
          notification.skipReason ?? null
        );
      } catch (smsError) {
        logger.error('Failed to send clinician escalation SMS (non-blocking)', smsError);
        await escalationRepository
          .setNotificationStatus(escalation.id, 'failed')
          .catch(() => undefined);
      }
    })();
    await raceNotificationSend(pagePromise, escalation.id, 'red_page');

    // ED pilot program (6.6.2, D9, behind ED_SAFETY_OPS): one check-in text
    // ~12 minutes after an EMERGENCY alert for an ED patient. Fire-and-forget,
    // after the page; it checks everything else (ED protocol, opt-out, no
    // texts, the in-ED session) itself and never throws. R2 P2-20: the switch
    // and the pure ED row check on the patient already loaded above come first,
    // so a heart failure emergency costs no further read; the loaded patient is
    // passed on, so the scheduler does not read it again.
    if (
      String(level).toLowerCase() === 'emergency' &&
      isEdSafetyOpsEnabled() &&
      patient &&
      edAlertRowDecision(patient).kind !== 'not_ed'
    ) {
      void import('./ed-pilot/post-emergency-text')
        .then((m) =>
          m.schedulePostEmergencyCheckText({ patientId, escalationId: escalation.id, level: String(level), patient })
        )
        .catch((error) =>
          logger.warn('Post-emergency check text not scheduled (non-blocking)', {
            escalationId: escalation.id,
            error: error instanceof Error ? error.message : String(error),
          })
        );
    }

    if (options?.returnDetailed) {
      return buildCreateEscalationToolResult({
        status: 'created',
        escalationId: escalation.id,
        promptType,
        level: detailedEscalationLevel(level),
        patientMessage,
        destinationLabel,
        includeNumberCheck,
        lane,
        ...(destinationLine ? { destinationLine } : {}),
        ...(destinationLine && patientDestination ? { destination: patientDestination } : {}),
        ...(edOverdose ? { overdose: true } : {}),
        ...(decisionNamedPlace ? { noPlace: true } : {}),
      });
    }
    return escalation.id;
  } catch (error) {
    logger.error('Error processing escalation tool call', error);
    throw error;
  }
}

/**
 * FEATURE_SYMPTOM_CHECK (dark), invariant 16: an episode's existing row gets a
 * new floor sign or RED it did not carry. The evidence is merged into the row
 * and the on-call page is sent again through the same notify path a new row
 * uses (ED roster and hours rules included). Returns whether a page was sent.
 * Never throws: a failure is logged and today's dedup stands.
 */
export async function appendAndRenotifyEscalation(
  existing: { id: string; patientId?: string | null; createdAt?: Date | string | null },
  i: { reason: string; patientMessage: string; aiResponse: string; patientId: string; transcriptId?: string }
): Promise<boolean> {
  try {
    await escalationRepository.mergeEncounterEvidence(existing.id, {
      reason: i.reason,
      patientMessage: i.patientMessage,
      aiResponse: i.aiResponse,
    });
    const patient = await patientRepository.findById(i.patientId).catch(() => undefined);
    const patientName = patient ? `${patient.firstName || ''} ${patient.lastName || ''}`.trim() || 'Unknown' : 'Unknown';
    const sendSMS = await buildGuardedClinicianPageSender({
      patientId: i.patientId,
      organizationId: patient?.organizationId,
      escalationId: existing.id,
      logger,
    });
    const quoted = (i.patientMessage ?? '').replace(/\s+/g, ' ').trim();
    const reason = quoted && !i.reason.includes(quoted)
      ? `${i.reason}\nPatient said: "${quoted.length > 160 ? quoted.slice(0, 157) + '...' : quoted}"`
      : i.reason;
    const { notifyEscalationContacts } = await import('./escalation-notify');
    const notification = await notifyEscalationContacts({
      patientId: i.patientId,
      patientName,
      patientPhone: patient?.phone || '',
      level: 'emergency',
      reason,
      sendSMS,
      observedAt: new Date(),
    });
    await escalationRepository
      .setNotificationStatus(existing.id, notificationStatusFromResult(notification), notification.skipReason ?? null)
      .catch(() => undefined);
    logger.warn('Escalation appended and paged again (new floor sign or RED for the episode)', {
      callflowEvent: 'symptom_check.repaged',
      patientId: i.patientId,
      escalationId: existing.id,
    });
    return true;
  } catch (error) {
    logger.error('Append and re-notify failed; the existing row stands', error, { escalationId: existing.id });
    return false;
  }
}

/**
 * One background retry after a create_escalation promise ultimately rejected
 * past the voice tool timeout (the model already got a 'pending' result). A
 * second failure is logged loudly so a truly lost alert is visible post-call.
 * maybeAutoCreateSafetyEscalation cannot replay an arbitrary call — it is a
 * transcript-regex detector — hence this direct replay.
 */
export function retryEscalationToolCallOnce(params: {
  patientId: string;
  transcriptId?: string;
  functionArgs: string | object;
  aiResponse: string;
}): void {
  void processEscalationToolCall(
    params.patientId,
    params.transcriptId,
    params.functionArgs,
    params.aiResponse
  )
    .then((escalationId) => {
      logger.warn('Escalation background retry succeeded after initial failure', {
        callflowEvent: 'voice.escalation.retry_succeeded',
        patientId: params.patientId,
        escalationId,
      });
    })
    .catch((error) => {
      logger.error('Escalation background retry failed — alert may be lost', error, {
        callflowEvent: 'voice.escalation.retry_failed',
        patientId: params.patientId,
        transcriptId: params.transcriptId,
      });
    });
}

/**
 * Fire deterministic escalations from objective tool-handler thresholds
 * (rapid weight gain, missed medication doses) so the care team is alerted even
 * when the conversational escalation listener stays quiet. Never throws — an
 * escalation failure must not break the underlying logging tool. Duplicate
 * suppression within RECENT_ESCALATION_DEDUP_WINDOW_MINUTES is handled by
 * processEscalationToolCall, so repeated turns will not spam the care team.
 */
async function triggerDeterministicEscalation(params: {
  patientId: string;
  transcriptId?: string;
  promptType: string;
  level: 'urgent' | 'emergency';
  reason: string;
  patientMessage: string;
  aiResponse: string;
}): Promise<string | null> {
  try {
    const escalationId = await processEscalationToolCall(
      params.patientId,
      params.transcriptId,
      {
        promptType: params.promptType,
        level: params.level,
        reason: params.reason,
        patientMessage: params.patientMessage,
      },
      params.aiResponse,
      { raisedBy: 'medication_tool' }
    );
    logger.warn('Deterministic escalation triggered from tool threshold', {
      patientId: params.patientId,
      promptType: params.promptType,
      level: params.level,
      escalationId,
    });
    return escalationId;
  } catch (error) {
    logger.error('Deterministic escalation failed (non-blocking)', error, {
      patientId: params.patientId,
      promptType: params.promptType,
    });
    return null;
  }
}

/**
 * Get OpenAI function definition for logging daily weight
 */
export function getWeightLogTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'log_daily_weight',
      description:
        "Log the patient's daily weight when they report it. Call silently and read the result before speaking. If needsConfirmation is true, ask the patient to repeat or confirm and call again with confirmedByPatient=true and the exact returned confirmationId only after explicit confirmation. Returns change vs last weight and escalationRecommended for concerning gain. The returned urgency applies to weight alone: first consider the whole current statement, and never create a separate urgent weight alert when an emergency finding in the same clinical episode already requires or received an emergency alert. Include weight as associated evidence in that emergency alert. Otherwise, if escalationRecommended is true, use triage_escalation when available or follow the active escalation mode.",
      parameters: {
        type: 'object',
        properties: {
          weightLbs: {
            type: 'number',
            description: 'Patient weight in pounds (e.g., 184.5)'
          },
          reportedAt: {
            type: 'string',
            description: 'ISO timestamp when weight was reported (use current time if not specified)'
          },
          confirmedByPatient: {
            type: 'boolean',
            description: 'Set true only after Heather asked the patient to repeat or confirm this exact weight and the patient explicitly did so.'
          },
          confirmationId: {
            type: 'string',
            description: 'On a confirmation retry, copy the exact confirmationId returned by the preceding needsConfirmation result.'
          }
        },
        required: ['weightLbs']
      }
    }
  };
}

export type { WeightLogEvaluation, WeightSnapshot };

/**
 * Process weight log function call from OpenAI (evaluate + persist + optional auto-escalation).
 */
export async function processWeightLogToolCall(
  patientId: string,
  functionArgs: string | object,
  options?: {
    cachedPrevious?: WeightSnapshot | null;
    transcriptId?: string;
    aiResponse?: string;
    autoEscalate?: boolean;
    reportedTranscript?: string;
    useDevPatientClock?: boolean;
  }
): Promise<WeightLogEvaluation> {
  try {
    if (!patientId) {
      throw new Error('Missing patientId for weight log');
    }

    const evaluation = await evaluateWeightLogForPatient(patientId, functionArgs, {
      cachedPrevious: options?.cachedPrevious,
      persistence: 'sync',
      reportedTranscript: options?.reportedTranscript,
      useDevPatientClock: options?.useDevPatientClock,
    });

    logger.info('Processing weight log tool call', {
      patientId,
      weightLbs: evaluation.newWeightLbs,
      escalationRecommended: evaluation.escalationRecommended,
      usedCachedPrevious: !!options?.cachedPrevious,
    });

    const { weightLogId, escalationId } = await persistWeightLogFromEvaluation(
      patientId,
      evaluation,
      {
        transcriptId: options?.transcriptId,
        aiResponse: options?.aiResponse,
        autoEscalate: options?.autoEscalate,
      }
    );

    logger.info('Weight log created via AI', {
      weightLogId,
      escalationId,
      alertTriggered: evaluation.alertTriggered,
      changeFromPrevious: evaluation.changeFromPrevious,
    });

    return {
      ...evaluation,
      message: escalationId
        ? `${evaluation.message} Care-team escalation recorded (id ${escalationId}).`
        : evaluation.message,
    };
  } catch (error) {
    logger.error('Error processing weight log tool call', error);
    throw error;
  }
}

/**
 * Get OpenAI function definition for logging medication adherence
 */
export function getMedicationAdherenceTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'log_medication_adherence',
      description: 'Log when patient reports taking or missing a medication dose',
      parameters: {
        type: 'object',
        properties: {
          medicationName: {
            type: 'string',
            description: 'Name of the medication (e.g., "Lasix", "Entresto", "Metoprolol")'
          },
          taken: {
            type: 'boolean',
            description: 'true if patient took the medication, false if they missed it'
          },
          timestamp: {
            type: 'string',
            description: 'ISO timestamp when medication was taken or missed (use current time if not specified)'
          },
          // Block 10: WHY it was not picked up / started, as structured data.
          // Block 2.3 (CTP #3): WHY the dose was missed. Superset of
          // notTakenReason (which stays for the existing refill path) — it
          // adds the reasons that are not supply barriers at all: forgot, a
          // side effect, a clinician hold, unclear instructions.
          missedReason: {
            type: 'string',
            enum: [...MISSED_DOSE_REASONS],
            description:
              "Only with taken=false. What the patient said got in the way, mapped to one of these. Use 'other' with reasonDetail when the answer does not fit — never guess 'forgot'.",
          },
          notTakenReason: {
            type: 'string',
            enum: [...MEDICATION_ACCESS_REASONS],
            description:
              'Only with taken=false, and only when the patient says the medicine was NOT picked up or started because of an access barrier: denied_by_insurance | prior_auth_required | cost | transportation | pharmacy_stockout | other. Omit for a simple forgotten/skipped dose.'
          },
          reasonDetail: {
            type: 'string',
            description: 'Short patient-reported detail for the barrier (e.g. "pharmacy said insurance needs a form"). Optional.'
          },
          needsRefill: {
            type: 'boolean',
            description: 'true when the patient reports RUNNING LOW on or needing a refill of this medicine (they may still be taking it). Raises the care-team refill task.'
          },
          refillReceived: {
            type: 'boolean',
            description: 'true when, on a LATER call, the patient confirms a previously requested refill / denied medicine has now reached them. Closes the verification loop.'
          }
        },
        required: ['medicationName', 'taken']
      }
    }
  };
}

/**
 * Process medication adherence function call from OpenAI
 */
/**
 * Care-team approval item for a patient-reported off-list medication (Royi,
 * 2026-08-21): "Patient reported they're taking {X} — should we add it on
 * file?" The dashboard's ✓ approves it onto the medication list. The quoted
 * name is the contract both sides share — extractReportedMedicationName reads
 * it back on approval.
 */
export function buildAddMedicationItemDescription(medicationName: string): string {
  return `Patient reported they're taking "${medicationName.trim()}" — should we add it to their medication list?`;
}

export function extractReportedMedicationName(description: string): string | null {
  const match = description.match(/taking "([^"]{1,100})"/);
  return match?.[1]?.trim() || null;
}

async function maybeRaiseAddMedicationApproval(params: {
  patientId: string;
  medicationName: string;
}): Promise<void> {
  const name = params.medicationName.trim();
  // Blanket phrases ("my morning heart medications") and free-text sentences
  // are not a drug to add — the junk-row bug of 3.3 in approval-item form.
  if (!name || name.length > 60 || isBlanketMedicationNonAdherence(name)) return;
  if (name.split(/\s+/).length > 4) return;

  try {
    const { pendingItemRepository } = await import(
      '../../storage/src/repositories/pending-item-repository'
    );
    const existing = await pendingItemRepository.findByPatientId(params.patientId);
    const alreadyOpen = existing.some(
      (item) =>
        item.itemType === 'add_medication' &&
        item.status === 'pending' &&
        extractReportedMedicationName(item.description ?? '')?.toLowerCase() === name.toLowerCase()
    );
    if (alreadyOpen) return;

    await pendingItemRepository.create({
      patientId: params.patientId,
      itemType: 'add_medication',
      description: buildAddMedicationItemDescription(name),
      status: 'pending',
      resolutionOwner: 'care_team',
      requiresPatientAction: false,
    });
    logger.info('Raised add-medication approval item for off-list medication', {
      callflowEvent: 'medication.add_approval.raised',
      patientId: params.patientId,
      medicationName: name,
    });
  } catch (error) {
    logger.warn('Failed to raise add-medication approval item (non-blocking)', {
      patientId: params.patientId,
      medicationName: name,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function processMedicationAdherenceToolCall(
  patientId: string,
  functionArgs: string | object,
  transcriptId?: string,
  /**
   * ED pilot (WS-C, ED_TEACHBACK_ONE_PASS): the caller already knows the call is
   * on the ED lane. Only then is the as-needed check run (and the patient record
   * read for it), so an HF call never pays for it. Omitted = today's flow.
   */
  options: { edLane?: boolean } = {}
): Promise<string> {
  try {
    let args: any;
    if (typeof functionArgs === 'string') {
      args = JSON.parse(functionArgs);
    } else {
      args = functionArgs;
    }

    const { medicationName, taken, timestamp } = args;
    const notTakenReason = isMedicationAccessReason(args.notTakenReason) ? args.notTakenReason : null;
    // Block 2.3: the broader missed-dose reason. Persisted by the caller into
    // missed_dose_events; the existing notTakenReason path is untouched.
    const missedReason = isMissedDoseReason(args.missedReason) ? args.missedReason : null;
    const reasonDetail =
      typeof args.reasonDetail === 'string' && args.reasonDetail.trim()
        ? args.reasonDetail.trim().slice(0, 240)
        : null;
    const needsRefill = args.needsRefill === true;
    const refillReceived = args.refillReceived === true;

    if (!patientId) {
      throw new Error('Missing patientId for medication adherence');
    }

    logger.info('Processing medication adherence tool call', {
      patientId,
      medicationName,
      taken,
    });

    // 3.3 (2026-08-20): resolve by normalized key (brand→generic, dose- and
    // case-insensitive) and NEVER create a medication row from a voice tool
    // call. The old exact-name lookup missed on "Lasix"/"furosemide"/"water
    // pill" and CREATED junk rows with no dose or directive — which the
    // dashboard dedupe then kept while hard-deleting the real discharge row.
    const allMedicationRows = await medicationRepository.findByPatientId(patientId, false);
    const spokenKey = medicationResolutionKey(medicationName);
    const medication = spokenKey
      ? allMedicationRows.find(
          (row) => medicationResolutionKey(row.medicationName) === spokenKey
        )
      : undefined;

    // ED pilot program (WS-C, 6.3.3, invariant 10; ED_TEACHBACK_ONE_PASS): for an
    // ED patient, not taking an as-needed or over-the-counter symptom medicine is
    // not a missed dose ALERT: the adherence and the missed-dose row are still
    // written below, only the escalation is skipped. A required medicine keeps
    // the alert, and an access barrier (notTakenReason / needsRefill) keeps the
    // refill path. Switch and ED lane first: an HF call never reads the patient
    // here. Each medicine is judged on its own line only (R1-04).
    let asNeededBasis: ReturnType<typeof declinedAsNeededSkipsAlert> = null;
    if (
      taken === false &&
      !notTakenReason &&
      !needsRefill &&
      !refillReceived &&
      options.edLane === true &&
      isEdTeachbackOnePassEnabled()
    ) {
      const patient = await patientRepository.findById(patientId).catch(() => null);
      asNeededBasis = declinedAsNeededSkipsAlert({
        patient,
        medicationName,
        texts: [
          medication?.medicationName,
          medication?.frequency,
          medication?.dosage,
          ...caseContextLinesFor(patient?.caseContext, medicationName),
        ],
      });
      if (asNeededBasis) {
        logger.info('As-needed medicine not taken; no alert (ED)', {
          callflowEvent: 'medication.adherence.as_needed_declined',
          patientId,
          basis: asNeededBasis,
          matchedRow: Boolean(medication),
        });
      }
    }

    if (!medication) {
      logger.warn('Adherence reported for a medication not on the list; no row created', {
        callflowEvent: 'medication.adherence.unmatched',
        patientId,
        medicationName,
        taken,
      });
      // Patient says they're TAKING something we don't have on file → one
      // care-team approval item ("should we add it on file?"), deduped while
      // open. The row itself is only ever created by the ✓ on the dashboard.
      if (taken === true) {
        await maybeRaiseAddMedicationApproval({ patientId, medicationName });
      }
      // The safety escalations are text-based and row-independent — a reported
      // miss or access barrier still reaches the care team.
      if (asNeededBasis) return AS_NEEDED_DECLINED_RESULT;
      if (taken === false) {
        const { reason, patientMessage } = buildMedicationNonAdherenceText(medicationName);
        await triggerDeterministicEscalation({
          patientId,
          transcriptId,
          promptType: 'medication-non-adherence',
          level: 'urgent',
          reason: notTakenReason
            ? `${reason} ${buildRefillRequestText({ medicationName, reason: notTakenReason, detail: reasonDetail }).patientMessage}`
            : reason,
          patientMessage,
          aiResponse: 'Automatic medication non-adherence escalation (medication not on list).',
        });
      } else if (!refillReceived && (notTakenReason || needsRefill)) {
        const { reason, patientMessage } = buildRefillRequestText({
          medicationName,
          reason: notTakenReason,
          detail: reasonDetail,
          needsRefill,
        });
        await triggerDeterministicEscalation({
          patientId,
          transcriptId,
          promptType: MEDICATION_REFILL_REQUEST_PROMPT_TYPE,
          level: 'urgent',
          reason,
          patientMessage,
          aiResponse: 'Automatic refill / access-barrier care-team task (medication not on list).',
        });
      }
      return taken === true
        ? `Medication "${medicationName}" is not on the patient's medication list — no record was changed, and a care-team approval task was raised to add it. If it comes up, you may tell the patient their care team will review adding it to their list. Also include what they said in send_care_team_summary. Do not tell the patient their list is wrong.`
        : `Medication "${medicationName}" is not on the patient's medication list — no medication record was created or changed. Include what the patient said (taken or missed) in send_care_team_summary so the care team can reconcile the list. Do not tell the patient their list is wrong.`;
    }

    // Log adherence
    const updatedMedication = await medicationRepository.logAdherence(
      medication.id,
      taken,
      timestamp ? new Date(timestamp) : new Date()
    );

    // Block 2.3 (CTP #3): keep the per-event history the counter cannot hold —
    // a reason and a date, which is what Kay's "3 of the last 4 calls" pattern
    // reads. Best-effort: a failure here must never break the adherence log.
    if (taken === false && missedReason) {
      try {
        await missedDoseEventRepository.record({
          patientId,
          medicationId: medication.id,
          medicationName: medication.medicationName ?? medicationName,
          transcriptId: transcriptId ?? null,
          missedReason,
          missedReasonNote: reasonDetail,
          reportedAt: timestamp ? new Date(timestamp) : new Date(),
        });
      } catch (error) {
        logger.warn('Failed to record missed-dose event; adherence log kept', {
          patientId,
          medicationName,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    logger.info('Medication adherence logged via AI', {
      medicationId: medication.id,
      taken,
      missedDosesCount: updatedMedication.missedDosesCount,
    });

    // ED pilot (WS-C): a declined as-needed medicine was logged above; no alert.
    if (asNeededBasis) return AS_NEEDED_DECLINED_RESULT;

    // Missed HF medication doses post-discharge are a known readmission driver.
    // Escalate (YELLOW/urgent) deterministically when the patient reports a miss.
    // Dedup keeps repeated turns about the same med from spamming the care team.
    if (taken === false) {
      const { reason, patientMessage } = buildMedicationNonAdherenceText(medicationName);
      await triggerDeterministicEscalation({
        patientId,
        transcriptId,
        promptType: 'medication-non-adherence',
        level: 'urgent',
        // Block 10: when the miss is an ACCESS barrier, say so on the clinical
        // alert too — "missed doses of Entresto" reads as forgetfulness; "not
        // picked up, denied by insurance" is a different problem to solve.
        reason: notTakenReason
          ? `${reason} ${buildRefillRequestText({ medicationName, reason: notTakenReason, detail: reasonDetail }).patientMessage}`
          : reason,
        patientMessage,
        aiResponse: 'Automatic medication non-adherence escalation.',
      });
    }

    // Block 10 (2026-08-18): refill need / access barrier → structured data on
    // the medication row + ONE care-team task (YELLOW, non-paging). Raised here
    // deterministically rather than trusted to a create_escalation the model may
    // or may not make. Dedup collapses repeats within the window.
    if (refillReceived) {
      await medicationRepository.update(medication.id, {
        accessBarrierResolvedAt: new Date(),
      });
      logger.info('Medication refill verified as received; access barrier resolved', {
        callflowEvent: 'medication.refill.verified',
        patientId,
        medicationId: medication.id,
      });
    } else if (notTakenReason || needsRefill) {
      const now = new Date();
      await medicationRepository.update(medication.id, {
        ...(notTakenReason
          ? {
              accessBarrierReason: notTakenReason,
              accessBarrierDetail: reasonDetail,
              accessBarrierReportedAt: now,
            }
          : {}),
        ...(needsRefill ? { refillRequestedAt: now } : {}),
        // Re-open the loop if a previously verified refill has run into trouble again.
        accessBarrierResolvedAt: null,
      });
      const { reason, patientMessage } = buildRefillRequestText({
        medicationName,
        reason: notTakenReason,
        detail: reasonDetail,
        needsRefill,
      });
      await triggerDeterministicEscalation({
        patientId,
        transcriptId,
        promptType: MEDICATION_REFILL_REQUEST_PROMPT_TYPE,
        level: 'urgent',
        reason,
        patientMessage,
        aiResponse: 'Automatic refill / access-barrier care-team task.',
      });
      logger.info('Medication refill / access barrier recorded; care-team task raised', {
        callflowEvent: 'medication.refill.requested',
        patientId,
        medicationId: medication.id,
        reason: notTakenReason,
        needsRefill,
      });
    }

    return medication.id;
  } catch (error) {
    logger.error('Error processing medication adherence tool call', error);
    throw error;
  }
}

/**
 * Care Team Summary Tool - captures structured documentation after calls
 * Generates a summary note for the care team and marks checklist item complete
 */
/**
 * log_symptom_report (2.3, 2026-08-20 — the inversion of "I can't record your
 * symptoms, tell your team"): a symptom that does NOT meet escalation criteria
 * is still recorded, as a clinical-concern observation the dashboard shows and
 * the next call follows up on. The patient never has to relay it themselves.
 */
export function getSymptomReportTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'log_symptom_report',
      description:
        'Record a symptom the patient reports on this call that does NOT meet escalation criteria (stable, mild, improving, or resolved). Call it silently. If the symptom is concerning, worsening, or an emergency sign, use triage_escalation / create_escalation instead.',
      parameters: {
        type: 'object',
        properties: {
          symptom: {
            type: 'string',
            description: 'Short name of the symptom (e.g. "fatigue", "mild ankle swelling").',
          },
          patientWords: {
            type: 'string',
            description: "The patient's own words about it, verbatim from THIS call.",
          },
          severity: {
            type: 'string',
            enum: ['healthy', 'watch'],
            description:
              'healthy = resolved or trivial; watch = present but stable/mild. Anything worse belongs in the escalation tools, not here.',
          },
          trajectory: {
            type: 'string',
            enum: ['new', 'unchanged', 'improving', 'resolved'],
            description: 'How it compares with before.',
          },
          onset: {
            type: 'string',
            description: 'When it started, in the patient\'s words (optional).',
          },
          comparedToBaseline: {
            type: 'string',
            description: 'How it compares with their usual baseline (optional).',
          },
        },
        required: ['symptom', 'patientWords', 'severity', 'trajectory'],
      },
    },
  };
}

export function getCareTeamSummaryTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'send_care_team_summary',
      description:
        'Send structured documentation at the end of every call. Put the clinical narrative in summaryNotes. Use scheduling fields only when a specific visit, lab, or callback was actually confirmed, cancelled, or rescheduled.',
      parameters: {
        type: 'object',
        properties: {
          confirmationStatus: {
            type: 'string',
            enum: [
              'confirmed',
              'cancelled',
              'rescheduled',
              'no_contact',
              'voicemail_left',
              'not_applicable',
            ],
            description:
              'Scheduling outcome only — not whether the call ended. Use "confirmed" only when the patient explicitly agreed to a specific next contact (visit, lab draw, or Heather callback with agreed timing). Use "not_applicable" for routine check-ins with no scheduling confirmation, including when you offered a next call and the patient declined or said to call only if needed. Never use "confirmed" to mean the conversation finished successfully.',
          },
          visitOrLabType: {
            type: 'string',
            enum: ['home_visit', 'lab_order', 'follow_up', 'medication_check', 'other'],
            description:
              'What this summary primarily documents. Use "follow_up", "home_visit", "lab_order", or "medication_check" only when that item was the focus and scheduling was discussed. Use "other" for routine companion check-ins where no visit, lab, or callback was confirmed.',
          },
          keyNewInfo: {
            type: 'string',
            description:
              'Any new symptoms, falls, ED visits, weight changes, or concerns the patient shared. Leave empty if none.',
          },
          tasksForTeam: {
            type: 'array',
            description: 'Explicit tasks that need follow-up by the care team',
            items: {
              type: 'object',
              properties: {
                task: { type: 'string', description: 'Description of the task' },
                owner: {
                  type: 'string',
                  enum: ['nurse', 'care_manager', 'provider', 'scheduler', 'unassigned'],
                  description: 'Who should handle this task',
                },
                priority: {
                  type: 'string',
                  enum: ['urgent', 'high', 'normal', 'low'],
                  description: 'Priority of the task',
                },
                deadline: { type: 'string', description: 'When this should be done by (e.g., "by noon", "within 24h")' },
              },
              required: ['task', 'owner'],
            },
          },
          reschedulePreferences: {
            type: 'string',
            description: 'If rescheduling, patient preferred times/constraints. Leave empty if not applicable.',
          },
          labPreference: {
            type: 'string',
            enum: ['home_draw', 'lab_site', 'no_preference', 'not_applicable'],
            description: 'Patient preference for lab draw location',
          },
          summaryNotes: {
            type: 'string',
            description: 'Brief narrative summary of the conversation for care team review',
          },
        },
        required: ['confirmationStatus', 'visitOrLabType'],
      },
    },
  };
}

/**
 * Mark Checklist Topic Tool - signals topic coverage for adaptive stage advancement
 */
export function getMarkChecklistTopicTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'mark_checklist_topic',
      description:
        'Record that a call checklist topic has been covered, skipped, not applicable, or that the patient reports no new concerns (patient_stable on symptoms). Call after discussing each topic before moving on.',
      parameters: {
        type: 'object',
        properties: {
          topic: {
            type: 'string',
            enum: ['symptoms', 'weight', 'meds', 'appointments', 'fluids_salt', 'education'],
            description: 'The checklist topic being marked.',
          },
          status: {
            type: 'string',
            enum: ['covered', 'skipped', 'not_applicable', 'patient_stable'],
            description:
              'Resolution status. Use patient_stable on symptoms when the patient clearly reports no symptoms (after the open symptom question)—without walking an item-by-item checklist.',
          },
          note: {
            type: 'string',
            description: 'Optional brief note about why the topic was skipped or marked N/A.',
          },
        },
        required: ['topic', 'status'],
      },
    },
  };
}

/**
 * End Conversation Tool - allows assistant to gracefully close a completed interaction
 */
export function getEndConversationTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'end_conversation',
      description:
        'Close the current conversation after the patient confirms there is nothing else to discuss and a farewell has been spoken.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            enum: ['patient_confirmed_done', 'natural_end', 'patient_requested'],
            description: 'Why the conversation is being ended now.',
          },
          farewell_spoken: {
            type: 'boolean',
            description: 'Whether a warm closing farewell has already been said to the patient.',
          },
          // Block 17: at the 9-1-1 tier Heather never hangs up first. The server
          // rejects end_conversation during an emergency unless this is true
          // (the patient said they are hanging up to call 9-1-1 / someone with
          // them is calling) or the patient asked to go.
          patient_confirmed_calling_911: {
            type: 'boolean',
            description:
              'Set true ONLY during a 9-1-1 emergency, when the patient has clearly said they are hanging up to call nine-one-one (or someone with them is calling now). Otherwise omit.',
          },
        },
        required: ['reason', 'farewell_spoken'],
      },
    },
  };
}

/**
 * Identity Verification Tool - compliance gate.
 *
 * Confirms the caller's name + date of birth against the patient record BEFORE
 * any PHI (name, conditions, meds, history) is loaded into the prompt. The
 * matching logic lives in `verifyIdentity` (identity-verification.ts); the
 * realtime session owns attempt counting, the PHI gate, and the auto-end after
 * repeated failures.
 */
export function getVerifyIdentityTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'verify_patient_identity',
      description:
        "Verify the caller's identity against their record before discussing any health information. Call this once the patient has stated their full name and date of birth.",
      parameters: {
        type: 'object',
        properties: {
          spokenName: {
            type: 'string',
            description: "The full name the caller said (as you heard it).",
          },
          spokenDob: {
            type: 'string',
            description:
              "The date of birth the caller said (as you heard it, e.g. 'May 5th 1960' or '5/5/1960'). Pass an empty string if no date of birth is on file and you were not asked to collect one.",
          },
        },
        required: ['spokenName', 'spokenDob'],
      },
    },
  };
}

/**
 * Third-party / caregiver permission gate (CTP pilot CC-7).
 *
 * When the person on the line is NOT the patient (e.g. "I'm her granddaughter"),
 * the agent must ask their relationship and whether they have the patient's
 * permission to discuss medical information, then record the answer here. The
 * realtime session owns the gate state: granted → treated as verified-by-proxy
 * (PHI may flow, consent audit row written); denied/unclear → PHI stays
 * withheld and the agent offers a callback. Ships dark behind
 * FEATURE_THIRD_PARTY_GATE.
 */
export function getThirdPartyPermissionTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'record_third_party_permission',
      description:
        "Record whether a non-patient caller (family member, caregiver) has the patient's permission to discuss their medical information. Call this after asking the permission question, before discussing any health details. A clear verbal yes counts as permission; anything unclear does not.",
      parameters: {
        type: 'object',
        properties: {
          relationship: {
            type: 'string',
            description:
              "The caller's stated relationship to the patient (e.g. 'daughter', 'granddaughter', 'home aide'), as you heard it.",
          },
          permissionGranted: {
            type: 'boolean',
            description:
              "True only if the caller clearly said yes, they have the patient's permission. False for no, unsure, or evasive answers.",
          },
        },
        required: ['relationship', 'permissionGranted'],
      },
    },
  };
}

/**
 * Process care team summary tool call
 * Returns structured summary text for downstream care documentation.
 */
export async function processCareTeamSummaryToolCall(
  patientId: string,
  functionArgs: string | object
): Promise<string> {
  try {
    const args = typeof functionArgs === 'string' ? JSON.parse(functionArgs) : functionArgs;
    const {
      confirmationStatus,
      visitOrLabType,
      keyNewInfo,
      tasksForTeam,
      reschedulePreferences,
      labPreference,
      summaryNotes,
    } = args;

    if (!patientId) {
      throw new Error('Missing patientId for care team summary');
    }

    logger.info('Processing care team summary tool call', {
      patientId,
      confirmationStatus,
      visitOrLabType,
      hasKeyNewInfo: !!keyNewInfo,
      tasksCount: tasksForTeam?.length || 0,
    });

    const summaryData = {
      confirmationStatus,
      visitOrLabType,
      keyNewInfo: keyNewInfo || null,
      tasksForTeam: tasksForTeam || [],
      reschedulePreferences: reschedulePreferences || null,
      labPreference: labPreference || null,
      summaryNotes: summaryNotes || null,
      generatedAt: new Date().toISOString(),
    };

    // Build a human-readable note so the memory reads well anywhere it
    // surfaces (patient file, dashboard feed, clinician review).
    const readableNote = formatCareTeamSummaryShort(summaryData);

    logger.info('Care team summary created', {
      patientId,
      confirmationStatus,
    });

    return readableNote;
  } catch (error) {
    logger.error('Error processing care team summary tool call', error);
    throw error;
  }
}

/**
 * Get OpenAI function definition for on-demand patient context retrieval.
 * Allows the agent to fetch detailed patient data lazily instead of receiving
 * the full context blob upfront in the system prompt.
 */
export function getPatientContextTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'get_patient_context',
      description:
        'Fallback retrieval for patient profile sections that are NOT already in your inlined patient summary above. The patient name, age, condition, medication list, clinical profile, and discharge instructions are usually already inlined — answer those directly without calling this tool and without saying "let me look that up". Only call this tool when (a) you need a section that is not in the inlined summary, or (b) the inlined summary is missing for the field the patient just asked about. Tool latency ~0.3-0.8s; do not narrate the lookup.',
      parameters: {
        type: 'object',
        properties: {
          field: {
            type: 'string',
            enum: ['medications', 'history', 'memories', 'discharge_instructions', 'clinical_profile', 'social_determinants', 'full_profile'],
            description:
              'Which section of the patient context to retrieve. "medications" returns the full medication list. "history" returns the medical history narrative. "memories" returns all recent patient-reported changes. "discharge_instructions" returns discharge instructions. "clinical_profile" returns HF type, NYHA class, LVEF, comorbidities, adherence data, and symptom burden. "social_determinants" returns housing, transportation, food security, financial strain, social support, and health literacy. "full_profile" returns the complete patient profile.',
          },
        },
        required: ['field'],
      },
    },
  };
}

type PatientContextField = 'medications' | 'history' | 'memories' | 'discharge_instructions' | 'clinical_profile' | 'social_determinants' | 'full_profile';

/**
 * Process a get_patient_context tool call by returning the requested field
 * from the already-loaded patient context cache (no additional DB round-trip).
 */
export function processPatientContextLookup(
  field: PatientContextField,
  cachedContext: {
    medications?: string[];
    history?: string;
    patientMemoryContext?: string;
    rawDocument?: string;
    hfClinicalSummary?: string;
    hfSocialDeterminants?: string;
    hfDischargeInstructions?: string;
    hfFullProfileText?: string;
  }
): string {
  switch (field) {
    case 'medications': {
      const meds = cachedContext.medications || [];
      // NOTE: this cache-only formatter is wrapped by
      // `apps/api/src/lib/patient-context-resolver.ts` for the patient-facing
      // text and voice channels. The resolver does a live DB merge when this
      // list is empty AND a patientId is attached, distinguishing
      // "no patient on session" from "patient has no meds on file" for a much
      // better Heather-facing message. Other call sites (clinician playground,
      // dashboard chat, evals) keep this cache-only behavior; the message
      // below is intentionally short and accurate.
      if (meds.length === 0) return 'No medications on file for this patient yet.';
      return `Current medications (${meds.length}):\n${meds.map((m) => `- ${m}`).join('\n')}`;
    }
    case 'history': {
      return cachedContext.history || 'No medical history on file.';
    }
    case 'memories': {
      return cachedContext.patientMemoryContext || 'No Memory V2 context on file yet.';
    }
    case 'discharge_instructions': {
      return cachedContext.hfDischargeInstructions || cachedContext.rawDocument || 'No discharge instructions on file.';
    }
    case 'clinical_profile': {
      return cachedContext.hfClinicalSummary || 'No clinical profile on file.';
    }
    case 'social_determinants': {
      return cachedContext.hfSocialDeterminants || 'No social determinants data on file.';
    }
    case 'full_profile': {
      return cachedContext.hfFullProfileText || cachedContext.rawDocument || 'No full profile on file.';
    }
    default: {
      return `Unknown field: ${field}`;
    }
  }
}

/**
 * Get OpenAI function definition for rerouting a call to a human clinician
 */
export function getRerouteTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'reroute_call',
      description:
        'Connect the active call to a human on the care team. Offer ONLY in a RED-zone moment or when the patient explicitly asks for a person, and only dial after the patient clearly says yes to being connected. Never use this for 911-level emergencies — coach the patient to hang up and dial 911 themselves.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: 'The clinical or operational reason for the transfer.'
          },
          patientConsented: {
            type: 'boolean',
            description:
              'True only if the patient explicitly said yes to being connected right now. The call is not transferred without this.'
          },
          target: {
            type: 'string',
            enum: ['care_team', 'ed_follow_up_office', 'call_center'],
            description:
              'Where to connect: the on-call care team (default), the ED follow-up office when the concern is about a recent ED visit, or the call center for scheduling/administrative requests.'
          }
        },
        required: ['reason', 'patientConsented']
      }
    }
  };
}

/**
 * Get all AI function tools (escalation, weight, medication, scheduling, care team summary)
 */
export function getAllAITools(): ChatCompletionTool[] {
  return [
    getEscalationTool(),
    getTriageEscalationTool(),
    getWeightLogTool(),
    getMedicationAdherenceTool(),
    getClinicalKnowledgeTool(),
    getSchedulingTool(),
    getScheduledMessageTool(),
    getResolveEscalationTool(),
    getCareTeamSummaryTool(),
    getRerouteTool(),
    getMotivationalStrategyTool(),
    getMotivationalQuestionTool(),
    getPatientContextTool(),
    getPatientMemoryTopicTool(),
    getEndConversationTool(),
  ];
}

/**
 * Get the patient-facing AI tool set.
 * Replaces internal clinical retrieval with patient-safe education retrieval.
 */
/**
 * lookup_medicine (FEATURE_MEDICINE_REFERENCE). Reads the openFDA cache (0074)
 * populated at enrollment to explain what one of the patient's medicines is
 * for, in plain language. Dark by default — only advertised to the model when
 * the flag is on, so with it off there is zero tool/prompt change.
 */
export function getMedicineLookupTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'lookup_medicine',
      description:
        "Look up plain-language information about one of the patient's medicines (what it is for, how it works, common side effects, and safety notes) from the care team's medicine reference. Call it silently when the patient asks what a medicine does or why they take it, or when they do not recognize one you named. Read the result before speaking, keep it brief and lay, and never give dosing or tell the patient to start, stop, or change anything — defer specifics to their care team. If found is false, name the medicine plainly and do not invent an explanation.",
      parameters: {
        type: 'object',
        properties: {
          medicationName: {
            type: 'string',
            description:
              "The medicine to look up, as the patient or chart names it (e.g. 'carvedilol', 'Entresto', 'water pill furosemide').",
          },
        },
        required: ['medicationName'],
      },
    },
  };
}

const MEDICINE_REFERENCE_TRUE = new Set(['1', 'true', 'yes', 'on']);
function isMedicineReferenceEnabled(): boolean {
  return MEDICINE_REFERENCE_TRUE.has((process.env.FEATURE_MEDICINE_REFERENCE ?? '').trim().toLowerCase());
}

export function getPatientFacingAITools(): ChatCompletionTool[] {
  return [
    getEscalationTool(),
    getTriageEscalationTool(),
    getWeightLogTool(),
    getMedicationAdherenceTool(),
    getSymptomReportTool(),
    getMarkChecklistTopicTool(),
    getPatientEducationTool(),
    getSchedulingTool(),
    getScheduledMessageTool(),
    getResolveEscalationTool(),
    getCareTeamSummaryTool(),
    getRerouteTool(),
    getMotivationalStrategyTool(),
    getMotivationalQuestionTool(),
    getPatientContextTool(),
    getPatientMemoryTopicTool(),
    getEndConversationTool(),
    getVerifyIdentityTool(),
    getThirdPartyPermissionTool(),
    getUpdateAppointmentTool(),
    // Block 12: Call 0 setup-call write-back (advertised only on the call_0 variant).
    getContactPreferencesTool(),
    // Move the next scheduled call to a time the patient names (advertised in wrap-up).
    getNextCallTimeTool(),
    // Block 20: follow-up appointment status (advertised on ED-discharge calls only).
    getAppointmentStatusTool(),
    // Coordinator booking (advertised only under FEATURE_COORDINATOR_BOOKING).
    getAppointmentAvailabilityTool(),
    // Dark: only present when FEATURE_MEDICINE_REFERENCE is on.
    ...(isMedicineReferenceEnabled() ? [getMedicineLookupTool()] : []),
    // Dark: verification callbacks (FEATURE_VERIFICATION_CALLBACK). Records the
    // outcome of an arranged visit; the handler ignores calls with no open loop.
    ...(isVerificationCallbackEnabled() ? [getConfirmEscalationOutcomeTool()] : []),
    // Dark: fluid quantification (FEATURE_PROBE_SPECIFICS, CTP #3 Block 2.1).
    // Records ounces with an explicit confidence, replacing the free-text
    // "heavier drinking" note that hid an unquantified answer.
    ...(isProbeSpecificsEnabled() ? [getFluidIntakeTool()] : []),
  ];
}
