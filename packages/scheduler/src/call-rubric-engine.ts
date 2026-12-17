/**
 * Per-patient outreach rubric engine (CC-15, layer 2 of 2) — GPT-5.6 Sol.
 *
 * After call outcomes accumulate, this engine asks the reasoning model to
 * synthesize a per-patient outreach rubric that maximizes engagement AFTER
 * pickup, not just answer rate:
 *
 *   - recommendedWindows: 1-3 patient-local weekday/hour windows to call in
 *   - channelPreference:  'voice' | 'sms_first' (surfaced; SMS behavior stays
 *                         behind FEATURE_MISSED_CALL_SMS + copy sign-off)
 *   - approachNotes:      non-clinical conversational hints for the voice agent
 *   - confidence / rationale / keySignals for clinician audit
 *
 * Division of labor: the deterministic stats layer (`call-time-stats.ts`)
 * computes every number; the model only interprets the snapshot it is given
 * and may not invent data. The exact snapshot is persisted on the rubric row
 * (`statsSnapshot`) so every rubric is auditable.
 *
 * Gating:
 *   FEATURE_CALL_RUBRICS        generation + storage + prompt injection (this file)
 *   FEATURE_BEST_TIME_SCHEDULING scheduling reads the rubric (best-time-scheduling.ts)
 * Both default OFF; OPENAI_API_KEY required (same lane as the cadence
 * recommendation engine). Everything here is best-effort — a rubric failure
 * must never affect call flow.
 */

import { createLogger } from '../../common/src/logger';
import { OpenAIClient } from '../../models/src/openai-client';
import { callRubricRepository } from '../../storage/src/repositories/call-rubric-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import type { NewPatientCallRubric, PatientCallRubric } from '../../storage/src/schema';
import {
  bucketCallAttempts,
  collectCallAttemptSamples,
  DEFAULT_PATIENT_TIMEZONE,
  WEEKDAY_KEYS,
  type CallAttemptSample,
  type CallTimeStats,
  type WeekdayKey,
} from './call-time-stats';
import { CALLING_HOURS, type RubricWindow } from './best-time-scheduling';
import { resolveLlmModel } from '../../models/src/model-roles';

const logger = createLogger('call-rubric-engine');

export const CALL_RUBRIC_CONFIG_VERSION = 'call-rubric-v1';
export const CALL_RUBRIC_MODEL = resolveLlmModel('call_rubric').model;

/** Cold start: below this many analyzed call attempts, no rubric — protocol defaults apply. */
export const MIN_CALLS_FOR_RUBRIC = 3;
/** Re-synthesize only after this many NEW attempts since the last rubric. */
export const RUBRIC_REFRESH_MIN_NEW_CALLS = 2;

export function isCallRubricsEnabled(): boolean {
  const value = (process.env.FEATURE_CALL_RUBRICS ?? '').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(value);
}

export const CHANNEL_PREFERENCES = ['voice', 'sms_first'] as const;
export type ChannelPreference = (typeof CHANNEL_PREFERENCES)[number];

export interface CallRubricVerdict {
  recommendedWindows: RubricWindow[];
  channelPreference: ChannelPreference | null;
  approachNotes: string | null;
  confidence: number;
  rationale: string;
  keySignals: string[];
}

/**
 * Parse + validate Fable's JSON verdict. Anything malformed returns null —
 * the previous rubric (or protocol default) stands; we never guess.
 * Exported for unit tests.
 */
export function parseCallRubricVerdict(raw: unknown): CallRubricVerdict | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;

  const rationale = typeof record.rationale === 'string' ? record.rationale.trim() : '';
  if (!rationale) return null;

  const windows: RubricWindow[] = [];
  if (Array.isArray(record.recommendedWindows)) {
    for (const entry of record.recommendedWindows.slice(0, 3)) {
      if (!entry || typeof entry !== 'object') return null;
      const w = entry as Record<string, unknown>;
      const weekdays = Array.isArray(w.weekdays)
        ? Array.from(
            new Set(
              w.weekdays.filter((d): d is WeekdayKey => WEEKDAY_KEYS.includes(d as WeekdayKey))
            )
          )
        : [];
      const startHour = Number(w.startHour);
      const endHour = Number(w.endHour);
      if (
        weekdays.length === 0 ||
        !Number.isInteger(startHour) ||
        !Number.isInteger(endHour) ||
        startHour < CALLING_HOURS.startHour ||
        endHour > CALLING_HOURS.endHour ||
        endHour - startHour < 2 // a window narrower than 2h over-fits sparse data
      ) {
        return null;
      }
      windows.push({ weekdays, startHour, endHour });
    }
  }

  const channelRaw = record.channelPreference;
  const channelPreference = CHANNEL_PREFERENCES.includes(channelRaw as ChannelPreference)
    ? (channelRaw as ChannelPreference)
    : null;

  let approachNotes: string | null = null;
  if (typeof record.approachNotes === 'string' && record.approachNotes.trim()) {
    approachNotes = record.approachNotes.trim().slice(0, 500);
  }

  const confidenceRaw = Number(record.confidence);
  const confidence = Number.isFinite(confidenceRaw)
    ? Math.min(1, Math.max(0, confidenceRaw))
    : 0.3;

  const keySignals = Array.isArray(record.keySignals)
    ? record.keySignals
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .slice(0, 8)
    : [];

  return { recommendedWindows: windows, channelPreference, approachNotes, confidence, rationale, keySignals };
}

/**
 * The Fable prompt. Fixed system prompt (cache-friendly); volatile per-patient
 * data goes only in the user turn. Kept deliberately strict: Fable interprets
 * the deterministic stats, it does not replace them.
 */
export const CALL_RUBRIC_SYSTEM_PROMPT = `You are the outreach-timing analyst for MedComm, a post-discharge heart-failure follow-up program that calls patients on a clinical protocol. When a patient does not pick up, an automated ladder re-dials. Your job: from one patient's call history, write the per-patient outreach rubric that maximizes the chance the patient (a) answers and (b) is engaged once they answer. Engagement after pickup matters more than raw answer rate — a rushed, distracted patient who answers but disengages is a worse outcome than reaching them two hours later at a good moment.

You receive:
- "stats": deterministic weekday x daypart buckets computed from the call log (attempts, reached, answerRate, avgEngagement 0-100). These numbers are ground truth. Never recompute, extrapolate, or invent numbers that are not present.
- "recentCalls": the last few attempts with outcome, engagement score, and a short engagement note written by the call scorer.
- "patient": minimal profile (language, care stage). No clinical reasoning is expected of you and no clinical content may appear in your output.
- "priorRubric": your previous rubric for this patient, if any. Prefer continuity: only move windows when the data clearly disagrees with the prior rubric.

Return ONLY a JSON object, no prose, exactly this shape:
{
  "recommendedWindows": [{"weekdays": ["mon","tue"], "startHour": 10, "endHour": 12}],
  "channelPreference": "voice" | "sms_first" | null,
  "approachNotes": "..." | null,
  "confidence": 0.0,
  "rationale": "...",
  "keySignals": ["..."]
}

Rules for recommendedWindows:
- 0 to 3 windows. Patient-local hours, integers, within 8 (8am) to 21 (9pm). Each window at least 2 hours wide — sparse data does not justify narrow windows.
- weekdays values: "sun","mon","tue","wed","thu","fri","sat".
- Favor buckets with BOTH high answerRate and high avgEngagement, weighted by attempts. A bucket with 1 attempt is an anecdote, not a pattern.
- With sparse or contradictory data, return ONE wide window (or none) and low confidence rather than a precise guess. An empty recommendedWindows array is a valid, honest answer.

Rules for channelPreference:
- "sms_first" ONLY when the pattern is unambiguous: the patient rarely answers calls across multiple dayparts yet the notes show they respond to texts. Default "voice". Use null when there is no evidence either way.

Rules for approachNotes:
- One to three short sentences of conversational guidance for the voice agent, learned from the engagement notes: pacing, hearing difficulties, preferred name, topics that opened the patient up, moments to avoid ("often at dialysis Tuesday mornings" is fine if the notes say so).
- Strictly non-clinical: no diagnoses, medications, vitals, symptoms, or advice. Never invent a fact that is not in the input; if the notes are thin, return null.

Rules for confidence (0-1): calibrate to evidence volume and consistency. Under 6 attempts caps confidence at 0.4; a consistent pattern across 10+ attempts may reach 0.8. Confidence below 0.4 means the scheduler will ignore the windows — that is the correct outcome for weak evidence.

rationale: 1-3 plain sentences a clinician can skim, citing the specific buckets or notes that drove the recommendation. keySignals: up to 8 short strings naming the evidence used.`;

function renderRubricInput(params: {
  stats: CallTimeStats;
  samples: CallAttemptSample[];
  patient: { language: string | null; careStage: string | null; status: string | null };
  priorRubric: PatientCallRubric | undefined;
}): string {
  const { stats, samples, patient, priorRubric } = params;
  const recentCalls = samples.slice(0, 8).map((s) => ({
    atLocal: s.at.toLocaleString('en-US', { timeZone: stats.timezone, hour12: false }),
    weekdayLocal: s.at.toLocaleDateString('en-US', { timeZone: stats.timezone, weekday: 'short' }),
    outcome: s.outcome,
    engagementScore: s.engagementScore,
    engagementNote: s.engagementNote,
  }));
  return JSON.stringify(
    {
      stats,
      recentCalls,
      patient,
      priorRubric: priorRubric
        ? {
            recommendedWindows: priorRubric.recommendedWindows,
            channelPreference: priorRubric.channelPreference,
            approachNotes: priorRubric.approachNotes,
            confidence: priorRubric.confidence,
            callsAnalyzed: priorRubric.callsAnalyzed,
          }
        : null,
    },
    null,
    2
  );
}

function extractJsonObject(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  const jsonText = start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed;
  return JSON.parse(jsonText);
}

/**
 * Synthesize + persist the rubric for one patient. Returns the stored row, or
 * null when skipped (insufficient data, refusal, malformed verdict, opt-out).
 */
export async function generateCallRubricForPatient(
  patientId: string
): Promise<PatientCallRubric | null> {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY is required for call rubric generation');
  }

  const patient = await patientRepository.findById(patientId);
  if (!patient || patient.optOutAt) return null;

  const samples = await collectCallAttemptSamples(patientId);
  if (samples.length < MIN_CALLS_FOR_RUBRIC) {
    logger.info('Skipping rubric: insufficient call history', {
      patientId,
      samples: samples.length,
      required: MIN_CALLS_FOR_RUBRIC,
    });
    return null;
  }

  const timezone = DEFAULT_PATIENT_TIMEZONE; // patients table has no TZ column yet
  const stats = bucketCallAttempts(samples, timezone);
  const priorRubric = await callRubricRepository.findByPatientId(patientId);

  const client = new OpenAIClient(process.env.OPENAI_API_KEY, CALL_RUBRIC_MODEL);
  const response = await client.chat({
    feature: 'call_rubric',
    usageContext: { patientId },
    messages: [
      { role: 'system', content: CALL_RUBRIC_SYSTEM_PROMPT },
      {
        role: 'user',
        content: renderRubricInput({
          stats,
          samples,
          patient: {
            language: patient.language ?? null,
            careStage: patient.careStage ?? null,
            status: patient.status ?? null,
          },
          priorRubric,
        }),
      },
    ],
    temperature: 0,
    maxTokens: 4000,
    // CALL_RUBRIC_REASONING_EFFORT still wins; default 'medium' (model-roles.ts).
    reasoningEffort: resolveLlmModel('call_rubric').reasoningEffort,
    response_format: { type: 'json_object' },
  });

  const text = response.message.content;
  if (!text) {
    logger.warn('Rubric model returned no text content', { patientId });
    return null;
  }

  let verdict: CallRubricVerdict | null = null;
  try {
    verdict = parseCallRubricVerdict(extractJsonObject(text));
  } catch {
    verdict = null;
  }
  if (!verdict) {
    logger.warn('Rubric verdict rejected (malformed); existing rubric stands', { patientId });
    return null;
  }

  const data: NewPatientCallRubric = {
    patientId,
    recommendedWindows: verdict.recommendedWindows,
    timezone,
    channelPreference: verdict.channelPreference,
    approachNotes: verdict.approachNotes,
    confidence: verdict.confidence.toFixed(2),
    rationale: verdict.rationale,
    keySignals: verdict.keySignals,
    statsSnapshot: stats,
    callsAnalyzed: samples.length,
    lastCallAt: stats.lastAttemptAt ? new Date(stats.lastAttemptAt) : null,
    model: response.model ?? client.model,
    configVersion: CALL_RUBRIC_CONFIG_VERSION,
  };

  const stored = await callRubricRepository.upsertForPatient(data);
  logger.info('Call rubric synthesized', {
    callflowEvent: 'rubric.synthesized',
    patientId,
    windows: verdict.recommendedWindows.length,
    channelPreference: verdict.channelPreference,
    confidence: verdict.confidence,
    callsAnalyzed: samples.length,
  });
  return stored;
}

/**
 * Post-call trigger: refresh the rubric when it is missing or stale. Fully
 * gated and best-effort — NEVER throws, never blocks the caller (the Twilio
 * status webhook fires this without awaiting).
 */
export async function maybeRefreshCallRubric(patientId: string): Promise<void> {
  try {
    if (!isCallRubricsEnabled() || !process.env.OPENAI_API_KEY) return;

    const existing = await callRubricRepository.findByPatientId(patientId);
    if (existing) {
      const samples = await collectCallAttemptSamples(patientId);
      if (samples.length < existing.callsAnalyzed + RUBRIC_REFRESH_MIN_NEW_CALLS) return;
    }
    await generateCallRubricForPatient(patientId);
  } catch (error) {
    logger.error('Call rubric refresh failed (non-blocking)', error as Error, { patientId });
  }
}
