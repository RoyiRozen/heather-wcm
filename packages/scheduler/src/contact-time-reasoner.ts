/**
 * Contact-time reasoner
 * =====================
 * Decides WHAT TIME to place an outreach call, by reasoning over the WPH Cares
 * contact-timing benchmark (see contact-timing-benchmark.ts) together with the
 * three factors that can override it, in precedence order:
 *
 *   1. Physician request  — a clinician set/asked for an explicit time.
 *   2. Patient request     — the patient asked to be called around a given time.
 *   3. Medication time     — a med-reminder call should land near the dose time.
 *   4. Benchmark (default) — otherwise, the best time for that day of week.
 *
 * Per product direction the decision is made by the LLM: it is given the
 * benchmark for the day plus whatever factors are present and reasons to a final
 * local time + rationale. A deterministic precedence fallback (`benchmarkDecision`)
 * runs when the feature flag is off, no API key is set, or the model errors /
 * returns something implausible — so scheduling never depends on the model being
 * up, and the module is unit-testable without a network call.
 *
 * Flag: FEATURE_CONTACT_TIME_REASONING (default OFF). When off, the deterministic
 * precedence fallback is used, which is still benchmark-aware.
 */

import { createLogger } from '../../common/src/logger';
import { OpenAIClient } from '../../models/src/openai-client';
import {
  benchmarkCallTimeFor,
  bestTimeForDay,
  describeBenchmarkForDay,
  successRate,
  GRID_START_HOUR,
  GRID_HOURS,
  type DayOfWeek,
} from './contact-timing-benchmark';
import { resolveLlmModel } from '../../models/src/model-roles';

const logger = createLogger('contact-time-reasoner');

const CONTACT_TIME_MODEL = resolveLlmModel('contact_time').model;

/** Earliest / latest local hour we will ever place an automated call. */
const MIN_CALL_HOUR = 8;
const MAX_CALL_HOUR = 20;

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);
export function isContactTimeReasoningEnabled(): boolean {
  return TRUTHY.has((process.env.FEATURE_CONTACT_TIME_REASONING ?? '').trim().toLowerCase());
}

export type CallPurposeKind = 'medication_reminder' | 'check_in' | 'other';

export interface CallTimeFactors {
  /** Physician explicitly set this exact local time ("HH:MM"). Highest precedence. */
  physicianRequested?: { time: string; note?: string } | null;
  /** Patient asked to be called around this local time ("HH:MM") or window. */
  patientPreferred?: { time?: string; window?: [string, string]; note?: string } | null;
  /** Local medication dose times ("HH:MM"), relevant when purpose is a med reminder. */
  medicationTimes?: string[] | null;
}

export interface CallTimeContext {
  /** The calendar day the call should land on (local). The chosen time is on this day. */
  targetDate: Date;
  purpose: CallPurposeKind;
  factors: CallTimeFactors;
  /**
   * Optional compact summary of THIS patient's observed pickup pattern (from the
   * contact-outcome log, e.g. "picked up: Mon 15:00 2/2; no answer: Tue 18:00 0/3").
   * Lets the model prefer times the patient actually answers over the population
   * benchmark. Only used by the LLM path.
   */
  pickupHistory?: string | null;
}

export type FactorApplied = 'physician' | 'patient' | 'medication' | 'benchmark';

export interface CallTimeDecision {
  /** Final local time to place the call, on ctx.targetDate. */
  recommendedAt: Date;
  factorApplied: FactorApplied;
  rationale: string;
  source: 'llm' | 'deterministic';
}

/* ── time helpers ──────────────────────────────────────────────────────────── */

/** Parse "HH:MM" (24h) → {hour, minute}, or null if malformed. */
export function parseHHMM(s: string | null | undefined): { hour: number; minute: number } | null {
  if (!s) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

/** Clamp an hour into the callable window [MIN_CALL_HOUR, MAX_CALL_HOUR]. */
function clampHour(hour: number): number {
  return Math.min(MAX_CALL_HOUR, Math.max(MIN_CALL_HOUR, hour));
}

/** Combine a target day with a local hour:minute into a Date (clamped to call hours). */
function atTime(targetDate: Date, hour: number, minute: number): Date {
  const out = new Date(targetDate);
  out.setHours(clampHour(hour), minute, 0, 0);
  return out;
}

/* ── deterministic precedence fallback (benchmark-aware) ───────────────────── */

/**
 * Resolve the time without the model, honoring the same precedence. Always safe.
 */
export function benchmarkDecision(ctx: CallTimeContext): CallTimeDecision {
  const { targetDate, purpose, factors } = ctx;

  const physician = parseHHMM(factors.physicianRequested?.time);
  if (physician) {
    return {
      recommendedAt: atTime(targetDate, physician.hour, physician.minute),
      factorApplied: 'physician',
      rationale: `Physician-requested time${factors.physicianRequested?.note ? `: ${factors.physicianRequested.note}` : ''}.`,
      source: 'deterministic',
    };
  }

  const patient =
    parseHHMM(factors.patientPreferred?.time) ??
    midpointOfWindow(factors.patientPreferred?.window);
  if (patient) {
    return {
      recommendedAt: atTime(targetDate, patient.hour, patient.minute),
      factorApplied: 'patient',
      rationale: `Patient's requested call time${factors.patientPreferred?.note ? `: ${factors.patientPreferred.note}` : ''}.`,
      source: 'deterministic',
    };
  }

  if (purpose === 'medication_reminder' && factors.medicationTimes?.length) {
    const dose = pickMedicationTime(factors.medicationTimes);
    if (dose) {
      return {
        recommendedAt: atTime(targetDate, dose.hour, dose.minute),
        factorApplied: 'medication',
        rationale: `Reminder aligned to the ${String(dose.hour).padStart(2, '0')}:${String(dose.minute).padStart(2, '0')} medication dose.`,
        source: 'deterministic',
      };
    }
  }

  const day = targetDate.getDay() as DayOfWeek;
  return {
    recommendedAt: benchmarkCallTimeFor(targetDate),
    factorApplied: 'benchmark',
    rationale: describeBenchmarkForDay(day),
    source: 'deterministic',
  };
}

function midpointOfWindow(window?: [string, string]): { hour: number; minute: number } | null {
  if (!window) return null;
  const a = parseHHMM(window[0]);
  const b = parseHHMM(window[1]);
  if (!a || !b) return null;
  const mins = Math.round((a.hour * 60 + a.minute + b.hour * 60 + b.minute) / 2);
  return { hour: Math.floor(mins / 60), minute: mins % 60 };
}

/** Choose the medication dose time to anchor a reminder to (earliest within call hours). */
function pickMedicationTime(times: string[]): { hour: number; minute: number } | null {
  const parsed = times.map(parseHHMM).filter((t): t is { hour: number; minute: number } => !!t);
  const inHours = parsed.filter((t) => t.hour >= MIN_CALL_HOUR && t.hour <= MAX_CALL_HOUR);
  const pool = inHours.length ? inHours : parsed;
  if (!pool.length) return null;
  return pool.sort((a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute))[0];
}

/* ── LLM reasoner ──────────────────────────────────────────────────────────── */

/** Compact per-hour benchmark grid string for the target weekday, for the prompt. */
function hourlyGridForDay(day: DayOfWeek): string {
  const parts: string[] = [];
  for (let i = 0; i < GRID_HOURS; i++) {
    const hour = GRID_START_HOUR + i;
    const r = successRate(day, hour);
    if (r != null) parts.push(`${String(hour).padStart(2, '0')}:00 ${Math.round(r * 100)}%`);
  }
  return parts.join(', ');
}

function buildPrompt(ctx: CallTimeContext): string {
  const day = ctx.targetDate.getDay() as DayOfWeek;
  const best = bestTimeForDay(day);
  const dayName = ctx.targetDate.toLocaleDateString('en-US', { weekday: 'long' });
  return [
    'You schedule a single outbound phone call for a heart-failure patient and must choose the best LOCAL time of day.',
    '',
    `Target day: ${dayName} (the call must be placed on this day).`,
    `Call purpose: ${ctx.purpose}.`,
    '',
    'BENCHMARK (WPH Cares research — pickup success by time of day):',
    `- Best window ${String(best.window[0]).padStart(2, '0')}:00-${String(best.window[1]).padStart(2, '0')}:00, estimated best single time ${String(best.estHour).padStart(2, '0')}:${String(best.estMinute).padStart(2, '0')} (${Math.round(best.windowRate * 100)}% pickup).`,
    `- Hourly pickup rates: ${hourlyGridForDay(day)}.`,
    '',
    'FACTORS (apply in this precedence — a present higher factor overrides lower ones):',
    `1. Physician request: ${ctx.factors.physicianRequested?.time ? `${ctx.factors.physicianRequested.time}${ctx.factors.physicianRequested.note ? ` (${ctx.factors.physicianRequested.note})` : ''}` : 'none'}`,
    `2. Patient request: ${ctx.factors.patientPreferred?.time ?? (ctx.factors.patientPreferred?.window ? ctx.factors.patientPreferred.window.join('-') : 'none')}`,
    `3. Medication times: ${ctx.factors.medicationTimes?.length ? ctx.factors.medicationTimes.join(', ') : 'none'} (only relevant if purpose is medication_reminder — the call should land near the dose).`,
    '',
    `THIS PATIENT'S OBSERVED PICKUP PATTERN: ${ctx.pickupHistory ?? 'no history yet'}. When no higher-precedence factor applies, prefer a time this patient actually answers over the population benchmark.`,
    '',
    `Rules: choose a time between ${String(MIN_CALL_HOUR).padStart(2, '0')}:00 and ${String(MAX_CALL_HOUR).padStart(2, '0')}:00. If no factor applies, use the patient's pickup pattern if informative, else the benchmark best time. Be decisive.`,
    '',
    'Respond ONLY with JSON: {"time":"HH:MM","factorApplied":"physician|patient|medication|benchmark","rationale":"one sentence"}.',
  ].join('\n');
}

function extractJson(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

const VALID_FACTORS: FactorApplied[] = ['physician', 'patient', 'medication', 'benchmark'];

/**
 * Decide the call time. Uses the LLM when enabled + configured; otherwise (and on
 * any failure) falls back to the deterministic, benchmark-aware precedence.
 */
export async function resolveCallTime(ctx: CallTimeContext): Promise<CallTimeDecision> {
  if (!isContactTimeReasoningEnabled() || !process.env.OPENAI_API_KEY) {
    return benchmarkDecision(ctx);
  }

  try {
    const client = new OpenAIClient(process.env.OPENAI_API_KEY, CONTACT_TIME_MODEL);
    const response = await client.chat({
      feature: 'contact_time',
      reasoningEffort: resolveLlmModel('contact_time').reasoningEffort,
      messages: [{ role: 'user', content: buildPrompt(ctx) }],
      temperature: 0,
      maxTokens: 400,
      response_format: { type: 'json_object' },
    });
    const parsed = extractJson(response.message?.content ?? '') as {
      time?: string;
      factorApplied?: string;
      rationale?: string;
    } | null;

    const hhmm = parseHHMM(parsed?.time);
    if (!parsed || !hhmm) {
      logger.warn('Contact-time model returned unusable output; using benchmark fallback', {
        purpose: ctx.purpose,
      });
      return benchmarkDecision(ctx);
    }

    const factorApplied = (VALID_FACTORS as string[]).includes(parsed.factorApplied ?? '')
      ? (parsed.factorApplied as FactorApplied)
      : 'benchmark';

    return {
      recommendedAt: atTime(ctx.targetDate, hhmm.hour, hhmm.minute),
      factorApplied,
      rationale: (parsed.rationale || describeBenchmarkForDay(ctx.targetDate.getDay() as DayOfWeek)).slice(0, 300),
      source: 'llm',
    };
  } catch (error) {
    logger.warn('Contact-time reasoning failed; using benchmark fallback', {
      error: (error as Error)?.message,
      purpose: ctx.purpose,
    });
    return benchmarkDecision(ctx);
  }
}
