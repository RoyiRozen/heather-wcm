/**
 * Post-call cadence recommendation engine (2026-07-07 Royi <> Rishabh sync).
 *
 * After each call, the post-call reasoning pass proposes how urgently the NEXT
 * contact should happen: same day, next day, 2 days, 3 days — or keep the
 * protocol cadence. Strong-conviction recommendations are applied to the
 * calendar automatically (autopilot confidence gate, cadence-orchestrator.ts);
 * everything else stays a proposal for care-team review:
 *
 * - The protocol's fixed day-offsets stay the source of truth. Below the
 *   conviction floor (CADENCE_AUTOPILOT_MIN_CONFIDENCE, default 0.8) nothing
 *   is rescheduled until a clinician explicitly applies it.
 * - Clinicians (Dr. Jawad / Dr. Daniels) hold full override authority: every
 *   auto-applied change is surfaced on the dashboard for monitoring with
 *   change-time and restore-original-timeline controls.
 * - Every apply/adjust/dismiss/revert decision is captured on the row — a
 *   growing labeled dataset for the reasoning model.
 *
 * Input is the completed patient-status summary (already generated per call by
 * `processDuePatientStatusSummaries`) — no second transcript pass.
 *
 * Gated by FEATURE_CADENCE_RECOMMENDATIONS (default OFF; IRB determinism holds
 * under FEATURE_PILOT_MODE because acceptance is always a documented human
 * action, mirroring a manual calendar reschedule).
 */
import { createLogger } from '../../common/src/logger';
import { OpenAIClient } from '../../models/src/openai-client';
import { getTouchpointDefinition } from '../../storage/src/lib/protocol-graph';
import { cadenceRecommendationRepository } from '../../storage/src/repositories/cadence-recommendation-repository';
import { escalationRepository } from '../../storage/src/repositories/escalation-repository';
import { patientProtocolRepository } from '../../storage/src/repositories/patient-protocol-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { protocolTemplateRepository } from '../../storage/src/repositories/protocol-template-repository';
import { weightLogRepository } from '../../storage/src/repositories/weight-log-repository';
import { classifyWeightTrendFromReadings } from '../../triage/src/weight-gain-policy';
import type {
  CadenceRecommendation,
  NewCadenceRecommendation,
  PatientStatusSummaryRun,
} from '../../storage/src/schema';
import {
  applyCadenceRecommendation,
  isCadenceAutopilotEnabled,
} from './cadence-orchestrator';
import { resolveLlmModel } from '../../models/src/model-roles';

const logger = createLogger('cadence-recommendation');

export const CADENCE_RECOMMENDATION_CONFIG_VERSION = 'cadence-recommendation-v3';
export const CADENCE_RECOMMENDATION_MODEL = resolveLlmModel('cadence_recommendation').model;

export const CADENCE_RECOMMENDATION_VALUES = [
  'same_day',
  'next_day',
  'in_2_days',
  'in_3_days',
  'push_1_day',
  'push_2_days',
  'push_3_days',
  'schedule_call',
  'keep_protocol',
  // Doc 11 §3c (PR-5) — insert-touchpoint and tier-proposal moves:
  'add_recheck_tomorrow',
  'add_med_change_safety',
  'propose_tier_up',
  'propose_tier_down',
] as const;
export type CadenceRecommendationValue = (typeof CADENCE_RECOMMENDATION_VALUES)[number];

/** Tier proposals: applied autonomously at high conviction (cadence-tier-autopilot), else human-approved. */
export const TIER_PROPOSAL_VALUES: readonly CadenceRecommendationValue[] = [
  'propose_tier_up',
  'propose_tier_down',
];

/**
 * Static, versioned guideline-rationale block (doc 11 §3c input #2). The
 * orchestrator argues against this evidence base and must cite the principle
 * motivating any deviation. Content derives from doc 11 §1; update the
 * version suffix when editing.
 */
export const CADENCE_GUIDELINE_RATIONALE_VERSION = 'hf-cadence-evidence-v1';
export const CADENCE_GUIDELINE_RATIONALE = `EVIDENCE PRINCIPLES (${CADENCE_GUIDELINE_RATIONALE_VERSION}) — cite the key in [principle:<key>] for any non-keep recommendation:
- [hazard_curve] Readmission hazard peaks days 3–7 (~4.6%/day); 61% of 30-day readmissions occur by day 15 and 39% in days 16–30. Contact density should mirror this curve — dense early, no hard taper through day 15, non-zero to day 30. (Dharmarajan JAMA 2013)
- [early_followup] A substantive clinician touch inside day 7 cuts readmissions (~15% relative); the benefit is a threshold, and generalist-level contact suffices. Protect the 7-day visit. (Hernandez JAMA 2010; Balasubramanian 2025)
- [weight_trend] Weight gain begins ~30 days before admission and steepens in the final week; risk is dose-responsive (>2–5 lb OR 2.8 → >10 lb OR 7.7). Judge TRENDS vs rolling baseline, never a single value — and half of admissions have no weight signal at all, so symptoms are an independent channel. (Chaudhry Circulation 2007)
- [zone_thresholds] Yellow zone = +2–3 lb in 1 day or +4–5 lb over up to a week, worsening swelling/dyspnea/orthopnea → same-day care-team input and tightened cadence until stable. (Daniels HF zones, signed; operational paging threshold is currently +3 lb over a week — MED-32, unreconciled)
- [per_class_adherence] Per-drug-class nonadherence (<80%) roughly doubles death/CV-hospitalization risk (HR 2.07). Any class slipping is a cadence-relevant signal, not just a note. (Fitzgerald 2011)
- [strong_hf] After any GDMT change, a safety check ~7 days later; titration support at weeks 1/2/3/6. High-intensity early follow-up with safety gates reduced 180-day death/HF-readmission (RR 0.66). (STRONG-HF Lancet 2022)
- [assess_and_act] Structured telephone support works when each contact clinically assesses and routes an output; monitoring decoupled from action is dead weight. Never trade an actionable signal for a courtesy check-in. (Inglis Cochrane 2015; BEAT-HF)
- [system_initiated] The system initiates every contact — patient-initiated reporting decays. Do not rely on the patient calling back. (Tele-HF)`;

export function isCadenceRecommendationsEnabled(): boolean {
  const value = (process.env.FEATURE_CADENCE_RECOMMENDATIONS ?? '').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(value);
}

export type CadenceVerdict = {
  recommendation: CadenceRecommendationValue;
  confidence: number;
  rationale: string;
  keySignals: string[];
  /** Evidence-principle key cited in the rationale ([principle:<key>]). */
  citedPrinciple: string | null;
};

const PRINCIPLE_TAG_REGEX = /\[principle:([a-z0-9_]+)\]/i;

/**
 * Parse + validate the model's JSON verdict. Returns null on anything
 * malformed — the protocol cadence is the fallback, so we never guess.
 * Any deviation from protocol (a non-keep recommendation) must cite the
 * evidence principle motivating it ([principle:<key>] in the rationale);
 * an uncited deviation is rejected the same as malformed JSON.
 * Exported for unit tests.
 */
export function parseCadenceVerdict(raw: unknown): CadenceVerdict | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;

  const recommendation = String(record.recommendation ?? '');
  if (!CADENCE_RECOMMENDATION_VALUES.includes(recommendation as CadenceRecommendationValue)) {
    return null;
  }

  const rationale = typeof record.rationale === 'string' ? record.rationale.trim() : '';
  if (!rationale) return null;

  const citedPrinciple = rationale.match(PRINCIPLE_TAG_REGEX)?.[1]?.toLowerCase() ?? null;
  if (recommendation !== 'keep_protocol' && !citedPrinciple) {
    return null;
  }

  const confidenceRaw = Number(record.confidence);
  const confidence = Number.isFinite(confidenceRaw)
    ? Math.min(1, Math.max(0, confidenceRaw))
    : 0.5;

  const keySignals = Array.isArray(record.keySignals)
    ? record.keySignals.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];

  return {
    recommendation: recommendation as CadenceRecommendationValue,
    confidence,
    rationale,
    keySignals,
    citedPrinciple,
  };
}

/**
 * Map a recommendation to a concrete proposed time. Preserves the protocol's
 * chosen hour-of-day when the next touchpoint is known (so an accepted
 * "next_day" call still lands at the patient's usual call time); same-day
 * proposes ~3h out; keep_protocol maps to null (nothing to change).
 * Exported for unit tests.
 */
export function computeProposedScheduledAt(
  recommendation: CadenceRecommendationValue,
  from: Date = new Date(),
  nextTouchpointAt?: Date | null
): Date | null {
  if (recommendation === 'keep_protocol') return null;
  // Tier proposals carry no single target time — the tier template defines the calendar.
  if (recommendation === 'propose_tier_up' || recommendation === 'propose_tier_down') {
    return null;
  }
  if (recommendation === 'same_day') {
    return new Date(from.getTime() + 3 * 60 * 60 * 1000);
  }

  if (recommendation === 'schedule_call' || recommendation === 'add_recheck_tomorrow') {
    return new Date(from.getTime() + 24 * 60 * 60 * 1000);
  }

  if (recommendation === 'add_med_change_safety') {
    return new Date(from.getTime() + 7 * 24 * 60 * 60 * 1000);
  }

  const pushOffset =
    recommendation === 'push_1_day'
      ? 1
      : recommendation === 'push_2_days'
        ? 2
        : recommendation === 'push_3_days'
          ? 3
          : null;
  if (pushOffset !== null) {
    const proposed = new Date((nextTouchpointAt ?? from).getTime());
    proposed.setUTCDate(proposed.getUTCDate() + pushOffset);
    return proposed;
  }

  const dayOffset =
    recommendation === 'next_day' ? 1 : recommendation === 'in_2_days' ? 2 : 3;
  const proposed = new Date(from.getTime());
  proposed.setUTCDate(proposed.getUTCDate() + dayOffset);

  if (nextTouchpointAt) {
    proposed.setUTCHours(
      nextTouchpointAt.getUTCHours(),
      nextTouchpointAt.getUTCMinutes(),
      0,
      0
    );
  } else {
    proposed.setUTCHours(15, 0, 0, 0); // 15:00 UTC ≈ late morning ET
  }

  // Never propose a time in the past relative to `from`.
  if (proposed.getTime() <= from.getTime()) {
    proposed.setUTCDate(proposed.getUTCDate() + 1);
  }
  return proposed;
}

function extractJsonObject(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  const jsonText = start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed;
  return JSON.parse(jsonText);
}

export function renderCadencePrompt(input: Record<string, unknown>): string {
  return `You are the post-call cadence reasoner for MedComm's heart-failure follow-up program. A structured summary of a completed patient call is below. Recommend how urgently the care program should CONTACT THE PATIENT NEXT.

${CADENCE_GUIDELINE_RATIONALE}

Rules:
- You are secondary and experimental. The clinical protocol's scheduled cadence is the default; clinicians have full override authority and audit every recommendation.
- The input's protocolPosition block is the baseline you are measuring the patient against: day-in-protocol, tier, and the touchpoints already planned for the next 7 days. Deviate only when the patient's signals diverge from what that baseline already covers.
- Choose exactly one: "same_day" | "next_day" | "in_2_days" | "in_3_days" | "push_1_day" | "push_2_days" | "push_3_days" | "schedule_call" | "keep_protocol" | "add_recheck_tomorrow" | "add_med_change_safety" | "propose_tier_up" | "propose_tier_down".
- The input explicitly reports nextScheduledCall. same_day, next_day, in_2_days, and in_3_days pull an EXISTING next call earlier and require nextScheduledCall to be non-null.
- schedule_call is valid only when nextScheduledCall is null: create exactly one follow-up. Never choose schedule_call when a call already exists.
- push_1_day, push_2_days, and push_3_days push an EXISTING next call later. Choose them only when the patient is clearly stable, adherent, and engaged, and only when nextScheduledCall is non-null.
- add_recheck_tomorrow inserts ONE focused next-day recheck (yellow-zone-style signal that needs eyes tomorrow, but a full pull-earlier is excessive or no call exists to pull). Do not choose it when protocolPosition already shows a call tomorrow.
- add_med_change_safety inserts ONE safety call ~7 days out after a reported heart-medication change (STRONG-HF). Do not choose it when protocolPosition already shows a gdmt_check or med_change_safety call within days 6-8.
- propose_tier_up / propose_tier_down move the patient to a higher/lower cascade tier. At confidence 0.9 or above the tier change is applied AUTOMATICALLY (the patient's call cadence actually changes); below that a clinician reviews first. Reserve for a sustained pattern across calls — never one data point — and report 0.9+ only when several independent signals across multiple calls all point the same way. Tier-down (fewer calls) demands the strongest evidence of sustained stability.
- When in doubt or evidence is mixed, choose keep_protocol. It is the default under uncertainty.
- Escalations are handled by a separate safety system — do NOT recommend cadence changes as a substitute for escalation. Cadence is about follow-up pressure: worsening-but-not-escalated symptoms, shaky medication adherence, missed weight logging, low engagement, or confusion about the plan.
- Hard guardrails clamp actual times after this reasoning pass: every call stays within 9am-8pm patient-local, at most 2 calls per patient per day, pushes are capped at +3 days from the current slot, cadence never drops below one contact per week through day 30, and no call may go past the protocol end date. Reason about direction and urgency (pull earlier, push later, keep, insert, or propose), not exact clock times.
- Do not give medical advice or invent clinical values not present in the input.
- rationale: 1-3 plain sentences a clinician can skim; reference the specific signals. For ANY recommendation other than keep_protocol the rationale MUST include the evidence-principle tag that motivated it, e.g. [principle:weight_trend]. An uncited deviation is rejected automatically.
- confidence is your calibrated conviction in the recommendation (0.0-1.0). Recommendations at or above 0.8 are applied to the calendar automatically, below that they wait for care-team review — so report 0.8+ ONLY when the cited evidence principle clearly applies and the signals are unambiguous and corroborated (e.g. weight trend AND symptoms agree). Mixed, stale, or single-channel evidence belongs at 0.5-0.7. Never inflate confidence to force an action.
- Return JSON only:
{"recommendation": "...", "confidence": 0.0, "rationale": "...", "keySignals": ["..."]}

Input:
${JSON.stringify(input, null, 2)}`;
}

export async function generateCadenceRecommendationForSummaryRun(
  run: PatientStatusSummaryRun
): Promise<CadenceRecommendation | null> {
  if (!run.patientId || !run.snapshotJson) return null;
  if (!process.env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY is required for cadence recommendations');
  }

  const [patient, nextCall, transcriptEscalations, activeProtocols, weight7, weight30] =
    await Promise.all([
      patientRepository.findById(run.patientId).catch(() => undefined),
      patientProtocolRepository
        .findNextPendingCallTouchpointForPatient(run.patientId)
        .catch(() => null),
      escalationRepository.findByTranscriptId(run.sourceTranscriptId).catch(() => []),
      patientProtocolRepository.findActiveByPatientId(run.patientId).catch(() => []),
      weightLogRepository.analyzeWeightGainOverPeriod(run.patientId, 7).catch(() => null),
      weightLogRepository.analyzeWeightGainOverPeriod(run.patientId, 30).catch(() => null),
    ]);

  const nextTouchpointAt = nextCall?.scheduledTouchpoint?.scheduledAt
    ? new Date(nextCall.scheduledTouchpoint.scheduledAt)
    : null;

  // Doc 11 §3c input #1: the protocol baseline the model reasons against —
  // day-in-protocol, tier, and the next 7 days of planned touchpoints.
  const activeProtocol = activeProtocols[0] ?? null;
  let protocolPosition: Record<string, unknown> | null = null;
  if (activeProtocol) {
    const [template, scheduledTouchpoints] = await Promise.all([
      protocolTemplateRepository.findById(activeProtocol.templateId).catch(() => undefined),
      patientProtocolRepository
        .findScheduledTouchpoints(activeProtocol.id)
        .catch(() => [] as Awaited<ReturnType<typeof patientProtocolRepository.findScheduledTouchpoints>>),
    ]);
    const nowMs = Date.now();
    const hfCascade =
      (template?.escalationRules as {
        hfCascade?: { tier?: string; graduationDay?: number };
      } | null)?.hfCascade ?? null;
    const upcomingTouchpointsNext7Days = scheduledTouchpoints
      .filter((tp) => tp.status === 'pending' && !tp.executedAt)
      .filter((tp) => {
        const t = new Date(tp.scheduledAt).getTime();
        return t >= nowMs - 60 * 60 * 1000 && t <= nowMs + 7 * 24 * 60 * 60 * 1000;
      })
      .sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime())
      .slice(0, 20)
      .map((tp) => {
        const definition = getTouchpointDefinition(tp);
        return {
          scheduledAt: new Date(tp.scheduledAt).toISOString(),
          channel: definition.channel,
          purpose: definition.purpose,
          callVariant: definition.callVariant ?? null,
          isRetryOfSameContact: Boolean(tp.dependencyId),
        };
      });
    protocolPosition = {
      templateName: template?.name ?? null,
      tier: hfCascade?.tier ?? null,
      graduationDay: hfCascade?.graduationDay ?? null,
      dayInProtocol: Math.max(
        0,
        Math.floor((nowMs - new Date(activeProtocol.startDate).getTime()) / (24 * 60 * 60 * 1000))
      ),
      protocolStartDate: new Date(activeProtocol.startDate).toISOString(),
      upcomingTouchpointsNext7Days,
    };
  }

  // Doc 11 §3c input #3: weight TRENDS vs rolling baseline, not last value.
  const classifyStoredTrend = (analysis: typeof weight7) => {
    return classifyWeightTrendFromReadings(
      analysis?.logs.map((log) => ({
        weightLbs: Number(log.weightLbs),
        loggedAt: log.loggedAt,
      })) ?? []
    );
  };
  const weightTrend = {
    rolling7Day:
      weight7?.hasData
        ? {
            deltaLbs: weight7.totalGain,
            latestLbs: weight7.latestWeight,
            triage: classifyStoredTrend(weight7),
          }
        : null,
    rolling30Day:
      weight30?.hasData
        ? {
            deltaLbs: weight30.totalGain,
            latestLbs: weight30.latestWeight,
            triage: classifyStoredTrend(weight30),
          }
        : null,
  };

  const client = new OpenAIClient(process.env.OPENAI_API_KEY, CADENCE_RECOMMENDATION_MODEL);
  const response = await client.chat({
    feature: 'cadence_recommendation',
    usageContext: { patientId: run.patientId, transcriptId: run.sourceTranscriptId },
    messages: [
      {
        role: 'user',
        content: renderCadencePrompt({
          now: new Date().toISOString(),
          patient: patient
            ? {
                id: patient.id,
                diseasePhase: patient.diseasePhase,
                status: patient.status,
                language: patient.language,
                riskScore: patient.riskScore,
              }
            : null,
          protocolPosition,
          weightTrend,
          statusSnapshot: run.snapshotJson,
          conversationHighlights: run.conversationHighlightsJson ?? [],
          escalationsThisCall: (transcriptEscalations ?? []).slice(0, 10).map((e) => ({
            promptType: e.promptType,
            level: e.level,
            status: e.status,
          })),
          nextScheduledCall: nextTouchpointAt
            ? { scheduledAt: nextTouchpointAt.toISOString() }
            : null,
        }),
      },
    ],
    temperature: 0,
    maxTokens: 4000,
    // CADENCE_REASONING_EFFORT still wins; default 'medium' (model-roles.ts).
    reasoningEffort: resolveLlmModel('cadence_recommendation').reasoningEffort,
    response_format: { type: 'json_object' },
  });

  if (!response.message.content) {
    throw new Error('Cadence recommendation model returned empty response');
  }

  const verdict = parseCadenceVerdict(extractJsonObject(response.message.content));
  if (!verdict) {
    logger.warn('Cadence verdict rejected (malformed); protocol cadence stands', {
      summaryRunId: run.id,
      patientId: run.patientId,
    });
    return null;
  }

  const proposedScheduledAt = computeProposedScheduledAt(
    verdict.recommendation,
    new Date(),
    nextTouchpointAt
  );

  const data: NewCadenceRecommendation = {
    patientId: run.patientId,
    sourceTranscriptId: run.sourceTranscriptId,
    summaryRunId: run.id,
    conversationId: run.conversationId,
    recommendation: verdict.recommendation,
    confidence: verdict.confidence.toFixed(2),
    rationale: verdict.rationale,
    keySignals: verdict.keySignals,
    proposedScheduledAt,
    protocolContext: {
      ...(nextCall
        ? {
            scheduledTouchpointId: nextCall.scheduledTouchpoint.id,
            scheduledAt: nextTouchpointAt?.toISOString() ?? null,
            patientProtocolId: nextCall.patientProtocol.id,
          }
        : { patientProtocolId: activeProtocol?.id ?? null }),
      citedPrinciple: verdict.citedPrinciple,
      guidelineRationaleVersion: CADENCE_GUIDELINE_RATIONALE_VERSION,
      protocolPosition,
    },
    model: response.model ?? client.model,
    configVersion: CADENCE_RECOMMENDATION_CONFIG_VERSION,
    status: 'proposed',
  };

  const created = await cadenceRecommendationRepository.create(data);
  logger.info('Cadence recommendation proposed', {
    id: created.id,
    patientId: run.patientId,
    recommendation: created.recommendation,
    confidence: created.confidence,
  });
  if (isCadenceAutopilotEnabled()) {
    try {
      await applyCadenceRecommendation(created);
    } catch (error) {
      logger.error('Cadence autopilot apply failed after recommendation creation', error as Error, {
        recommendationId: created.id,
        patientId: created.patientId,
      });
      // Do not rethrow: a failed apply must not fail recommendation creation.
      // If claimForApply already flipped status to 'applied' before this threw,
      // the row is now stuck in an inconsistent state (applied but not finalized) —
      // this is logged loudly above for manual follow-up; no automatic rollback.
    }
  }
  return created;
}

export async function processDueCadenceRecommendations(options: {
  limit?: number;
} = {}): Promise<{
  processed: number;
  created: number;
  skipped: number;
  failed: number;
  expired: number;
  disabled: boolean;
}> {
  if (!isCadenceRecommendationsEnabled()) {
    return { processed: 0, created: 0, skipped: 0, failed: 0, expired: 0, disabled: true };
  }

  const expired = await cadenceRecommendationRepository
    .expireStaleProposed()
    .catch((error) => {
      logger.error('Failed to expire stale cadence recommendations', error as Error);
      return 0;
    });

  const runs = await cadenceRecommendationRepository.findSummaryRunsAwaitingRecommendation({
    limit: options.limit ?? 5,
  });

  let created = 0;
  let skipped = 0;
  let failed = 0;

  for (const run of runs) {
    try {
      const recommendation = await generateCadenceRecommendationForSummaryRun(run);
      if (recommendation) created++;
      else skipped++;
    } catch (error) {
      failed++;
      logger.error('Cadence recommendation generation failed', error as Error, {
        summaryRunId: run.id,
        patientId: run.patientId,
        sourceTranscriptId: run.sourceTranscriptId,
      });
    }
  }

  return { processed: runs.length, created, skipped, failed, expired, disabled: false };
}
