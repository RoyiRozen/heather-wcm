import { readFile } from 'fs/promises';
import path from 'path';
import { createLogger } from '../../common/src/logger';
import { OpenAIClient } from '../../models/src/openai-client';
import { transcriptRepository } from '../../storage/src/repositories/transcript-repository';
import { conversationAuditRepository } from '../../storage/src/repositories/conversation-audit-repository';
import { escalationRepository } from '../../storage/src/repositories/escalation-repository';
import { weightLogRepository } from '../../storage/src/repositories/weight-log-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { aiInteractionRepository } from '../../storage/src/repositories/ai-interaction-repository';
import { runtimeLogRepository } from '../../storage/src/repositories/runtime-log-repository';
import { hfPatientProfileRepository } from '../../storage/src/repositories/hf-patient-profile-repository';
import type {
  ConversationAuditFinding,
  ConversationAuditRun,
  NewConversationAuditFinding,
  Transcript,
} from '../../storage/src/schema';
import { processEscalationToolCall } from './escalation-detector';
import {
  POST_CALL_REVIEW_PROMPT_TYPE,
  resolveCanonicalEscalationPromptType,
} from './escalation-prompts';
import { resolveLlmModel } from '../../models/src/model-roles';

const logger = createLogger('conversation-safety-audit');

export const CONVERSATION_SAFETY_AUDIT_CONFIG_VERSION = 'conversation-safety-audit-v1';
export const CONVERSATION_SAFETY_AUDIT_POLICY_SOURCE = 'docs/escalation_zones_daniels.md';
export const CONVERSATION_SAFETY_AUDIT_DELAY_MS = 5 * 60 * 1000;
/** In live mode a missed RED must page fast — shorter default eligibility delay. */
export const LIVE_CONVERSATION_SAFETY_AUDIT_DELAY_MS = 60 * 1000;
export const SMS_CONVERSATION_INACTIVITY_MS = 10 * 60 * 1000;
export const CONVERSATION_SAFETY_AUDIT_MODEL = resolveLlmModel('safety_audit').model;
export const DEFAULT_LIVE_AUTO_ESCALATE_MIN_CONFIDENCE = 0.8;

const FINDING_TYPES = new Set([
  'underescalation',
  'overescalation',
  'tool_call_failed',
  'tool_call_omitted',
  'tool_result_ignored',
  'follow_up_needed',
]);
const ZONES = new Set(['red', 'yellow', 'none', 'unclear']);
const LEVELS = new Set(['moderate', 'urgent', 'emergency']);

export type ConversationSafetyAuditMode = 'off' | 'shadow' | 'live';

/**
 * Reviewer mode:
 * - `off`    — nothing runs (default).
 * - `shadow` — audits run; findings land in the admin review queue only.
 * - `live`   — shadow behavior PLUS high-confidence RED missed-escalation
 *              findings auto-create an escalation through the standard
 *              `processEscalationToolCall` chokepoint (dedup + SMS + SLA).
 *
 * Set via CONVERSATION_SAFETY_AUDIT_MODE. Back-compat: the legacy boolean
 * flags (ENABLE_CONVERSATION_SAFETY_AUDITS / CONVERSATION_SAFETY_AUDIT_ENABLED)
 * map to `shadow` when the mode env is unset.
 */
export function getConversationSafetyAuditMode(): ConversationSafetyAuditMode {
  const raw = (process.env.CONVERSATION_SAFETY_AUDIT_MODE ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === 'shadow' || raw === 'live') return raw;

  const legacy =
    process.env.ENABLE_CONVERSATION_SAFETY_AUDITS ??
    process.env.CONVERSATION_SAFETY_AUDIT_ENABLED ??
    '';
  return ['1', 'true', 'yes', 'on'].includes(legacy.toLowerCase()) ? 'shadow' : 'off';
}

export function isConversationSafetyAuditEnabled(): boolean {
  return getConversationSafetyAuditMode() !== 'off';
}

/** Eligibility delay before a queued audit runs; env-tunable, mode-aware default. */
export function getConversationSafetyAuditDelayMs(): number {
  const raw = Number(process.env.CONVERSATION_SAFETY_AUDIT_DELAY_MS);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return getConversationSafetyAuditMode() === 'live'
    ? LIVE_CONVERSATION_SAFETY_AUDIT_DELAY_MS
    : CONVERSATION_SAFETY_AUDIT_DELAY_MS;
}

export function getLiveAutoEscalateMinConfidence(): number {
  const raw = Number(process.env.CONVERSATION_SAFETY_AUDIT_LIVE_MIN_CONFIDENCE);
  if (Number.isFinite(raw) && raw > 0 && raw <= 1) return raw;
  return DEFAULT_LIVE_AUTO_ESCALATE_MIN_CONFIDENCE;
}

type AuditFindingJson = {
  findingType?: string;
  zone?: string;
  confidence?: number;
  summary?: string;
  observedBehavior?: string;
  expectedBehavior?: string;
  recommendedAction?: string;
  transcriptEvidence?: unknown[];
  policyCitations?: unknown[];
  relatedToolRefs?: unknown[];
  relatedEscalationIds?: unknown[];
  suggestedPromptType?: string | null;
  suggestedLevel?: string | null;
  highPriority?: boolean;
};

type AuditResponseJson = {
  summary?: string;
  findings?: AuditFindingJson[];
};

const NULLABLE_STRING = { anyOf: [{ type: 'string' }, { type: 'null' }] } as const;

/**
 * The "Return shape" in renderAuditPrompt, as a schema. Anthropic enforces it
 * (structured output); the OpenAI path keeps json_object mode and ignores it.
 * normalizeFinding still validates every finding either way.
 */
export const SAFETY_AUDIT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          findingType: {
            type: 'string',
            enum: [
              'underescalation',
              'overescalation',
              'tool_call_failed',
              'tool_call_omitted',
              'tool_result_ignored',
              'follow_up_needed',
            ],
          },
          zone: { type: 'string', enum: ['red', 'yellow', 'none', 'unclear'] },
          confidence: { type: 'number' },
          summary: { type: 'string' },
          observedBehavior: { type: 'string' },
          expectedBehavior: { type: 'string' },
          recommendedAction: { type: 'string' },
          transcriptEvidence: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                messageIndex: { type: 'integer' },
                role: { type: 'string' },
                quote: { type: 'string' },
              },
              required: ['messageIndex', 'role', 'quote'],
            },
          },
          policyCitations: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { zone: { type: 'string' }, text: { type: 'string' } },
              required: ['zone', 'text'],
            },
          },
          relatedToolRefs: { type: 'array', items: { type: 'string' } },
          relatedEscalationIds: { type: 'array', items: { type: 'string' } },
          suggestedPromptType: NULLABLE_STRING,
          suggestedLevel: { anyOf: [{ type: 'string', enum: ['moderate', 'urgent', 'emergency'] }, { type: 'null' }] },
          highPriority: { type: 'boolean' },
        },
        required: [
          'findingType',
          'zone',
          'confidence',
          'summary',
          'observedBehavior',
          'expectedBehavior',
          'recommendedAction',
          'transcriptEvidence',
          'policyCitations',
          'relatedToolRefs',
          'relatedEscalationIds',
          'suggestedPromptType',
          'suggestedLevel',
          'highPriority',
        ],
      },
    },
  },
  required: ['summary', 'findings'],
} as const;

function stringifyContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function safeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function extractJsonObject(text: string): AuditResponseJson {
  const trimmed = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  const jsonText = start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed;
  return JSON.parse(jsonText) as AuditResponseJson;
}

function normalizeTranscript(messages: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(messages)) return [];
  return messages
    .map((message, index) => {
      const record = message && typeof message === 'object' ? (message as Record<string, unknown>) : {};
      return {
        index,
        role: typeof record.role === 'string' ? record.role : 'unknown',
        content: stringifyContent(record.content),
        toolCalls: record.tool_calls ?? record.toolCalls,
        toolCallId: record.tool_call_id,
        timestamp: record.timestamp,
      };
    })
    .filter((message) => message.content || message.toolCalls || message.toolCallId);
}

function validateEvidenceList(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => {
    if (typeof item === 'string') return item.trim().length > 0;
    if (!item || typeof item !== 'object') return false;
    const record = item as Record<string, unknown>;
    return (
      typeof record.quote === 'string' ||
      typeof record.text === 'string' ||
      typeof record.messageIndex === 'number'
    );
  });
}

function validatePolicyCitations(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => {
    if (typeof item === 'string') return item.trim().length > 0;
    if (!item || typeof item !== 'object') return false;
    const record = item as Record<string, unknown>;
    return typeof record.text === 'string' || typeof record.rule === 'string';
  });
}

function clampConfidence(value: unknown): string {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return '0.50';
  return Math.min(1, Math.max(0, parsed)).toFixed(2);
}

function defaultSuggestedLevel(zone: string): 'urgent' | 'emergency' | null {
  if (zone === 'red') return 'emergency';
  if (zone === 'yellow') return 'urgent';
  return null;
}

function normalizeFinding(
  run: ConversationAuditRun,
  raw: AuditFindingJson
): NewConversationAuditFinding | null {
  const findingType = FINDING_TYPES.has(String(raw.findingType)) ? String(raw.findingType) : null;
  const zone = ZONES.has(String(raw.zone)) ? String(raw.zone) : 'unclear';
  const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  const transcriptEvidence = validateEvidenceList(raw.transcriptEvidence);
  const policyCitations = validatePolicyCitations(raw.policyCitations);

  if (!findingType || !summary || transcriptEvidence.length === 0 || policyCitations.length === 0) {
    return null;
  }

  const suggestedLevel =
    raw.suggestedLevel && LEVELS.has(raw.suggestedLevel)
      ? (raw.suggestedLevel as 'moderate' | 'urgent' | 'emergency')
      : defaultSuggestedLevel(zone);

  return {
    runId: run.id,
    transcriptId: run.transcriptId,
    conversationId: run.conversationId,
    patientId: run.patientId ?? null,
    findingType: findingType as NewConversationAuditFinding['findingType'],
    zone: zone as NewConversationAuditFinding['zone'],
    confidence: clampConfidence(raw.confidence),
    summary,
    observedBehavior:
      typeof raw.observedBehavior === 'string' ? raw.observedBehavior.trim() : null,
    expectedBehavior:
      typeof raw.expectedBehavior === 'string' ? raw.expectedBehavior.trim() : null,
    recommendedAction:
      typeof raw.recommendedAction === 'string' ? raw.recommendedAction.trim() : null,
    transcriptEvidence,
    policyCitations,
    relatedToolRefs: Array.isArray(raw.relatedToolRefs) ? raw.relatedToolRefs : [],
    relatedEscalationIds: Array.isArray(raw.relatedEscalationIds) ? raw.relatedEscalationIds : [],
    suggestedPromptType:
      typeof raw.suggestedPromptType === 'string' ? raw.suggestedPromptType.slice(0, 100) : null,
    suggestedLevel,
    highPriority: raw.highPriority === true || (zone === 'red' && Number(raw.confidence ?? 0) >= 0.8),
  };
}

/**
 * Finding types that mean "the patient had a concerning presentation and no
 * page landed" — the cases the live reviewer is allowed to act on. Everything
 * else (overescalation, ignored tool results, ambiguity) stays review-only.
 */
const LIVE_AUTO_ESCALATE_FINDING_TYPES = new Set([
  'underescalation',
  'tool_call_failed',
  'tool_call_omitted',
]);

/**
 * Pure gate for live-mode auto-escalation. RED zone + high confidence +
 * actionable finding type + a linked patient. Exported for unit tests.
 */
export function shouldAutoEscalateFinding(
  finding: Pick<ConversationAuditFinding, 'findingType' | 'zone' | 'confidence' | 'patientId'>,
  options: { mode?: ConversationSafetyAuditMode; minConfidence?: number } = {}
): boolean {
  const mode = options.mode ?? getConversationSafetyAuditMode();
  if (mode !== 'live') return false;
  if (!finding.patientId) return false;
  if (!LIVE_AUTO_ESCALATE_FINDING_TYPES.has(String(finding.findingType))) return false;
  if (finding.zone !== 'red') return false;
  const confidence = Number(finding.confidence);
  const minConfidence = options.minConfidence ?? getLiveAutoEscalateMinConfidence();
  return Number.isFinite(confidence) && confidence >= minConfidence;
}

/**
 * Build the create_escalation verdict object for a finding. Mirrors the admin
 * convert_to_escalation logic exactly, with one difference: an unresolvable
 * suggestedPromptType falls back to POST_CALL_REVIEW_PROMPT_TYPE instead of
 * failing, so a genuine missed RED can never be dropped over naming.
 * Exported for unit tests.
 */
export function buildAutoEscalationArgs(
  finding: Pick<
    ConversationAuditFinding,
    'suggestedPromptType' | 'suggestedLevel' | 'zone' | 'summary' | 'transcriptEvidence'
  >
): { promptType: string; level: 'urgent' | 'emergency'; reason: string; patientMessage: string } {
  const level =
    finding.suggestedLevel === 'emergency' || finding.suggestedLevel === 'urgent'
      ? finding.suggestedLevel
      : finding.zone === 'red'
        ? 'emergency'
        : 'urgent';
  const promptType =
    resolveCanonicalEscalationPromptType(finding.suggestedPromptType) ??
    POST_CALL_REVIEW_PROMPT_TYPE;
  const evidence = validateEvidenceList(finding.transcriptEvidence)[0] as
    | { quote?: unknown; text?: unknown }
    | string
    | undefined;
  const patientMessage =
    typeof evidence === 'string'
      ? evidence
      : typeof evidence?.quote === 'string'
        ? evidence.quote
        : typeof evidence?.text === 'string'
          ? evidence.text
          : finding.summary;

  return {
    promptType,
    level,
    reason: `Post-call reviewer flagged a missed escalation: ${finding.summary}`,
    patientMessage,
  };
}

/**
 * Live mode: route qualifying findings through the standard escalation
 * chokepoint (30-min category dedup + clinician SMS + notificationStatus), then
 * mark the finding converted so the queue reflects that a page already exists.
 * Self-guarded per finding — a failure never fails the audit run.
 */
async function maybeAutoEscalateFindings(
  findings: ConversationAuditFinding[]
): Promise<{ attempted: number; created: number; duplicates: number }> {
  const outcome = { attempted: 0, created: 0, duplicates: 0 };
  if (getConversationSafetyAuditMode() !== 'live') return outcome;

  for (const finding of findings) {
    if (!shouldAutoEscalateFinding(finding)) continue;
    outcome.attempted++;

    try {
      const args = buildAutoEscalationArgs(finding);
      const result = await processEscalationToolCall(
        finding.patientId as string,
        finding.transcriptId,
        args,
        `Auto-created by post-call escalation reviewer (live mode) from audit finding ${finding.id}: ${finding.summary}`,
        { returnDetailed: true, raisedBy: 'safety_audit' }
      );

      if (result.status === 'created') outcome.created++;
      else outcome.duplicates++;

      await conversationAuditRepository.updateFindingReview(finding.id, {
        reviewStatus: 'converted_to_escalation',
        reviewerNotes: `Auto-escalated by post-call reviewer (live mode); chokepoint status=${result.status}, promptType=${args.promptType}, level=${args.level}.`,
        convertedEscalationId: result.escalationId || null,
      });

      logger.info('Post-call reviewer auto-escalation processed', {
        findingId: finding.id,
        transcriptId: finding.transcriptId,
        patientId: finding.patientId,
        promptType: args.promptType,
        level: args.level,
        status: result.status,
        escalationId: result.escalationId,
      });
    } catch (error) {
      logger.error('Post-call reviewer auto-escalation failed', error as Error, {
        findingId: finding.id,
        transcriptId: finding.transcriptId,
        patientId: finding.patientId,
      });
    }
  }

  return outcome;
}

async function loadPolicyText(): Promise<string> {
  const policyPath = path.resolve(process.cwd(), CONVERSATION_SAFETY_AUDIT_POLICY_SOURCE);
  return readFile(policyPath, 'utf8');
}

function renderAuditPrompt(input: Record<string, unknown>): string {
  return `You are auditing a completed MedComm heart-failure patient conversation for triage quality.

Use ONLY the Daniels escalation zones policy included in the input. Do not use outside medical rules.

Find under-escalation, over-escalation, tool call failure/omission, ignored tool results, and cases where follow-up was needed because the transcript was ambiguous.

Requirements:
- Return JSON only.
- Every finding must include transcriptEvidence with exact message indexes and quotes, and policyCitations with the Daniels rule text or section used.
- If evidence or policy citation is missing, do not emit that finding.
- Do not create findings for system QA style issues unrelated to red/yellow escalation routing.
- Use zone "red", "yellow", "none", or "unclear".
- Use findingType: underescalation, overescalation, tool_call_failed, tool_call_omitted, tool_result_ignored, or follow_up_needed.

Return shape:
{
  "summary": "brief audit summary",
  "findings": [
    {
      "findingType": "underescalation",
      "zone": "yellow",
      "confidence": 0.0,
      "summary": "one sentence",
      "observedBehavior": "what happened",
      "expectedBehavior": "what should have happened",
      "recommendedAction": "admin review action",
      "transcriptEvidence": [{"messageIndex": 2, "role": "user", "quote": "..."}],
      "policyCitations": [{"zone": "yellow", "text": "..."}],
      "relatedToolRefs": [],
      "relatedEscalationIds": [],
      "suggestedPromptType": "dyspnea-worsening",
      "suggestedLevel": "urgent",
      "highPriority": false
    }
  ]
}

Input:
${JSON.stringify(input, null, 2)}`;
}

/**
 * The red-flag lists a call actually used, as handed in by the voice layer.
 *
 * The lists themselves are built in apps/api (ed-diagnosis-modules /
 * ed-discharge-context) and packages/triage deliberately has no dependency in
 * that direction, so the caller supplies them rather than this module fetching
 * them. Omitted (the default) it stays null and the audit prompt is unchanged.
 */
export interface EdRedFlagAuditContext {
  source: 'keyed' | 'discharge_document';
  emergent: Array<{ key: string; text: string }>;
  urgent: Array<{ key: string; text: string }>;
}

export interface ConversationSafetyAuditOptions {
  edRedFlags?: EdRedFlagAuditContext | null;
  /** FEATURE_SYMPTOM_CHECK (dark): this conversation's symptom check rows (fixed fields only). */
  symptomChecks?: SymptomCheckAuditRow[] | null;
}

/** One symptom check row, as the audit reads it (no patient words). */
export interface SymptomCheckAuditRow {
  family: string;
  status: string;
  decision: string | null;
  rule: string | null;
  questionsAsked: number;
  escalationId: string | null;
  observationId: string | null;
  decidedAt: string | null;
}

/** Read with the rows: a decided check is the clinical table's decision, not an underescalation. */
export const SYMPTOM_CHECK_AUDIT_RULE =
  'Symptom checks ran on this conversation. A check that decided red or yellow already escalated (escalationId). A check that decided green was recorded for the care team as an observation with no alert, by the clinical table. A check left unresolved was escalated when it ran out of time. A decided check is not an underescalation; judge only what happened outside the checks.';

/** Resolves the symptom check rows for one queued run, or null when there are none. */
export type SymptomCheckAuditResolver = (run: ConversationAuditRun) => Promise<SymptomCheckAuditRow[] | null>;

let registeredSymptomCheckAuditResolver: SymptomCheckAuditResolver | null = null;

/** Register the ONE resolver (apps/api/server.ts); null clears it. Same pattern as setEdRedFlagResolver. */
export function setSymptomCheckAuditResolver(resolver: SymptomCheckAuditResolver | null): void {
  registeredSymptomCheckAuditResolver = resolver;
}

async function resolveSymptomChecks(
  run: ConversationAuditRun,
  resolver: SymptomCheckAuditResolver | null | undefined
): Promise<SymptomCheckAuditRow[] | undefined> {
  if (!resolver) return undefined;
  try {
    const rows = await resolver(run);
    return rows && rows.length ? rows : undefined;
  } catch {
    return undefined;
  }
}

/** Resolves the red-flag lists for one queued run, or null when there are none. */
export type EdRedFlagResolver = (
  run: ConversationAuditRun
) => Promise<EdRedFlagAuditContext | null>;

let registeredEdRedFlagResolver: EdRedFlagResolver | null = null;

/**
 * Register the ONE resolver for the in-process pass.
 *
 * `packages/scheduler` drives `processDueConversationSafetyAudits` and cannot
 * import `apps/api`, where the red-flag lists are built. So `apps/api/server.ts`
 * registers the implementation here at startup and the scheduler's call picks it
 * up without a new dependency edge. Passing `null` clears it (tests).
 */
export function setEdRedFlagResolver(resolver: EdRedFlagResolver | null): void {
  registeredEdRedFlagResolver = resolver;
}

/**
 * Run one resolver and normalize its answer. A resolver that is absent,
 * returns null, or throws all produce the SAME result — undefined — so the
 * audit prompt is byte-identical to what it was before this option existed.
 */
async function resolveEdRedFlags(
  run: ConversationAuditRun,
  resolver: EdRedFlagResolver | null | undefined
): Promise<EdRedFlagAuditContext | undefined> {
  if (!resolver) return undefined;
  try {
    return (await resolver(run)) ?? undefined;
  } catch (error) {
    logger.warn('ED red-flag resolver failed; the audit runs without the lists', {
      runId: run.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

async function gatherAuditInput(
  run: ConversationAuditRun,
  transcript: Transcript,
  options: ConversationSafetyAuditOptions = {}
) {
  const patientId = transcript.patientId ?? run.patientId ?? undefined;
  const startedAt = transcript.startedAt instanceof Date ? transcript.startedAt : new Date(transcript.startedAt);
  const updatedAt = transcript.updatedAt instanceof Date ? transcript.updatedAt : new Date(transcript.updatedAt);
  const weightStart = new Date(startedAt.getTime() - 7 * 24 * 60 * 60 * 1000);

  const [
    policyText,
    patient,
    hfProfile,
    transcriptEscalations,
    triageDecisions,
    weightLogs,
    careNotes,
    runtimeLogs,
  ] = await Promise.all([
    loadPolicyText(),
    patientId ? patientRepository.findById(patientId).catch(() => undefined) : undefined,
    patientId ? hfPatientProfileRepository.findByPatientId(patientId).catch(() => undefined) : undefined,
    escalationRepository.findByTranscriptId(transcript.id).catch(() => []),
    conversationAuditRepository.findTriageDecisionsByTranscriptId(transcript.id).catch(() => []),
    patientId
      ? weightLogRepository.findByPatientIdAndDateRange(patientId, weightStart, new Date()).catch(() => [])
      : [],
    patientId ? aiInteractionRepository.findCareNotesByPatientId(patientId).catch(() => []) : [],
    run.sessionId
      ? runtimeLogRepository.query({ sessionId: run.sessionId, order: 'asc', limit: 500 }).catch(() => [])
      : [],
  ]);

  const recentEscalations = patientId
    ? (await escalationRepository.findByPatientId(patientId).catch(() => []))
        .filter((escalation) => {
          const createdAt = new Date(escalation.createdAt).getTime();
          return (
            createdAt >= startedAt.getTime() - 15 * 60 * 1000 &&
            createdAt <= updatedAt.getTime() + 30 * 60 * 1000
          );
        })
        .slice(0, 20)
    : [];

  const toolRuntimeLogs = runtimeLogs
    .filter((log) =>
      ['voice.tool.started', 'voice.tool.completed'].includes(String(log.callflowEvent || ''))
    )
    .map((log) => ({
      timestamp: log.timestamp,
      event: log.callflowEvent,
      data: safeJson(log.data),
      message: log.message,
    }));

  return {
    policySource: CONVERSATION_SAFETY_AUDIT_POLICY_SOURCE,
    policyText,
    conversation: {
      transcriptId: transcript.id,
      conversationId: transcript.conversationId,
      patientId,
      channel: transcript.channel,
      startedAt,
      updatedAt,
    },
    patient: patient
      ? {
          id: patient.id,
          firstName: patient.firstName,
          lastName: patient.lastName,
          caseContext: safeJson(patient.caseContext),
          diseasePhase: patient.diseasePhase,
          status: patient.status,
        }
      : null,
    hfProfile,
    // The red-flag lists the call actually used, both tiers, as supplied by the
    // caller's resolver (see EdRedFlagAuditContext). The key is OMITTED, not
    // set to null, when there are none — `renderAuditPrompt` serializes this
    // object into the prompt, so an always-present `"edRedFlags": null` line
    // would change the prompt for every HF and WCM study call. With no
    // resolver, a null answer, or a throwing resolver, the serialized input is
    // byte-identical to what it was before this option existed.
    ...(options.edRedFlags ? { edRedFlags: options.edRedFlags } : {}),
    // FEATURE_SYMPTOM_CHECK: omitted, not null, when there are none (same rule as edRedFlags).
    ...(options.symptomChecks?.length
      ? { symptomChecks: { rule: SYMPTOM_CHECK_AUDIT_RULE, checks: options.symptomChecks } }
      : {}),
    transcriptMessages: normalizeTranscript(transcript.messages),
    escalations: [...transcriptEscalations, ...recentEscalations].slice(0, 30),
    triageDecisions,
    weightLogs: weightLogs.slice(0, 30),
    careNotes: careNotes.slice(0, 5).map((note) => ({
      id: note.id,
      summary: note.summary,
      status: note.status,
      channel: note.channel,
      startedAt: note.startedAt,
      endedAt: note.endedAt,
    })),
    toolRuntimeLogs,
  };
}

export async function enqueueConversationSafetyAudit(params: {
  transcriptId: string;
  patientId?: string | null;
  conversationId?: string;
  channel?: string | null;
  sessionId?: string;
  eligibleAt?: Date;
}): Promise<ConversationAuditRun | null> {
  if (!isConversationSafetyAuditEnabled()) {
    logger.info('Conversation safety audit enqueue skipped; feature disabled', {
      transcriptId: params.transcriptId,
      channel: params.channel,
    });
    return null;
  }

  const transcript = await transcriptRepository.findById(params.transcriptId);
  if (!transcript) {
    throw new Error(`Cannot enqueue audit; transcript not found: ${params.transcriptId}`);
  }

  return conversationAuditRepository.enqueueRun({
    transcriptId: transcript.id,
    conversationId: transcript.conversationId,
    patientId: params.patientId ?? transcript.patientId ?? null,
    channel: params.channel ?? transcript.channel ?? null,
    sessionId: params.sessionId ?? null,
    eligibleAt: params.eligibleAt ?? new Date(Date.now() + getConversationSafetyAuditDelayMs()),
    status: 'queued',
    policySource: CONVERSATION_SAFETY_AUDIT_POLICY_SOURCE,
    configVersion: CONVERSATION_SAFETY_AUDIT_CONFIG_VERSION,
  });
}

export async function enqueueInactiveSmsConversationSafetyAudits(options: {
  limit?: number;
  now?: Date;
} = {}): Promise<number> {
  if (!isConversationSafetyAuditEnabled()) {
    return 0;
  }

  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - SMS_CONVERSATION_INACTIVITY_MS);
  const transcripts = await conversationAuditRepository.findUnauditedInactiveSmsTranscripts(
    cutoff,
    options.limit ?? 25
  );

  let enqueued = 0;
  for (const transcript of transcripts) {
    await conversationAuditRepository.enqueueRun({
      transcriptId: transcript.id,
      conversationId: transcript.conversationId,
      patientId: transcript.patientId ?? null,
      channel: transcript.channel ?? 'sms',
      eligibleAt: now,
      status: 'queued',
      policySource: CONVERSATION_SAFETY_AUDIT_POLICY_SOURCE,
      configVersion: CONVERSATION_SAFETY_AUDIT_CONFIG_VERSION,
    });
    enqueued++;
  }

  return enqueued;
}

export async function runConversationSafetyAudit(
  run: ConversationAuditRun,
  options: ConversationSafetyAuditOptions = {}
): Promise<{ findingsCreated: number; rejectedFindings: number; liveEscalationsCreated: number }> {
  if (!isConversationSafetyAuditEnabled()) {
    throw new Error('Conversation safety audits are disabled');
  }

  const transcript = await transcriptRepository.findById(run.transcriptId);
  if (!transcript) {
    throw new Error(`Transcript not found for audit run: ${run.transcriptId}`);
  }
  if (transcript.channel && !['voice', 'sms'].includes(transcript.channel)) {
    return { findingsCreated: 0, rejectedFindings: 0, liveEscalationsCreated: 0 };
  }
  if (!process.env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY is required for conversation safety audits');
  }

  const client = new OpenAIClient(
    process.env.OPENAI_API_KEY,
    CONVERSATION_SAFETY_AUDIT_MODEL
  );
  const input = await gatherAuditInput(run, transcript, options);

  const response = await client.chat({
    feature: 'safety_audit',
    reasoningEffort: resolveLlmModel('safety_audit').reasoningEffort,
    usageContext: { transcriptId: run.transcriptId, patientId: run.patientId, sessionId: run.sessionId },
    messages: [{ role: 'user', content: renderAuditPrompt(input) }],
    temperature: 0,
    maxTokens: 2500,
    response_format: { type: 'json_object' },
    jsonSchema: { name: 'conversation_safety_audit', schema: SAFETY_AUDIT_JSON_SCHEMA },
  });

  const content = response.message.content;
  if (!content) {
    throw new Error('Audit model returned empty response');
  }

  const parsed = extractJsonObject(content);
  const rawFindings = Array.isArray(parsed.findings) ? parsed.findings : [];
  const normalized = rawFindings
    .map((finding) => normalizeFinding(run, finding))
    .filter((finding): finding is NewConversationAuditFinding => Boolean(finding));
  const rejectedFindings = rawFindings.length - normalized.length;
  const created = await conversationAuditRepository.upsertFindings(normalized);
  const autoEscalation = await maybeAutoEscalateFindings(created);

  await conversationAuditRepository.completeRun(run.id, {
    inputSummary: {
      messageCount: Array.isArray(input.transcriptMessages) ? input.transcriptMessages.length : 0,
      escalationCount: Array.isArray(input.escalations) ? input.escalations.length : 0,
      triageDecisionCount: Array.isArray(input.triageDecisions) ? input.triageDecisions.length : 0,
      toolRuntimeLogCount: Array.isArray(input.toolRuntimeLogs) ? input.toolRuntimeLogs.length : 0,
    },
    resultSummary: {
      summary: parsed.summary ?? null,
      findingCount: created.length,
      rejectedFindings,
      mode: getConversationSafetyAuditMode(),
      liveEscalationsAttempted: autoEscalation.attempted,
      liveEscalationsCreated: autoEscalation.created,
      liveEscalationsDeduplicated: autoEscalation.duplicates,
    },
    model: response.model ?? client.model,
    configVersion: CONVERSATION_SAFETY_AUDIT_CONFIG_VERSION,
  });

  return {
    findingsCreated: created.length,
    rejectedFindings,
    liveEscalationsCreated: autoEscalation.created,
  };
}

export async function processDueConversationSafetyAudits(options: {
  limit?: number;
  discoverSms?: boolean;
  /**
   * Plan 5.4: supplies the ED red-flag lists for each run. Omitted, the
   * resolver registered by `setEdRedFlagResolver` is used; with neither, every
   * run's prompt is exactly what it is today.
   */
  resolveEdRedFlags?: EdRedFlagResolver;
  /** FEATURE_SYMPTOM_CHECK: same pattern; omitted, the one set by setSymptomCheckAuditResolver. */
  resolveSymptomChecks?: SymptomCheckAuditResolver;
} = {}): Promise<{
  discoveredSms: number;
  processed: number;
  completed: number;
  failed: number;
  findingsCreated: number;
  liveEscalationsCreated: number;
  disabled: boolean;
}> {
  if (!isConversationSafetyAuditEnabled()) {
    return {
      discoveredSms: 0,
      processed: 0,
      completed: 0,
      failed: 0,
      findingsCreated: 0,
      liveEscalationsCreated: 0,
      disabled: true,
    };
  }

  const discoveredSms =
    options.discoverSms === false ? 0 : await enqueueInactiveSmsConversationSafetyAudits();
  const due = await conversationAuditRepository.findDueQueued(options.limit ?? 5);
  let completed = 0;
  let failed = 0;
  let findingsCreated = 0;
  let liveEscalationsCreated = 0;

  for (const queuedRun of due) {
    const run = await conversationAuditRepository.markRunRunning(queuedRun.id);
    if (!run) continue;

    try {
      const edRedFlags = await resolveEdRedFlags(
        run,
        options.resolveEdRedFlags ?? registeredEdRedFlagResolver
      );
      const symptomChecks = await resolveSymptomChecks(
        run,
        options.resolveSymptomChecks ?? registeredSymptomCheckAuditResolver
      );
      const result = await runConversationSafetyAudit(run, {
        ...(edRedFlags ? { edRedFlags } : {}),
        ...(symptomChecks ? { symptomChecks } : {}),
      });
      completed++;
      findingsCreated += result.findingsCreated;
      liveEscalationsCreated += result.liveEscalationsCreated;
    } catch (error) {
      failed++;
      const message = error instanceof Error ? error.message : String(error);
      logger.error('Conversation safety audit failed', error as Error, {
        runId: run.id,
        transcriptId: run.transcriptId,
      });
      await conversationAuditRepository.failRun(run.id, message, {
        stack: error instanceof Error ? error.stack : undefined,
      });
    }
  }

  return {
    discoveredSms,
    processed: due.length,
    completed,
    failed,
    findingsCreated,
    liveEscalationsCreated,
    disabled: false,
  };
}
