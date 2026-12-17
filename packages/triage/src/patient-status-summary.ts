import { createLogger } from '../../common/src/logger';
import { OpenAIClient } from '../../models/src/openai-client';
import { transcriptRepository } from '../../storage/src/repositories/transcript-repository';
import { patientStatusSummaryRepository } from '../../storage/src/repositories/patient-status-summary-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { medicationRepository } from '../../storage/src/repositories/medication-repository';
import { weightLogRepository } from '../../storage/src/repositories/weight-log-repository';
import { escalationRepository } from '../../storage/src/repositories/escalation-repository';
import { conversationAuditRepository } from '../../storage/src/repositories/conversation-audit-repository';
import { aiInteractionRepository } from '../../storage/src/repositories/ai-interaction-repository';
import { hfPatientProfileRepository } from '../../storage/src/repositories/hf-patient-profile-repository';
import { patientMemoryV2Repository } from '../../storage/src/repositories/patient-memory-v2-repository';
import type {
  Escalation,
  Medication,
  NewPatientStatusSummaryRun,
  Patient,
  PatientStatusSummaryRun,
  Transcript,
  WeightLog,
} from '../../storage/src/schema';
import { resolveLlmModel } from '../../models/src/model-roles';

const logger = createLogger('patient-status-summary');

export const PATIENT_STATUS_SUMMARY_CONFIG_VERSION = 'patient-status-summary-v1';
export const SMS_STATUS_SUMMARY_INACTIVITY_MS = 10 * 60 * 1000;
export const PATIENT_STATUS_SUMMARY_MODEL = resolveLlmModel('patient_status_summary').model;

type TranscriptMessageView = {
  index: number;
  role: string;
  content: string;
};

type TranscriptCitation = {
  sourceType: 'transcript';
  transcriptId: string;
  messageIndex: number;
  quote: string;
  role?: string;
  observedAt?: string;
};

type ChartCitation = {
  sourceType: 'chart';
  chartField: string;
  label?: string;
  observedAt?: string;
};

type StatusCitation = TranscriptCitation | ChartCitation;

type TextItem = {
  topic?: string;
  text: string;
  citations: StatusCitation[];
};

type SymptomItem = {
  symptom: string;
  text: string;
  lastMentionedAt?: string | null;
  citations: StatusCitation[];
};

type MedicationIssue = {
  medicationName: string;
  reason: string;
  citations: StatusCitation[];
};

type MedicationAdherence = {
  status: 'green' | 'yellow' | 'red' | 'unknown';
  summary: string;
  lastDiscussedAt?: string | null;
  citations: StatusCitation[];
  strugglingMeds: MedicationIssue[];
};

type WeightSummary = {
  lastWeightLbs: number | null;
  baselineWeightLbs: number | null;
  lastLoggedAt: string | null;
  stale: boolean;
  citations: ChartCitation[];
};

export type PatientStatusSnapshot = {
  version: string;
  generatedAt: string;
  sourceTranscriptId: string;
  conversationId: string;
  channel: string | null;
  sourceUpdatedAt: string;
  weight: WeightSummary;
  medicationAdherence: MedicationAdherence;
  phrases: TextItem[];
  symptoms: {
    baseline: SymptomItem[];
    elevated: SymptomItem[];
    improved: SymptomItem[];
    unclear: SymptomItem[];
  };
  sdoh: TextItem[];
};

export type ConversationHighlight = {
  title: string;
  summary: string;
  citations: TranscriptCitation[];
  highPriority?: boolean;
};

type ModelResponse = {
  medicationAdherence?: unknown;
  phrases?: unknown;
  symptoms?: unknown;
  sdoh?: unknown;
  conversationHighlights?: unknown;
  careTeamRecommendation?: unknown;
};

function parseEnabled(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').toLowerCase());
}

export function isPatientStatusSummaryEnabled(): boolean {
  return parseEnabled(process.env.ENABLE_PATIENT_STATUS_SUMMARIES);
}

function stringifyContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function toIso(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function parseNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function safeParseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function extractJsonObject(text: string): ModelResponse {
  const trimmed = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  const jsonText = start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed;
  return JSON.parse(jsonText) as ModelResponse;
}

function normalizeTranscript(messages: unknown): TranscriptMessageView[] {
  if (!Array.isArray(messages)) return [];
  return messages
    .map((message, index) => {
      const record = message && typeof message === 'object' ? (message as Record<string, unknown>) : {};
      return {
        index,
        role: typeof record.role === 'string' ? record.role : 'unknown',
        content: stringifyContent(record.content),
      };
    })
    .filter((message) => message.content.trim().length > 0);
}

function normalizeForSearch(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function transcriptMapFrom(transcripts: Transcript[]): Map<string, TranscriptMessageView[]> {
  return new Map(
    transcripts.map((transcript) => [transcript.id, normalizeTranscript(transcript.messages)])
  );
}

function citationHasQuote(messages: TranscriptMessageView[], index: number, quote: string): boolean {
  const content = messages[index]?.content || '';
  if (!content) return false;
  return normalizeForSearch(content).includes(normalizeForSearch(quote));
}

function normalizeCitation(
  value: unknown,
  transcriptMap: Map<string, TranscriptMessageView[]>,
  defaultTranscript: Transcript
): StatusCitation | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const sourceType = record.sourceType || record.type;

  if (sourceType === 'chart' || record.chartField) {
    const chartField = typeof record.chartField === 'string' ? record.chartField.trim() : '';
    if (!chartField) return null;
    return {
      sourceType: 'chart',
      chartField,
      label: typeof record.label === 'string' ? record.label.trim() : undefined,
      observedAt: toIso(record.observedAt) || undefined,
    };
  }

  const transcriptId =
    typeof record.transcriptId === 'string' && record.transcriptId.trim()
      ? record.transcriptId.trim()
      : defaultTranscript.id;
  const rawIndex = record.messageIndex ?? record.index ?? record.turnIndex;
  const messageIndex =
    typeof rawIndex === 'number'
      ? rawIndex
      : typeof rawIndex === 'string'
        ? Number.parseInt(rawIndex, 10)
        : NaN;
  const quote =
    typeof record.quote === 'string'
      ? record.quote.trim()
      : typeof record.text === 'string'
        ? record.text.trim()
        : '';
  const messages = transcriptMap.get(transcriptId);
  if (!messages || !Number.isInteger(messageIndex) || messageIndex < 0 || !quote) {
    return null;
  }
  if (!citationHasQuote(messages, messageIndex, quote)) {
    return null;
  }

  return {
    sourceType: 'transcript',
    transcriptId,
    messageIndex,
    quote,
    role: messages[messageIndex]?.role,
    observedAt: toIso(defaultTranscript.startedAt) || undefined,
  };
}

function normalizeCitations(
  value: unknown,
  transcriptMap: Map<string, TranscriptMessageView[]>,
  defaultTranscript: Transcript
): StatusCitation[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const normalized = list
    .map((item) => normalizeCitation(item, transcriptMap, defaultTranscript))
    .filter((item): item is StatusCitation => Boolean(item));

  const seen = new Set<string>();
  return normalized.filter((citation) => {
    const key =
      citation.sourceType === 'chart'
        ? `chart:${citation.chartField}`
        : `transcript:${citation.transcriptId}:${citation.messageIndex}:${citation.quote}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function hasTranscriptCitation(citations: StatusCitation[], transcriptId?: string): boolean {
  return citations.some(
    (citation) =>
      citation.sourceType === 'transcript' && (!transcriptId || citation.transcriptId === transcriptId)
  );
}

function normalizeTextItems(
  value: unknown,
  transcriptMap: Map<string, TranscriptMessageView[]>,
  defaultTranscript: Transcript
): TextItem[] {
  if (!Array.isArray(value)) return [];
  const normalized: Array<TextItem | null> = value
    .map((item): TextItem | null => {
      if (!item || typeof item !== 'object') return null;
      const record = item as Record<string, unknown>;
      const text = typeof record.text === 'string' ? record.text.trim() : '';
      const citations = normalizeCitations(record.citations, transcriptMap, defaultTranscript);
      if (!text || citations.length === 0) return null;
      const topic = typeof record.topic === 'string' ? record.topic.trim() : '';
      return topic ? { topic, text, citations } : { text, citations };
    });
  return normalized.filter((item): item is TextItem => Boolean(item)).slice(0, 8);
}

function normalizeSymptomItems(
  value: unknown,
  transcriptMap: Map<string, TranscriptMessageView[]>,
  defaultTranscript: Transcript
): SymptomItem[] {
  if (!Array.isArray(value)) return [];
  const normalized: Array<SymptomItem | null> = value
    .map((item): SymptomItem | null => {
      if (!item || typeof item !== 'object') return null;
      const record = item as Record<string, unknown>;
      const symptom = typeof record.symptom === 'string' ? record.symptom.trim() : '';
      const text = typeof record.text === 'string' ? record.text.trim() : '';
      const citations = normalizeCitations(record.citations, transcriptMap, defaultTranscript);
      if (!symptom || !text || citations.length === 0) return null;
      const lastMentionedAt = toIso(record.lastMentionedAt);
      return lastMentionedAt
        ? { symptom, text, lastMentionedAt, citations }
        : { symptom, text, citations };
    });
  return normalized.filter((item): item is SymptomItem => Boolean(item)).slice(0, 12);
}

function normalizeMedicationAdherence(
  value: unknown,
  transcriptMap: Map<string, TranscriptMessageView[]>,
  defaultTranscript: Transcript
): MedicationAdherence {
  const fallback: MedicationAdherence = {
    status: 'unknown',
    summary: '',
    citations: [],
    strugglingMeds: [],
  };
  if (!value || typeof value !== 'object') return fallback;

  const record = value as Record<string, unknown>;
  const rawStatus = typeof record.status === 'string' ? record.status : 'unknown';
  const status = ['green', 'yellow', 'red'].includes(rawStatus) ? rawStatus as MedicationAdherence['status'] : 'unknown';
  const summary = typeof record.summary === 'string' ? record.summary.trim() : '';
  const citations = normalizeCitations(record.citations, transcriptMap, defaultTranscript);

  if (status === 'unknown' || !summary || !hasTranscriptCitation(citations, defaultTranscript.id)) {
    return fallback;
  }

  const strugglingMeds = Array.isArray(record.strugglingMeds)
    ? record.strugglingMeds
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const med = item as Record<string, unknown>;
          const medicationName =
            typeof med.medicationName === 'string'
              ? med.medicationName.trim()
              : typeof med.name === 'string'
                ? med.name.trim()
                : '';
          const reason = typeof med.reason === 'string' ? med.reason.trim() : '';
          const medCitations = normalizeCitations(med.citations, transcriptMap, defaultTranscript);
          if (!medicationName || !reason || !hasTranscriptCitation(medCitations, defaultTranscript.id)) {
            return null;
          }
          return { medicationName, reason, citations: medCitations };
        })
        .filter((item): item is MedicationIssue => Boolean(item))
        .slice(0, 8)
    : [];

  return {
    status,
    summary,
    lastDiscussedAt: toIso(record.lastDiscussedAt) || toIso(defaultTranscript.startedAt),
    citations,
    strugglingMeds: status === 'green' ? [] : strugglingMeds,
  };
}

function normalizeHighlights(
  value: unknown,
  transcriptMap: Map<string, TranscriptMessageView[]>,
  defaultTranscript: Transcript
): ConversationHighlight[] {
  if (!Array.isArray(value)) return [];
  const normalized: Array<ConversationHighlight | null> = value
    .map((item): ConversationHighlight | null => {
      if (!item || typeof item !== 'object') return null;
      const record = item as Record<string, unknown>;
      const title = typeof record.title === 'string' ? record.title.trim() : '';
      const summary = typeof record.summary === 'string' ? record.summary.trim() : '';
      const citations = normalizeCitations(record.citations, transcriptMap, defaultTranscript).filter(
        (citation): citation is TranscriptCitation =>
          citation.sourceType === 'transcript' && citation.transcriptId === defaultTranscript.id
      );
      if (!title || !summary || citations.length === 0) return null;
      const highlight: ConversationHighlight = {
        title,
        summary,
        citations,
      };
      if (record.highPriority === true) highlight.highPriority = true;
      return highlight;
    });
  return normalized.filter((item): item is ConversationHighlight => Boolean(item)).slice(0, 6);
}

/**
 * Care-team recommendation: short free text addressed to humans. Kept out of
 * the snapshot so nothing downstream (agendas, prompts) can pick it up — it is
 * persisted on the run row and rendered on the dashboard only.
 */
export function normalizeCareTeamRecommendation(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || /^(null|none|n\/a)$/i.test(text)) return null;
  return text.length > 600 ? `${text.slice(0, 597)}...` : text;
}

function deriveWeightSummary(patient: Patient, logs: WeightLog[], now = new Date()): WeightSummary {
  const latest = logs[0];
  const lastLoggedAt = toIso(latest?.loggedAt);
  const stale = lastLoggedAt
    ? now.getTime() - new Date(lastLoggedAt).getTime() > 5 * 24 * 60 * 60 * 1000
    : false;
  const citations: ChartCitation[] = [];

  if (latest) {
    citations.push({
      sourceType: 'chart',
      chartField: 'weight_logs.weight_lbs',
      label: 'Latest weight log',
      observedAt: lastLoggedAt || undefined,
    });
  }
  if (patient.baselineWeightLbs != null) {
    citations.push({
      sourceType: 'chart',
      chartField: 'patients.baseline_weight_lbs',
      label: 'Baseline weight',
      observedAt: toIso(patient.updatedAt) || undefined,
    });
  }

  return {
    lastWeightLbs: parseNumber(latest?.weightLbs),
    baselineWeightLbs: parseNumber(patient.baselineWeightLbs),
    lastLoggedAt,
    stale,
    citations,
  };
}

function renderPrompt(input: {
  patient: Patient;
  hfProfile: unknown;
  medications: Medication[];
  weightLogs: WeightLog[];
  priorSnapshot: unknown;
  sourceTranscript: Transcript;
  transcriptMessages: TranscriptMessageView[];
  escalations: Escalation[];
  triageDecisions: unknown[];
  careNotes: unknown[];
  memoryTopicStates: unknown[];
}): string {
  const caseContext = safeParseJson(input.patient.caseContext);
  return `You generate a concise clinician dashboard patient status JSON object.

Rules:
- Output JSON only.
- Use the current source transcript for new conversation-derived facts.
- Every conversation-derived item must include citations with transcriptId, messageIndex, and quote.
- Quote text must be copied exactly from the cited message.
- Chart-derived facts may use citations like {"sourceType":"chart","chartField":"patients.case_context"}.
- Medication status must be one of green, yellow, red, unknown.
- Green medication adherence requires an affirmative adherence statement in the source transcript.
- Yellow means accidental or rare missed doses.
- Red means repeated skipped doses, intent to skip/stop, or access barriers causing nonadherence.
- Unknown means the latest source transcript does not support a current adherence status.
- Symptoms must be grouped into baseline, elevated, improved, and unclear.
- Include dyspnea, edema, chest pain, dizziness, fatigue, cough/infection, sleep/orthopnea, confusion when supported, and any other relevant supported symptom.
- Phrases and SDOH should be very short clinician-facing phrases.
- Conversation highlights should be the important cited points from this source transcript only.
- careTeamRecommendation is an optional 1-3 sentence recommendation addressed to the care team about how to manage this patient going forward (e.g. "I recommend calling this patient more often because ..."), grounded in this call. Use null when this call gives no reason to change anything. It is advice for humans to review, never an instruction to the system.

Return this shape:
{
  "medicationAdherence": {
    "status": "green|yellow|red|unknown",
    "summary": "short phrase or empty string",
    "lastDiscussedAt": "ISO date if known",
    "citations": [{"sourceType":"transcript","transcriptId":"...","messageIndex":0,"quote":"..."}],
    "strugglingMeds": [{"medicationName":"...","reason":"...","citations":[...]}]
  },
  "phrases": [{"topic":"diet|activity|sleep|fluid|other","text":"short phrase","citations":[...]}],
  "symptoms": {
    "baseline": [{"symptom":"...","text":"short phrase","lastMentionedAt":"ISO date","citations":[...]}],
    "elevated": [],
    "improved": [],
    "unclear": []
  },
  "sdoh": [{"topic":"support|transport|financial|housing|health_literacy|preference|other","text":"short phrase","citations":[...]}],
  "conversationHighlights": [{"title":"short title","summary":"one sentence","highPriority":false,"citations":[...]}],
  "careTeamRecommendation": "1-3 sentence recommendation for the care team, or null"
}

Patient chart:
${JSON.stringify({
    id: input.patient.id,
    firstName: input.patient.firstName,
    lastName: input.patient.lastName,
    language: input.patient.language,
    diseasePhase: input.patient.diseasePhase,
    baselineWeightLbs: input.patient.baselineWeightLbs,
    dischargeDate: input.patient.dischargeDate,
    status: input.patient.status,
    caseContext,
    hfProfile: input.hfProfile,
    medications: input.medications,
    recentWeightLogs: input.weightLogs.slice(0, 10),
  }, null, 2)}

Prior completed snapshot, if any:
${JSON.stringify(input.priorSnapshot || null, null, 2)}

Source transcript:
${JSON.stringify({
    id: input.sourceTranscript.id,
    conversationId: input.sourceTranscript.conversationId,
    channel: input.sourceTranscript.channel,
    startedAt: input.sourceTranscript.startedAt,
    updatedAt: input.sourceTranscript.updatedAt,
    messages: input.transcriptMessages,
  }, null, 2)}

Transcript-linked escalation/tool context:
${JSON.stringify({
    escalations: input.escalations,
    triageDecisions: input.triageDecisions,
    careNotes: input.careNotes,
    memoryTopicStates: input.memoryTopicStates,
  }, null, 2)}`;
}

async function gatherInput(sourceTranscript: Transcript) {
  if (!sourceTranscript.patientId) {
    throw new Error(`Transcript has no patientId: ${sourceTranscript.id}`);
  }

  const patient = await patientRepository.findById(sourceTranscript.patientId);
  if (!patient) {
    throw new Error(`Patient not found for summary run: ${sourceTranscript.patientId}`);
  }

  const [
    hfProfile,
    medications,
    weightLogs,
    priorRun,
    escalations,
    triageDecisions,
    careNotes,
    memoryTopicStates,
    recentTranscripts,
  ] = await Promise.all([
    hfPatientProfileRepository.findByPatientId(sourceTranscript.patientId),
    medicationRepository.findByPatientId(sourceTranscript.patientId, true),
    weightLogRepository.findByPatientId(sourceTranscript.patientId, 20),
    patientStatusSummaryRepository.findLatestCompletedByPatientId(sourceTranscript.patientId),
    escalationRepository.findByTranscriptId(sourceTranscript.id),
    conversationAuditRepository.findTriageDecisionsByTranscriptId(sourceTranscript.id).catch(() => []),
    aiInteractionRepository.findCareNotesByPatientId(sourceTranscript.patientId).then((notes) => notes.slice(0, 5)),
    patientMemoryV2Repository.findTopicStatesByPatientId(sourceTranscript.patientId).catch(() => []),
    transcriptRepository.findByPatientId(sourceTranscript.patientId).then((items) => items.slice(0, 30)),
  ]);

  const transcriptsForValidation = recentTranscripts.some((item) => item.id === sourceTranscript.id)
    ? recentTranscripts
    : [sourceTranscript, ...recentTranscripts];

  return {
    patient,
    hfProfile,
    medications,
    weightLogs,
    priorSnapshot: priorRun?.snapshotJson || null,
    sourceTranscript,
    transcriptMessages: normalizeTranscript(sourceTranscript.messages),
    escalations,
    triageDecisions,
    careNotes,
    memoryTopicStates,
    transcriptMap: transcriptMapFrom(transcriptsForValidation),
  };
}

function validateModelResponse(
  parsed: ModelResponse,
  input: Awaited<ReturnType<typeof gatherInput>>
): { snapshot: PatientStatusSnapshot; highlights: ConversationHighlight[] } {
  const symptoms = parsed.symptoms && typeof parsed.symptoms === 'object'
    ? (parsed.symptoms as Record<string, unknown>)
    : {};

  const snapshot: PatientStatusSnapshot = {
    version: PATIENT_STATUS_SUMMARY_CONFIG_VERSION,
    generatedAt: new Date().toISOString(),
    sourceTranscriptId: input.sourceTranscript.id,
    conversationId: input.sourceTranscript.conversationId,
    channel: input.sourceTranscript.channel,
    sourceUpdatedAt: toIso(input.sourceTranscript.updatedAt) || new Date().toISOString(),
    weight: deriveWeightSummary(input.patient, input.weightLogs),
    medicationAdherence: normalizeMedicationAdherence(
      parsed.medicationAdherence,
      input.transcriptMap,
      input.sourceTranscript
    ),
    phrases: normalizeTextItems(parsed.phrases, input.transcriptMap, input.sourceTranscript),
    symptoms: {
      baseline: normalizeSymptomItems(symptoms.baseline, input.transcriptMap, input.sourceTranscript),
      elevated: normalizeSymptomItems(symptoms.elevated, input.transcriptMap, input.sourceTranscript),
      improved: normalizeSymptomItems(symptoms.improved, input.transcriptMap, input.sourceTranscript),
      unclear: normalizeSymptomItems(symptoms.unclear, input.transcriptMap, input.sourceTranscript),
    },
    sdoh: normalizeTextItems(parsed.sdoh, input.transcriptMap, input.sourceTranscript),
  };

  return {
    snapshot,
    highlights: normalizeHighlights(
      parsed.conversationHighlights,
      input.transcriptMap,
      input.sourceTranscript
    ),
  };
}

function isEligibleSourceTranscript(transcript: Transcript): boolean {
  if (!transcript.patientId) return false;
  if (transcript.channel === 'voice') return !transcript.createdByUserId;
  return transcript.channel === 'sms' && !transcript.createdByUserId;
}

export async function enqueuePatientStatusSummary(params: {
  transcriptId: string;
  patientId?: string | null;
  channel?: string | null;
  eligibleAt?: Date;
}): Promise<PatientStatusSummaryRun | null> {
  if (!isPatientStatusSummaryEnabled()) {
    logger.info('Patient status summary enqueue skipped; feature disabled', {
      transcriptId: params.transcriptId,
    });
    return null;
  }

  const transcript = await transcriptRepository.findById(params.transcriptId);
  if (!transcript) {
    throw new Error(`Cannot enqueue patient status summary; transcript not found: ${params.transcriptId}`);
  }
  if (!isEligibleSourceTranscript(transcript)) {
    logger.info('Patient status summary enqueue skipped; transcript is not an eligible source', {
      transcriptId: transcript.id,
      channel: transcript.channel,
      createdByUserId: transcript.createdByUserId,
    });
    return null;
  }

  return patientStatusSummaryRepository.enqueueRun({
    sourceTranscriptId: transcript.id,
    conversationId: transcript.conversationId,
    patientId: params.patientId ?? transcript.patientId ?? null,
    channel: params.channel ?? transcript.channel ?? null,
    eligibleAt: params.eligibleAt ?? new Date(),
    status: 'queued',
    configVersion: PATIENT_STATUS_SUMMARY_CONFIG_VERSION,
  });
}

export async function enqueueInactiveSmsPatientStatusSummaries(options: {
  limit?: number;
  now?: Date;
} = {}): Promise<number> {
  if (!isPatientStatusSummaryEnabled()) return 0;

  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - SMS_STATUS_SUMMARY_INACTIVITY_MS);
  const transcripts = await patientStatusSummaryRepository.findUnauditedInactiveRealSmsTranscripts(
    cutoff,
    options.limit ?? 25
  );

  let enqueued = 0;
  for (const transcript of transcripts) {
    if (!isEligibleSourceTranscript(transcript)) continue;
    await patientStatusSummaryRepository.enqueueRun({
      sourceTranscriptId: transcript.id,
      conversationId: transcript.conversationId,
      patientId: transcript.patientId ?? null,
      channel: transcript.channel ?? 'sms',
      eligibleAt: now,
      status: 'queued',
      configVersion: PATIENT_STATUS_SUMMARY_CONFIG_VERSION,
    } satisfies NewPatientStatusSummaryRun);
    enqueued++;
  }

  return enqueued;
}

export async function runPatientStatusSummary(
  run: PatientStatusSummaryRun
): Promise<{ highlightCount: number; phraseCount: number; symptomCount: number }> {
  if (!isPatientStatusSummaryEnabled()) {
    throw new Error('Patient status summaries are disabled');
  }
  if (!process.env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY is required for patient status summaries');
  }

  const sourceTranscript = await transcriptRepository.findById(run.sourceTranscriptId);
  if (!sourceTranscript) {
    throw new Error(`Source transcript not found for status summary run: ${run.sourceTranscriptId}`);
  }
  if (!isEligibleSourceTranscript(sourceTranscript)) {
    await patientStatusSummaryRepository.completeRun(run.id, {
      snapshotJson: null,
      conversationHighlightsJson: [],
      inputSummary: { skipped: true, reason: 'ineligible_transcript' },
      resultSummary: { skipped: true },
      model: null,
      configVersion: PATIENT_STATUS_SUMMARY_CONFIG_VERSION,
    });
    return { highlightCount: 0, phraseCount: 0, symptomCount: 0 };
  }

  const input = await gatherInput(sourceTranscript);
  const client = new OpenAIClient(process.env.OPENAI_API_KEY, PATIENT_STATUS_SUMMARY_MODEL);
  const response = await client.chat({
    feature: 'patient_status_summary',
    reasoningEffort: resolveLlmModel('patient_status_summary').reasoningEffort,
    usageContext: { transcriptId: run.sourceTranscriptId, patientId: run.patientId },
    messages: [{ role: 'user', content: renderPrompt(input) }],
    temperature: 0,
    maxTokens: 2200,
    response_format: { type: 'json_object' },
  });

  if (!response.message.content) {
    throw new Error('Patient status summary model returned empty response');
  }

  const parsed = extractJsonObject(response.message.content);
  const { snapshot, highlights } = validateModelResponse(parsed, input);
  const careTeamRecommendation = normalizeCareTeamRecommendation(parsed.careTeamRecommendation);
  const symptomCount =
    snapshot.symptoms.baseline.length +
    snapshot.symptoms.elevated.length +
    snapshot.symptoms.improved.length +
    snapshot.symptoms.unclear.length;

  await patientStatusSummaryRepository.completeRun(run.id, {
    snapshotJson: snapshot,
    conversationHighlightsJson: highlights,
    careTeamRecommendation,
    inputSummary: {
      messageCount: input.transcriptMessages.length,
      medicationCount: input.medications.length,
      weightLogCount: input.weightLogs.length,
      escalationCount: input.escalations.length,
      topicStateCount: input.memoryTopicStates.length,
    },
    resultSummary: {
      highlightCount: highlights.length,
      phraseCount: snapshot.phrases.length,
      symptomCount,
      sdohCount: snapshot.sdoh.length,
      medicationStatus: snapshot.medicationAdherence.status,
      hasCareTeamRecommendation: careTeamRecommendation != null,
    },
    model: response.model ?? client.model,
    configVersion: PATIENT_STATUS_SUMMARY_CONFIG_VERSION,
  });

  return { highlightCount: highlights.length, phraseCount: snapshot.phrases.length, symptomCount };
}

export async function processDuePatientStatusSummaries(options: {
  limit?: number;
  discoverSms?: boolean;
} = {}): Promise<{
  discoveredSms: number;
  processed: number;
  completed: number;
  failed: number;
  disabled: boolean;
}> {
  if (!isPatientStatusSummaryEnabled()) {
    return {
      discoveredSms: 0,
      processed: 0,
      completed: 0,
      failed: 0,
      disabled: true,
    };
  }

  const discoveredSms =
    options.discoverSms === false ? 0 : await enqueueInactiveSmsPatientStatusSummaries();
  const due = await patientStatusSummaryRepository.findDueQueued(options.limit ?? 5);
  let completed = 0;
  let failed = 0;

  for (const queuedRun of due) {
    const run = await patientStatusSummaryRepository.markRunRunning(queuedRun.id);
    if (!run) continue;

    try {
      await runPatientStatusSummary(run);
      completed++;
    } catch (error) {
      failed++;
      const message = error instanceof Error ? error.message : String(error);
      logger.error('Patient status summary failed', error as Error, {
        runId: run.id,
        sourceTranscriptId: run.sourceTranscriptId,
      });
      await patientStatusSummaryRepository.failRun(run.id, message, {
        stack: error instanceof Error ? error.stack : undefined,
      });
    }
  }

  return {
    discoveredSms,
    processed: due.length,
    completed,
    failed,
    disabled: false,
  };
}
