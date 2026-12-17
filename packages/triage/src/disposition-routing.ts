/**
 * Disposition routing — WHERE within the severity band (Laura's units, Wave 4).
 *
 * The zone/severity decision is untouched and upstream of this module:
 * escalation-zones.ts still decides RED vs YELLOW, escalation-prompts.ts still
 * owns the clinical criteria, and who gets PAGED never changes here. What this
 * adds, behind FEATURE_DISPOSITION_ROUTING (default OFF), is a recommendation
 * of the destination WITHIN the band, from the site's own care map:
 *
 *   - RED / emergency  → er_911, unconditionally. No model call, no care-map
 *                        lookup. (Hard rule, encoded before anything else.)
 *   - YELLOW / GREEN   → load the org's ACTIVE care_settings. None configured
 *                        (or no org) → no recommendation, behavior identical to
 *                        flag-off. Otherwise a small, config-versioned model call
 *                        picks one active destination and explains why.
 *
 * Recommendation ONLY: it is persisted on the escalation and, when the flag is
 * on, appended as a line to the notification text. It never changes routing.
 * The care team's one-tap accept/override is recorded beside it — the
 * divergence is training data, so the recommendation is never overwritten.
 *
 * Latency: the escalation tool runs inside a live conversation, so the model
 * call is bounded (DISPOSITION_ROUTING_TIMEOUT_MS, default 3500). On timeout
 * the notice goes out without the line and the recommendation is persisted
 * when the model answers, so the dashboard still gets it.
 */

import { createLogger } from '../../common/src/logger';
import { OpenAIClient } from '../../models/src/openai-client';
import { escalationRepository } from '../../storage/src/repositories/escalation-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import {
  careSettingRepository,
  CARE_SETTING_TYPES,
} from '../../storage/src/repositories/care-setting-repository';
import type { CareSetting, CareSettingType } from '../../storage/src/db';
import { escalationRoutingForLevel, type EscalationLevel } from './escalation-zones';
import { resolveLlmModel } from '../../models/src/model-roles';

const logger = createLogger('disposition-routing');

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

export function isDispositionRoutingEnabled(): boolean {
  const raw = process.env.FEATURE_DISPOSITION_ROUTING;
  return !!raw && TRUE_VALUES.has(raw.trim().toLowerCase());
}

export const DISPOSITION_ROUTING_CONFIG_VERSION = 'disposition-routing-v1';
export const DISPOSITION_ROUTING_MODEL = resolveLlmModel('disposition_routing').model;
export const DISPOSITION_ROUTING_TIMEOUT_MS = Math.max(
  500,
  Number.parseInt(process.env.DISPOSITION_ROUTING_TIMEOUT_MS || '3500', 10) || 3500
);

export const CARE_SETTING_TYPE_LABELS: Record<CareSettingType, string> = {
  pcp_same_day: 'Same-day PCP slot',
  house_visit: 'House visit / mobile team',
  clinic: 'Clinic visit',
  snf_eval: 'SNF evaluation',
  ed: 'Emergency department',
  er_911: '911 / emergency',
};

export interface DispositionRecommendation {
  recommendedDisposition: CareSettingType;
  careSettingId: string | null;
  /** Site label when a care-map row exists, else the generic label. */
  label: string;
  rationale: string;
  confidence: number;
  source: 'rule' | 'model';
}

export type DispositionRoutingOutcome =
  | { status: 'disabled' }
  | { status: 'no_patient' }
  | { status: 'no_care_map' }
  | { status: 'no_model' }
  | { status: 'timeout' }
  | { status: 'rejected'; reason: string }
  | { status: 'error'; reason: string }
  | { status: 'recommended'; recommendation: DispositionRecommendation };

export interface DispositionRoutingInput {
  escalationId: string;
  patientId: string;
  level: EscalationLevel;
  promptType: string;
  reason: string;
  patientMessage?: string | null;
}

/* --------------------------------------------------------------------------
 * Pure helpers (exported for tests)
 * ----------------------------------------------------------------------- */

/** One human line for SMS/dashboard: "Suggested destination: <label> — <why>". */
export function formatDispositionNote(rec: Pick<DispositionRecommendation, 'label' | 'rationale'>): string {
  const why = rec.rationale.trim();
  return why ? `Suggested destination: ${rec.label} — ${why}` : `Suggested destination: ${rec.label}`;
}

/** Append the note to a notification reason (idempotent on an empty note). */
export function withDispositionNote(reason: string, rec: DispositionRecommendation | null | undefined): string {
  if (!rec) return reason;
  return `${reason}\n${formatDispositionNote(rec)}`;
}

/**
 * Parse + validate the model's JSON. Only an ACTIVE destination is accepted;
 * anything malformed or off-menu is rejected (null) — we never guess where to
 * send a patient.
 */
export function parseDispositionVerdict(
  raw: unknown,
  active: Array<Pick<CareSetting, 'id' | 'settingType' | 'label'>>
): DispositionRecommendation | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const disposition = String(record.recommendedDisposition ?? '');
  if (!(CARE_SETTING_TYPES as readonly string[]).includes(disposition)) return null;
  const match = active.find((s) => s.settingType === disposition);
  if (!match) return null;
  const rationale = typeof record.rationale === 'string' ? record.rationale.trim() : '';
  if (!rationale) return null;
  const confidenceRaw = Number(record.confidence);
  const confidence = Number.isFinite(confidenceRaw) ? Math.min(1, Math.max(0, confidenceRaw)) : 0.5;
  return {
    recommendedDisposition: disposition as CareSettingType,
    careSettingId: match.id,
    label: match.label || CARE_SETTING_TYPE_LABELS[disposition as CareSettingType],
    rationale: rationale.slice(0, 400),
    confidence,
    source: 'model',
  };
}

export function renderDispositionPrompt(input: {
  escalation: DispositionRoutingInput;
  destinations: Array<Pick<CareSetting, 'settingType' | 'label' | 'availabilityHours' | 'criteriaNotes'>>;
  now: string;
}): string {
  const menu = input.destinations
    .map((d) => {
      const hours =
        d.availabilityHours && Object.keys(d.availabilityHours as object).length > 0
          ? JSON.stringify(d.availabilityHours)
          : 'no hours restriction recorded';
      return `- ${d.settingType}: "${d.label || CARE_SETTING_TYPE_LABELS[d.settingType]}" · hours: ${hours} · when: ${d.criteriaNotes || 'no criteria recorded'}`;
    })
    .join('\n');
  return `You are the disposition reasoner for a heart-failure follow-up program. A YELLOW-zone (same-day, non-emergency) escalation was just created. Severity has ALREADY been decided by a separate safety system and must not be re-judged here. Your only job: from the site's enabled destinations below, recommend WHERE this patient should be seen within the same-day band, and say why in one or two plain sentences a nurse can skim.

Rules:
- Choose exactly one recommendedDisposition from the enabled list. Never invent a destination.
- Prefer the least intensive destination that can safely assess and treat what was reported. Escalate to "ed" only when same-day imaging/labs/IV therapy is plausibly needed; "er_911" only if the report describes an emergency the safety system somehow missed.
- Respect availability hours relative to now (${input.now}). If the best fit is closed, pick the next best that is open, and say so.
- Do not give medical advice to the patient and do not invent clinical values not present in the input.
- confidence is your calibrated conviction (0.0–1.0).
- Return JSON only: {"recommendedDisposition": "...", "rationale": "...", "confidence": 0.0}

Enabled destinations:
${menu}

Escalation:
${JSON.stringify(
    {
      level: input.escalation.level,
      promptType: input.escalation.promptType,
      reason: input.escalation.reason,
      patientMessage: input.escalation.patientMessage ?? null,
    },
    null,
    2
  )}`;
}

function extractJsonObject(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  return JSON.parse(start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed);
}

/* --------------------------------------------------------------------------
 * Main entry
 * ----------------------------------------------------------------------- */

export interface DispositionRoutingDeps {
  /** Injectable model call for tests. Returns the raw JSON text. */
  callModel?: (prompt: string) => Promise<string>;
  now?: Date;
}

async function persist(escalationId: string, rec: DispositionRecommendation): Promise<void> {
  await escalationRepository.setDispositionRecommendation(escalationId, {
    recommendedDisposition: rec.recommendedDisposition,
    recommendedCareSettingId: rec.careSettingId,
    rationale: `${rec.rationale} [${rec.source}:${DISPOSITION_ROUTING_CONFIG_VERSION}]`,
  });
}

/**
 * The JSON the prompt asks for, as a schema. Anthropic enforces it (structured
 * output); the OpenAI path keeps json_object mode and ignores it.
 * parseDispositionVerdict still checks the destination against the care map.
 */
export const DISPOSITION_ROUTING_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    recommendedDisposition: { type: 'string' },
    rationale: { type: 'string' },
    confidence: { type: 'number' },
  },
  required: ['recommendedDisposition', 'rationale', 'confidence'],
} as const;

/**
 * Recommend a destination for a freshly created escalation and persist it.
 * Never throws. Flag off → 'disabled' without touching anything.
 */
export async function recommendDisposition(
  input: DispositionRoutingInput,
  deps: DispositionRoutingDeps = {}
): Promise<DispositionRoutingOutcome> {
  if (!isDispositionRoutingEnabled()) return { status: 'disabled' };

  try {
    // HARD RULE FIRST: RED zone → 911. No model, no care map.
    const routing = escalationRoutingForLevel(input.level);
    if (routing.zone === 'red' || input.level === 'emergency') {
      const rec: DispositionRecommendation = {
        recommendedDisposition: 'er_911',
        careSettingId: null,
        label: CARE_SETTING_TYPE_LABELS.er_911,
        rationale: 'RED zone — emergency destination is unconditional.',
        confidence: 1,
        source: 'rule',
      };
      await persist(input.escalationId, rec);
      return { status: 'recommended', recommendation: rec };
    }

    // YELLOW / GREEN: needs a configured care map.
    const patient = await patientRepository.findById(input.patientId);
    if (!patient) return { status: 'no_patient' };
    if (!patient.organizationId) return { status: 'no_care_map' };
    const active = await careSettingRepository.listByOrganization(patient.organizationId, {
      activeOnly: true,
    });
    // er_911 alone is not a care map — that's just the emergency floor.
    if (active.filter((s) => s.settingType !== 'er_911').length === 0) return { status: 'no_care_map' };

    const now = deps.now ?? new Date();
    const prompt = renderDispositionPrompt({ escalation: input, destinations: active, now: now.toISOString() });

    const callModel =
      deps.callModel ??
      (process.env.OPENAI_API_KEY
        ? async (p: string) => {
            const client = new OpenAIClient(process.env.OPENAI_API_KEY as string, DISPOSITION_ROUTING_MODEL);
            const response = await client.chat({
              feature: 'disposition_routing',
              usageContext: { patientId: input.patientId },
              messages: [{ role: 'user', content: p }],
              temperature: 0,
              maxTokens: 400,
              reasoningEffort: resolveLlmModel('disposition_routing').reasoningEffort,
              response_format: { type: 'json_object' },
              jsonSchema: { name: 'disposition_recommendation', schema: DISPOSITION_ROUTING_JSON_SCHEMA },
            });
            return response.message.content ?? '';
          }
        : null);
    if (!callModel) return { status: 'no_model' };

    // Bounded wait: the conversation must not stall on this. On timeout, keep
    // the promise alive so the recommendation still lands on the row later.
    const modelPromise = callModel(prompt).then((text) => parseDispositionVerdict(extractJsonObject(text), active));
    const timeout = new Promise<'timeout'>((resolve) =>
      setTimeout(() => resolve('timeout'), DISPOSITION_ROUTING_TIMEOUT_MS).unref?.()
    );
    const raced = await Promise.race([modelPromise, timeout]);

    if (raced === 'timeout') {
      logger.warn('Disposition model exceeded time budget; notice goes out without it', {
        escalationId: input.escalationId,
        timeoutMs: DISPOSITION_ROUTING_TIMEOUT_MS,
      });
      modelPromise
        .then(async (late) => {
          if (late) await persist(input.escalationId, late);
        })
        .catch((error) => logger.warn('Late disposition persist failed', { error: (error as Error)?.message }));
      return { status: 'timeout' };
    }

    if (!raced) {
      logger.warn('Disposition verdict rejected (malformed or off-menu)', { escalationId: input.escalationId });
      return { status: 'rejected', reason: 'malformed_or_off_menu' };
    }

    await persist(input.escalationId, raced);
    return { status: 'recommended', recommendation: raced };
  } catch (error) {
    logger.error('Disposition routing failed (non-blocking)', error, { escalationId: input.escalationId });
    return { status: 'error', reason: error instanceof Error ? error.message : String(error) };
  }
}
