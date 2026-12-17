import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import { createLogger } from '../../common/src/logger';
import type {
  PatientConversationLoopPhase,
  PatientMemoryEvidenceRef,
  PatientMemoryImportance,
  PatientMemoryTopic,
  PatientMemoryType,
} from '../../common/src/types';
import { OpenAIClient } from '../../models/src/openai-client';
import type {
  AIInteraction,
  NewPatientConversationLoop,
  NewPatientMemoryEvent,
  NewPatientMemoryTopicState,
  PatientConversationLoop,
  PatientMemoryEvent,
  PatientMemoryTopicState,
  PatientMemoryV2Run,
  Transcript,
} from '../../storage/src/schema';
import { aiInteractionRepository } from '../../storage/src/repositories/ai-interaction-repository';
import { devPatientTestingRepository } from '../../storage/src/repositories/dev-patient-testing-repository';
import { hfPatientProfileRepository } from '../../storage/src/repositories/hf-patient-profile-repository';
import { medicationRepository } from '../../storage/src/repositories/medication-repository';
import { patientMemoryV2Repository } from '../../storage/src/repositories/patient-memory-v2-repository';
import {
  clinicalConcernRepository,
  type ClinicalConcernSeverity,
  type ClinicalConcernTrajectory,
} from '../../storage/src/repositories/clinical-concern-repository';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { transcriptRepository } from '../../storage/src/repositories/transcript-repository';
import { DEFAULT_PATIENT_TIMEZONE } from '../../storage/src/lib/local-time';
import { resolveLlmModel, type SentReasoningEffort } from '../../models/src/model-roles';

const logger = createLogger('patient-memory-v2');

/**
 * Render the patient's current wall-clock time and part of day for the voice
 * prompt. Voice prompts had no time-of-day signal, so Heather could ask about
 * bedtime/overnight actions in the middle of the day. Uses the patient timezone
 * (default America/New_York) and the dev-clock-aware `now`.
 */
export function formatPatientLocalClock(now: Date, timeZone: string = DEFAULT_PATIENT_TIMEZONE): {
  display: string;
  partOfDay: 'morning' | 'afternoon' | 'evening' | 'night';
} {
  const display = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(now);
  const hour = Number(
    new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: '2-digit' }).format(now)
  );
  const partOfDay =
    hour >= 5 && hour < 12
      ? 'morning'
      : hour >= 12 && hour < 17
        ? 'afternoon'
        : hour >= 17 && hour < 21
          ? 'evening'
          : 'night';
  return { display, partOfDay };
}

export const PATIENT_MEMORY_V2_CONFIG_VERSION = 'patient-memory-v2';
export const PATIENT_MEMORY_V2_MODEL =
  resolveLlmModel('patient_memory_v2').model;
const PATIENT_MEMORY_V2_REASONING_EFFORT = resolveLlmModel('patient_memory_v2').reasoningEffort;
export const SMS_MEMORY_V2_INACTIVITY_MS = 10 * 60 * 1000;

export const PATIENT_MEMORY_V2_TOPICS: PatientMemoryTopic[] = [
  'medications',
  'weight',
  'symptoms',
  'diet',
  'activity',
  'sdoh',
  'caregiver',
  'communication',
  'goals',
  'scheduling',
  'other',
];

const MEMORY_TYPES: PatientMemoryType[] = [
  'stable_context',
  'baseline',
  'behavioral_pattern',
  'barrier',
  'preference',
  'goal',
  'correction',
  'resolution',
];

const IMPORTANCE: PatientMemoryImportance[] = ['low', 'medium', 'high', 'critical'];
const PHASES: PatientConversationLoopPhase[] = [
  'assessment',
  'behavioral',
  'coaching',
  'wrap_up',
  'any_relevant',
];

type TranscriptMessageView = {
  index: number;
  role: string;
  content: string;
};

type ModelEvent = {
  topic: PatientMemoryTopic;
  memoryType: PatientMemoryType;
  summary: string;
  structuredValue?: Record<string, unknown> | null;
  importance?: PatientMemoryImportance;
  observedAt?: string;
  lastConfirmedAt?: string | null;
  expiresAt?: string | null;
  evidence: PatientMemoryEvidenceRef[];
  supersedesMemoryEventIds?: string[];
  relatedMemoryEventIds?: string[];
};

type ModelTopicState = {
  topic: PatientMemoryTopic;
  currentSummary: string;
  keyFacts?: Array<{ label: string; value: string; sourceMemoryEventIds?: string[] }>;
  currentBaselines?: string[];
  activeBarriers?: string[];
  preferences?: string[];
  relevantHistory?: string[];
  sourceMemoryEventIds?: string[];
};

type ModelLoop = {
  topic: PatientMemoryTopic;
  promptIntent: string;
  reason: string;
  cadence: NewPatientConversationLoop['cadence'];
  suggestedPhase?: PatientConversationLoopPhase;
  priority?: 'low' | 'medium' | 'high';
  dueAt?: string | null;
  expiresAt?: string | null;
  sourceMemoryEventIds?: string[];
};

type ModelConcernObservation = {
  canonicalKey: string;
  category: 'symptom' | 'weight' | 'medication' | 'functional' | 'other';
  title: string;
  trajectory: ClinicalConcernTrajectory;
  severity: ClinicalConcernSeverity;
  summary: string;
  baselineSummary?: string | null;
  observedAt?: string;
  structuredValue?: Record<string, unknown> | null;
  evidence: PatientMemoryEvidenceRef[];
};

type ModelResponse = {
  events?: ModelEvent[];
  topicStates?: ModelTopicState[];
  loops?: ModelLoop[];
  concernObservations?: ModelConcernObservation[];
  supersedeEventIds?: string[];
  resolveEventIds?: string[];
  closeLoopIds?: string[];
  addressedLoopIds?: string[];
};

export function isPatientMemoryV2Enabled(): boolean {
  return process.env.ENABLE_PATIENT_MEMORY_V2 !== 'false';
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
    .filter((message) => ['user', 'assistant'].includes(message.role) && message.content.trim());
}

/**
 * Case/whitespace-insensitive comparison form, shared with the escalation
 * live-evidence gate (does this quote actually appear in a live patient turn?).
 */
export function normalized(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function isCallbackLogisticsText(value: string): boolean {
  const text = normalized(value);
  return (
    /\b(call|called|calling|callback|call back|reconnect)\b/.test(text) &&
    /\b(two|2|few|couple|minute|minutes|later|back|good time|available|ready)\b/.test(text)
  );
}

function isRoutineSchedulingLoop(loop: { topic: PatientMemoryTopic; promptIntent: string; reason: string }): boolean {
  if (loop.topic !== 'scheduling') return false;
  const text = normalized(`${loop.promptIntent} ${loop.reason}`);
  return (
    /\b(ask|check|whether|if)\b/.test(text) &&
    /\b(scheduled|appointment|visit|follow-up|follow up|heart doctor|primary care|pcp)\b/.test(text)
  );
}

function isNonMemoryLoop(loop: { topic: PatientMemoryTopic; promptIntent: string; reason: string }): boolean {
  const text = `${loop.promptIntent} ${loop.reason}`;
  return isCallbackLogisticsText(text) || isRoutineSchedulingLoop(loop);
}

function isNoUpdateTopicState(state: ModelTopicState): boolean {
  const text = normalized(
    [
      state.currentSummary || '',
      ...(state.keyFacts || []).map((fact) => `${fact.label || ''} ${fact.value || ''}`),
    ].join(' ')
  );
  return /\b(no|not)\b.*\b(update|obtained|available|discussed)\b/.test(text);
}

function parseJsonObject(raw: string): ModelResponse {
  const trimmed = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  return JSON.parse(start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed) as ModelResponse;
}

function toDate(value: unknown, fallback: Date): Date {
  if (!value) return fallback;
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? fallback : date;
}

function sourceTextForEvidence(params: {
  evidence: PatientMemoryEvidenceRef;
  transcriptMessages?: TranscriptMessageView[];
  adminNote?: AIInteraction;
}): string | null {
  const { evidence, transcriptMessages, adminNote } = params;
  if (evidence.sourceType === 'admin_note') {
    return adminNote?.summary || null;
  }
  if (!transcriptMessages || !evidence.messageIndexes?.length) return null;
  return evidence.messageIndexes
    .map((index) => transcriptMessages.find((message) => message.index === index)?.content || '')
    .join('\n');
}

function evidenceQuoteExists(params: {
  evidence: PatientMemoryEvidenceRef;
  transcriptMessages?: TranscriptMessageView[];
  adminNote?: AIInteraction;
}): boolean {
  if (!params.evidence.quote?.trim()) return false;
  const text = sourceTextForEvidence(params);
  return !!text && normalized(text).includes(normalized(params.evidence.quote));
}

function validateEvidenceList(params: {
  evidence: unknown;
  transcript?: Transcript;
  transcriptMessages?: TranscriptMessageView[];
  adminNote?: AIInteraction;
}): PatientMemoryEvidenceRef[] {
  const list = Array.isArray(params.evidence) ? params.evidence : [];
  const refs: PatientMemoryEvidenceRef[] = [];

  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const sourceType = record.sourceType === 'admin_note' ? 'admin_note' : 'transcript';
    const quote = typeof record.quote === 'string' ? record.quote.trim() : '';
    const messageIndexes = Array.isArray(record.messageIndexes)
      ? record.messageIndexes
          .map((value) => (typeof value === 'number' ? value : Number.parseInt(String(value), 10)))
          .filter((value) => Number.isInteger(value) && value >= 0)
      : typeof record.messageIndex === 'number'
        ? [record.messageIndex]
        : [];
    const evidence: PatientMemoryEvidenceRef =
      sourceType === 'admin_note'
        ? {
            sourceType,
            adminNoteId: params.adminNote?.id || (typeof record.adminNoteId === 'string' ? record.adminNoteId : undefined),
            quote,
            observedAt: params.adminNote?.createdAt?.toISOString?.() || null,
          }
        : {
            sourceType,
            transcriptId: params.transcript?.id || (typeof record.transcriptId === 'string' ? record.transcriptId : undefined),
            messageIndexes,
            quote,
            observedAt: params.transcript?.startedAt?.toISOString?.() || null,
          };

    if (evidenceQuoteExists({ evidence, transcriptMessages: params.transcriptMessages, adminNote: params.adminNote })) {
      refs.push(evidence);
    }
  }

  return refs;
}

function normalizeModelEvents(params: {
  parsed: ModelResponse;
  run: PatientMemoryV2Run;
  now: Date;
  transcript?: Transcript;
  transcriptMessages?: TranscriptMessageView[];
  adminNote?: AIInteraction;
}): NewPatientMemoryEvent[] {
  const events = Array.isArray(params.parsed.events) ? params.parsed.events : [];
  const normalizedEvents: NewPatientMemoryEvent[] = [];

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    if (!PATIENT_MEMORY_V2_TOPICS.includes(event.topic)) continue;
    if (!MEMORY_TYPES.includes(event.memoryType)) continue;
    const summary = typeof event.summary === 'string' ? event.summary.trim() : '';
    if (!summary) continue;
    if (isCallbackLogisticsText(summary)) continue;

    const evidence = validateEvidenceList({
      evidence: event.evidence,
      transcript: params.transcript,
      transcriptMessages: params.transcriptMessages,
      adminNote: params.adminNote,
    });
    if (evidence.length === 0) continue;

    normalizedEvents.push({
      patientId: params.run.patientId,
      runId: params.run.id,
      source: params.run.source,
      topic: event.topic,
      memoryType: event.memoryType,
      status: 'active',
      summary,
      structuredValue: event.structuredValue ?? null,
      importance: event.importance && IMPORTANCE.includes(event.importance) ? event.importance : 'medium',
      observedAt: toDate(event.observedAt, params.now),
      lastConfirmedAt: event.lastConfirmedAt ? toDate(event.lastConfirmedAt, params.now) : null,
      expiresAt: event.expiresAt ? toDate(event.expiresAt, params.now) : null,
      sourceConversationId: params.transcript?.conversationId || params.run.conversationId || null,
      sourceTranscriptId: params.transcript?.id || null,
      sourceAdminNoteId: params.adminNote?.id || null,
      evidence,
      supersedesMemoryEventIds: Array.isArray(event.supersedesMemoryEventIds) ? event.supersedesMemoryEventIds : null,
      relatedMemoryEventIds: Array.isArray(event.relatedMemoryEventIds) ? event.relatedMemoryEventIds : null,
      createdBy: 'memory_extractor',
      createdAt: params.now,
      updatedAt: params.now,
    });
  }

  return normalizedEvents;
}

function renderPrompt(input: {
  patient: unknown;
  hfProfile: unknown;
  medications: unknown[];
  transcript?: Transcript;
  transcriptMessages?: TranscriptMessageView[];
  adminNote?: AIInteraction;
  existingEvents: PatientMemoryEvent[];
  topicStates: PatientMemoryTopicState[];
  activeLoops: PatientConversationLoop[];
  activeConcerns: Awaited<ReturnType<typeof clinicalConcernRepository.findActiveByPatientId>>;
  now: Date;
}): string {
  return `You extract long-term patient memory and conversation loops for Heather, an AI heart-failure care companion.

Rules:
- Output JSON only.
- Store only explicit information from the source transcript or admin note.
- Do not store uncertain guesses. If unsure, omit it.
- Memory is context, not escalation policy or chart truth.
- Open loops are separate task/agenda items, not memory. Clinical symptom follow-up belongs in concernObservations, never in a symptoms loop.
- Every event must cite evidence with a verbatim quote that appears in the source.
- Use concise, current-state wording. Keep older facts only as relevant history.

Return:
{
  "events": [{
    "topic": "medications|weight|symptoms|diet|activity|sdoh|caregiver|communication|goals|scheduling|other",
    "memoryType": "stable_context|baseline|behavioral_pattern|barrier|preference|goal|correction|resolution",
    "summary": "explicit reusable fact",
    "importance": "low|medium|high|critical",
    "observedAt": "ISO datetime",
    "expiresAt": "ISO datetime or null",
    "structuredValue": {},
    "supersedesMemoryEventIds": [],
    "relatedMemoryEventIds": [],
    "evidence": [{"sourceType":"transcript","messageIndexes":[0],"quote":"exact quote"}]
  }],
  "topicStates": [{
    "topic": "medications",
    "currentSummary": "derived current topic state",
    "keyFacts": [{"label":"Routine","value":"short value","sourceMemoryEventIds":[]}],
    "currentBaselines": [],
    "activeBarriers": [],
    "preferences": [],
    "relevantHistory": [],
    "sourceMemoryEventIds": []
  }],
  "loops": [{
    "topic": "medications",
    "promptIntent": "what Heather should ask/check",
    "reason": "why this should be revisited",
    "cadence": "next_conversation|every_conversation|next_relevant_topic|specific_date|until_resolved",
    "suggestedPhase": "assessment|behavioral|coaching|wrap_up|any_relevant",
    "priority": "low|medium|high",
    "dueAt": "ISO datetime or null",
    "expiresAt": "ISO datetime or null",
    "sourceMemoryEventIds": []
  }],
  "concernObservations": [{
    "canonicalKey": "ankle-swelling",
    "category": "symptom|weight|medication|functional|other",
    "title": "Ankle swelling",
    "trajectory": "new|worsening|unchanged|improving|resolved",
    "severity": "healthy|watch|urgent|emergency",
    "summary": "current patient-reported state",
    "baselineSummary": "usual baseline when explicitly known, or null",
    "observedAt": "ISO datetime",
    "structuredValue": {},
    "evidence": [{"sourceType":"transcript","messageIndexes":[0],"quote":"exact quote"}]
  }],
  "supersedeEventIds": [],
  "resolveEventIds": [],
  "closeLoopIds": [],
  "addressedLoopIds": []
}

What to store:
- Durable patient state and barriers that should make future conversations smoother.
- Stable or unchanged symptoms mentioned by the patient, including knee pain/swelling, edema, dyspnea, dizziness, fatigue, cough/infection, sleep/orthopnea, confusion, and any other symptom. If the patient says a symptom is unchanged or "about the same," store it as a symptoms baseline/currentBaseline rather than ignoring it.
- Weight-tracking access barriers. If the patient says they do not have a scale, the scale broke, they cannot weigh themselves, or they need to borrow/order/get a scale, store a weight barrier and create a weight loop to check scale access until resolved.
- Medication adherence corrections/resolutions. If an active medication loop is about a missed dose and the source says the patient has resumed taking meds carefully/as planned, create a resolution event and put that loop id in closeLoopIds or addressedLoopIds. Do not keep a special missed-dose loop open once explicitly resolved; regular medication check-ins are already part of the normal protocol.
- Use concernObservations for a clinical issue whose state should be followed longitudinally: symptoms, fluid/weight problems, medication effects, or functional decline. Reuse the existing concern's canonicalKey when it is the same issue. Record unchanged states because they establish baseline; record improving/resolved states so the timeline closes correctly.
- Prefer these canonical keys when applicable so realtime and post-call observations converge: edema, dyspnea, weight, chest-pain, dizziness-hypotension, fatigue-functional-decline, medication-adherence, medication-dosing. Use a concise stable key for other concerns.
- A concern is not automatically an escalation. Severity describes the observation; escalation policy remains deterministic elsewhere. Do not infer emergency severity without explicit supporting evidence.

What NOT to store:
- Do not store short-term call logistics as memory events, topic states, or loops: "call me back in two minutes," "is now a good time," "schedule a callback," "reconnect later," or similar.
- Do not create communication loops for checking whether now is a good time to talk.
- Do not create scheduling loops for routine protocol questions like whether the patient has a cardiology/PCP follow-up scheduled. Those are already handled by the conversation protocol.
- Do not create symptoms loops. Put symptoms and their baseline/trajectory in concernObservations; Heather checks active concerns directly.
- Do not create loops for the usual recurring checks (weight, meds, appointments) unless there is a patient-specific unresolved barrier, plan, or commitment beyond the normal protocol.
- Do not output topicStates that merely say "no update obtained" or "no update available." Omit unchanged topics unless carrying forward a real current state with sourceMemoryEventIds.

Current simulated time: ${input.now.toISOString()}
Patient/chart context:
${JSON.stringify({ patient: input.patient, hfProfile: input.hfProfile, medications: input.medications }, null, 2)}

Source:
${JSON.stringify(
  input.transcript
    ? {
        sourceType: 'transcript',
        transcriptId: input.transcript.id,
        conversationId: input.transcript.conversationId,
        channel: input.transcript.channel,
        startedAt: input.transcript.startedAt,
        updatedAt: input.transcript.updatedAt,
        messages: input.transcriptMessages,
      }
    : {
        sourceType: 'admin_note',
        adminNoteId: input.adminNote?.id,
        createdAt: input.adminNote?.createdAt,
        summary: input.adminNote?.summary,
      },
  null,
  2
)}

Existing memory events:
${JSON.stringify(input.existingEvents.slice(0, 120), null, 2)}

Current topic states:
${JSON.stringify(input.topicStates, null, 2)}

Active loops:
${JSON.stringify(input.activeLoops, null, 2)}

Active clinical concerns:
${JSON.stringify(input.activeConcerns, null, 2)}`;
}

async function gatherInput(
  run: PatientMemoryV2Run,
  options: { useDevPatientClock?: boolean } = {}
) {
  const patient = await patientRepository.findById(run.patientId);
  if (!patient) throw new Error(`Patient not found for memory run: ${run.patientId}`);

  const [hfProfile, medications, existingEvents, topicStates, activeConcerns] = await Promise.all([
    hfPatientProfileRepository.findByPatientId(run.patientId),
    medicationRepository.findByPatientId(run.patientId, true),
    patientMemoryV2Repository.findEventsByPatientId(run.patientId, 160),
    patientMemoryV2Repository.findTopicStatesByPatientId(run.patientId),
    clinicalConcernRepository.findActiveByPatientId(run.patientId),
  ]);

  const now = await devPatientTestingRepository.nowForPatient(run.patientId, {
    useDevOverride: options.useDevPatientClock === true,
  });
  const activeLoops = await patientMemoryV2Repository.findActiveLoops(run.patientId, now);
  const transcript = run.sourceTranscriptId ? await transcriptRepository.findById(run.sourceTranscriptId) : undefined;
  const adminNote = run.sourceAdminNoteId ? await aiInteractionRepository.findById(run.sourceAdminNoteId) : undefined;
  const transcriptMessages = transcript ? normalizeTranscript(transcript.messages) : undefined;

  if (!transcript && !adminNote) {
    throw new Error(`Memory run ${run.id} has no source transcript/admin note`);
  }

  return {
    patient,
    hfProfile,
    medications,
    existingEvents,
    topicStates,
    activeLoops,
    activeConcerns,
    transcript,
    transcriptMessages,
    adminNote,
    now,
  };
}

function normalizeTopicStates(params: {
  parsed: ModelResponse;
  patientId: string;
  insertedEvents: PatientMemoryEvent[];
  existingEvents: PatientMemoryEvent[];
  model: string;
  now: Date;
}): NewPatientMemoryTopicState[] {
  const states = Array.isArray(params.parsed.topicStates) ? params.parsed.topicStates : [];
  const normalizedStates: NewPatientMemoryTopicState[] = [];

  for (const state of states) {
    if (!PATIENT_MEMORY_V2_TOPICS.includes(state.topic)) continue;
    const currentSummary = typeof state.currentSummary === 'string' ? state.currentSummary.trim() : '';
    if (!currentSummary) continue;
    const modelSourceMemoryEventIds = Array.isArray(state.sourceMemoryEventIds)
      ? state.sourceMemoryEventIds.filter((id): id is string => typeof id === 'string')
      : [];
    const fallbackSourceMemoryEventIds = params.insertedEvents
      .filter((event) => event.topic === state.topic)
      .map((event) => event.id);
    const sourceMemoryEventIds =
      modelSourceMemoryEventIds.length > 0 ? modelSourceMemoryEventIds : fallbackSourceMemoryEventIds;
    if (sourceMemoryEventIds.length === 0 && isNoUpdateTopicState(state)) continue;

    normalizedStates.push({
      patientId: params.patientId,
      topic: state.topic,
      currentSummary,
      keyFacts: Array.isArray(state.keyFacts)
        ? state.keyFacts
            .filter((fact) => fact && typeof fact.label === 'string' && typeof fact.value === 'string')
            .map((fact) => ({
              label: fact.label,
              value: fact.value,
              sourceMemoryEventIds: (() => {
                const ids = fact.sourceMemoryEventIds?.filter((id) => typeof id === 'string') || [];
                return ids.length > 0 ? ids : sourceMemoryEventIds.slice(0, 3);
              })(),
            }))
            .slice(0, 8)
        : [],
      currentBaselines: Array.isArray(state.currentBaselines) ? state.currentBaselines.filter((v): v is string => typeof v === 'string') : [],
      activeBarriers: Array.isArray(state.activeBarriers) ? state.activeBarriers.filter((v): v is string => typeof v === 'string') : [],
      preferences: Array.isArray(state.preferences) ? state.preferences.filter((v): v is string => typeof v === 'string') : [],
      relevantHistory: Array.isArray(state.relevantHistory) ? state.relevantHistory.filter((v): v is string => typeof v === 'string') : [],
      sourceMemoryEventIds,
      generatedByModel: params.model,
      createdAt: params.now,
      updatedAt: params.now,
    });
  }

  return normalizedStates;
}

function normalizeLoops(params: {
  parsed: ModelResponse;
  patientId: string;
  transcript?: Transcript;
  adminNote?: AIInteraction;
  now: Date;
}): NewPatientConversationLoop[] {
  const loops = Array.isArray(params.parsed.loops) ? params.parsed.loops : [];
  return loops
    // Symptom follow-up belongs to longitudinal clinical concerns. Keeping a
    // second symptom loop would make Heather ask twice and let the states drift.
    .filter((loop) => loop && loop.topic !== 'symptoms' && PATIENT_MEMORY_V2_TOPICS.includes(loop.topic))
    .map((loop) => ({
      patientId: params.patientId,
      topic: loop.topic,
      status: 'open' as const,
      promptIntent: String(loop.promptIntent || '').trim(),
      reason: String(loop.reason || '').trim(),
      cadence: loop.cadence || 'next_relevant_topic',
      suggestedPhase: loop.suggestedPhase && PHASES.includes(loop.suggestedPhase) ? loop.suggestedPhase : 'any_relevant',
      priority: loop.priority || 'medium',
      dueAt: loop.dueAt ? toDate(loop.dueAt, params.now) : null,
      expiresAt: loop.expiresAt ? toDate(loop.expiresAt, params.now) : null,
      sourceMemoryEventIds: Array.isArray(loop.sourceMemoryEventIds) ? loop.sourceMemoryEventIds : null,
      sourceTranscriptId: params.transcript?.id || null,
      sourceAdminNoteId: params.adminNote?.id || null,
      createdAt: params.now,
      updatedAt: params.now,
    }))
    .filter((loop) => loop.promptIntent && loop.reason)
    .filter((loop) => !isNonMemoryLoop(loop));
}

async function saveConcernObservations(params: {
  parsed: ModelResponse;
  run: PatientMemoryV2Run;
  now: Date;
  transcript?: Transcript;
  transcriptMessages?: TranscriptMessageView[];
  adminNote?: AIInteraction;
}): Promise<number> {
  const observations = Array.isArray(params.parsed.concernObservations)
    ? params.parsed.concernObservations
    : [];
  let saved = 0;

  for (const observation of observations) {
    if (!observation || typeof observation !== 'object') continue;
    if (!['symptom', 'weight', 'medication', 'functional', 'other'].includes(observation.category)) continue;
    if (!['new', 'worsening', 'unchanged', 'improving', 'resolved'].includes(observation.trajectory)) continue;
    if (!['healthy', 'watch', 'urgent', 'emergency'].includes(observation.severity)) continue;
    const canonicalKey = String(observation.canonicalKey || '').trim();
    const title = String(observation.title || '').trim();
    const summary = String(observation.summary || '').trim();
    if (!canonicalKey || !title || !summary) continue;

    const evidence = validateEvidenceList({
      evidence: observation.evidence,
      transcript: params.transcript,
      transcriptMessages: params.transcriptMessages,
      adminNote: params.adminNote,
    });
    if (evidence.length === 0) continue;

    await clinicalConcernRepository.recordObservation({
      patientId: params.run.patientId,
      canonicalKey,
      category: observation.category,
      title,
      trajectory: observation.trajectory,
      severity: observation.severity,
      summary,
      baselineSummary:
        typeof observation.baselineSummary === 'string' ? observation.baselineSummary.trim() : null,
      observedAt: toDate(observation.observedAt, params.now),
      source: params.transcript
        ? params.transcript.channel === 'sms'
          ? 'sms_extractor'
          : 'post_call_extractor'
        : 'admin_note',
      createdBy: 'patient_memory_v2',
      transcriptId: params.transcript?.id || null,
      evidence,
      structuredValue: observation.structuredValue ?? null,
    });
    saved++;
  }

  return saved;
}

function isEligibleTranscript(transcript: Transcript): boolean {
  if (!transcript.patientId || transcript.createdByUserId) return false;
  return transcript.channel === 'voice' || transcript.channel === 'sms';
}

export async function enqueuePatientMemoryV2(params: {
  transcriptId?: string;
  adminNoteId?: string;
  eligibleAt?: Date;
}): Promise<PatientMemoryV2Run | null> {
  if (!isPatientMemoryV2Enabled()) return null;

  if (params.transcriptId) {
    const transcript = await transcriptRepository.findById(params.transcriptId);
    if (!transcript || !isEligibleTranscript(transcript)) return null;
    return patientMemoryV2Repository.enqueueRun({
      patientId: transcript.patientId!,
      source: transcript.channel === 'voice' ? 'voice_conversation' : 'sms_conversation',
      sourceTranscriptId: transcript.id,
      conversationId: transcript.conversationId,
      eligibleAt: params.eligibleAt || new Date(),
      status: 'queued',
      configVersion: PATIENT_MEMORY_V2_CONFIG_VERSION,
    });
  }

  if (params.adminNoteId) {
    const note = await aiInteractionRepository.findById(params.adminNoteId);
    if (!note?.summary) return null;
    return patientMemoryV2Repository.enqueueRun({
      patientId: note.patientId,
      source: 'admin_note',
      sourceAdminNoteId: note.id,
      eligibleAt: params.eligibleAt || new Date(),
      status: 'queued',
      configVersion: PATIENT_MEMORY_V2_CONFIG_VERSION,
    });
  }

  return null;
}

export async function processPatientMemoryV2ForTranscript(
  transcriptId: string,
  options: { useDevPatientClock?: boolean } = {}
): Promise<PatientMemoryV2Run> {
  let enqueued = await enqueuePatientMemoryV2({ transcriptId });
  if (!enqueued) {
    throw new Error('Patient Memory V2 is disabled or the transcript is not eligible');
  }
  if (enqueued.status === 'completed') return enqueued;
  if (enqueued.status === 'failed') {
    logger.warn('Retrying failed patient memory extraction', {
      runId: enqueued.id,
      transcriptId,
      previousError: enqueued.errorMessage,
    });
    enqueued = (await patientMemoryV2Repository.retryFailedRun(enqueued.id))
      || await patientMemoryV2Repository.findRunByTranscriptId(transcriptId)
      || null;
    if (!enqueued || enqueued.status === 'failed') {
      throw new Error('Patient memory extraction could not be queued for retry');
    }
  }

  const claimed = await patientMemoryV2Repository.markRunRunning(enqueued.id);
  if (claimed) {
    try {
      await runPatientMemoryV2(claimed, options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await patientMemoryV2Repository.failRun(claimed.id, message, {
        stack: error instanceof Error ? error.stack : undefined,
      });
      throw error;
    }
  }

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const current = await patientMemoryV2Repository.findRunByTranscriptId(transcriptId);
    if (current?.status === 'completed') return current;
    if (current?.status === 'failed') {
      throw new Error(current.errorMessage || 'Patient memory extraction failed');
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  throw new Error('Patient memory extraction is still running; try processing again shortly');
}

/**
 * Non-blocking counterpart of {@link processPatientMemoryV2ForTranscript}: it
 * enqueues (or retries) the run, kicks off extraction in the background, and
 * returns immediately with the current run so the caller does not hang on the
 * LLM call. Callers observe completion by polling the run status (e.g. via
 * {@link patientMemoryV2Repository.findRunByTranscriptId}) or by calling this
 * again — it is idempotent: an already-running run is not re-claimed, and a
 * completed run is returned as-is. Runs on the persistent API process; the
 * background scheduler also finishes any run left queued.
 */
export async function startPatientMemoryV2ForTranscript(
  transcriptId: string,
  options: { useDevPatientClock?: boolean } = {}
): Promise<PatientMemoryV2Run> {
  let enqueued = await enqueuePatientMemoryV2({ transcriptId });
  if (!enqueued) {
    throw new Error('Patient Memory V2 is disabled or the transcript is not eligible');
  }
  if (enqueued.status === 'completed') return enqueued;
  if (enqueued.status === 'failed') {
    logger.warn('Retrying failed patient memory extraction', {
      runId: enqueued.id,
      transcriptId,
      previousError: enqueued.errorMessage,
    });
    enqueued = (await patientMemoryV2Repository.retryFailedRun(enqueued.id))
      || await patientMemoryV2Repository.findRunByTranscriptId(transcriptId)
      || null;
    if (!enqueued || enqueued.status === 'failed') {
      throw new Error('Patient memory extraction could not be queued for retry');
    }
  }

  const claimed = await patientMemoryV2Repository.markRunRunning(enqueued.id);
  if (claimed) {
    // Fire-and-forget: the caller returns now; extraction completes in the
    // background and flips the run to completed/failed for the next poll.
    void runPatientMemoryV2(claimed, options).catch(async (error) => {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('Background patient memory extraction failed', error as Error, {
        runId: claimed.id,
        transcriptId,
      });
      await patientMemoryV2Repository
        .failRun(claimed.id, message, {
          stack: error instanceof Error ? error.stack : undefined,
        })
        .catch(() => {});
    });
    return claimed;
  }

  // Another worker already claimed or finished it; report the current state.
  return (await patientMemoryV2Repository.findRunByTranscriptId(transcriptId)) ?? enqueued;
}

export async function enqueueInactiveSmsPatientMemoryV2(options: { limit?: number; now?: Date } = {}): Promise<number> {
  if (!isPatientMemoryV2Enabled()) return 0;
  const now = options.now || new Date();
  const cutoff = new Date(now.getTime() - SMS_MEMORY_V2_INACTIVITY_MS);
  const transcripts = await patientMemoryV2Repository.findInactiveSmsTranscriptsWithoutRuns(cutoff, options.limit || 25);
  let count = 0;
  for (const transcript of transcripts) {
    const enqueued = await enqueuePatientMemoryV2({ transcriptId: transcript.id, eligibleAt: now });
    if (enqueued) count++;
  }
  return count;
}

export async function runPatientMemoryV2(
  run: PatientMemoryV2Run,
  options: { useDevPatientClock?: boolean } = {}
): Promise<{ eventCount: number; loopCount: number; topicCount: number; concernObservationCount: number }> {
  if (!isPatientMemoryV2Enabled()) throw new Error('Patient Memory V2 is disabled');
  if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is required for Patient Memory V2');

  const input = await gatherInput(run, options);
  const client = new OpenAIClient(process.env.OPENAI_API_KEY, PATIENT_MEMORY_V2_MODEL);
  const request = (reasoningEffort: SentReasoningEffort | undefined) => client.chat({
    feature: 'patient_memory_v2',
    usageContext: { transcriptId: run.sourceTranscriptId, patientId: run.patientId },
    messages: [{ role: 'user', content: renderPrompt(input) }],
    temperature: 0,
    maxTokens: 3200,
    response_format: { type: 'json_object' },
    reasoningEffort,
  });
  let response = await request(PATIENT_MEMORY_V2_REASONING_EFFORT);

  if (!response.message.content && response.finishReason === 'length' && !response.diagnostics?.refusal) {
    logger.warn('Retrying patient memory extraction without reasoning after exhausted completion budget', {
      runId: run.id,
      patientId: run.patientId,
      sourceTranscriptId: run.sourceTranscriptId,
      sourceAdminNoteId: run.sourceAdminNoteId,
      model: response.model ?? client.model,
      initialRequestId: response.diagnostics?.requestId,
      initialResponseId: response.diagnostics?.responseId,
      initialProviderRequestId: response.diagnostics?.providerRequestId,
      initialTotalTokens: response.usage?.totalTokens,
    });
    response = await request('none');
  }

  if (!response.message.content) throw new Error('Patient Memory V2 model returned empty response');

  const parsed = parseJsonObject(response.message.content);
  const events = normalizeModelEvents({
    parsed,
    run,
    now: input.now,
    transcript: input.transcript,
    transcriptMessages: input.transcriptMessages,
    adminNote: input.adminNote,
  });
  if (Array.isArray(parsed.supersedeEventIds)) {
    await patientMemoryV2Repository.updateEventStatuses(parsed.supersedeEventIds, 'superseded');
  }
  if (Array.isArray(parsed.resolveEventIds)) {
    await patientMemoryV2Repository.updateEventStatuses(parsed.resolveEventIds, 'resolved');
  }
  const loopAddressOptions = {
    addressedAt: input.now,
    conversationId: input.transcript?.conversationId || run.conversationId || null,
  };
  if (Array.isArray(parsed.closeLoopIds)) {
    await patientMemoryV2Repository.updateLoopStatuses(parsed.closeLoopIds, 'closed', loopAddressOptions);
  }
  if (Array.isArray(parsed.addressedLoopIds)) {
    await patientMemoryV2Repository.updateLoopStatuses(parsed.addressedLoopIds, 'addressed', loopAddressOptions);
  }

  const insertedEvents = await patientMemoryV2Repository.insertEvents(events);
  const topicStates = normalizeTopicStates({
    parsed,
    patientId: run.patientId,
    insertedEvents,
    existingEvents: input.existingEvents,
    model: response.model ?? client.model,
    now: input.now,
  });
  const savedTopicStates = await patientMemoryV2Repository.upsertTopicStates(topicStates);
  const loops = await patientMemoryV2Repository.upsertLoops(
    normalizeLoops({
      parsed,
      patientId: run.patientId,
      transcript: input.transcript,
      adminNote: input.adminNote,
      now: input.now,
    })
  );
  const concernObservationCount = await saveConcernObservations({
    parsed,
    run,
    now: input.now,
    transcript: input.transcript,
    transcriptMessages: input.transcriptMessages,
    adminNote: input.adminNote,
  });

  await patientMemoryV2Repository.completeRun(run.id, {
    model: response.model ?? client.model,
    inputSummary: {
      sourceTranscriptId: input.transcript?.id || null,
      sourceAdminNoteId: input.adminNote?.id || null,
      messageCount: input.transcriptMessages?.length || 0,
      existingEventCount: input.existingEvents.length,
      activeLoopCount: input.activeLoops.length,
      activeConcernCount: input.activeConcerns.length,
    },
    resultSummary: {
      eventCount: insertedEvents.length,
      topicCount: savedTopicStates.length,
      loopCount: loops.length,
      concernObservationCount,
    },
  });

  return {
    eventCount: insertedEvents.length,
    topicCount: savedTopicStates.length,
    loopCount: loops.length,
    concernObservationCount,
  };
}

export async function processDuePatientMemoryV2(options: {
  limit?: number;
  discoverSms?: boolean;
  useDevPatientClock?: boolean;
} = {}): Promise<{ discoveredSms: number; processed: number; completed: number; failed: number; disabled: boolean }> {
  if (!isPatientMemoryV2Enabled()) {
    return { discoveredSms: 0, processed: 0, completed: 0, failed: 0, disabled: true };
  }
  const discoveredSms = options.discoverSms === false ? 0 : await enqueueInactiveSmsPatientMemoryV2();
  const due = await patientMemoryV2Repository.findDueQueued(options.limit || 5);
  let completed = 0;
  let failed = 0;

  for (const queued of due) {
    const run = await patientMemoryV2Repository.markRunRunning(queued.id);
    if (!run) continue;
    try {
      await runPatientMemoryV2(run, options);
      completed++;
    } catch (error) {
      failed++;
      const message = error instanceof Error ? error.message : String(error);
      logger.error('Patient Memory V2 run failed', error as Error, { runId: run.id });
      await patientMemoryV2Repository.failRun(run.id, message, {
        stack: error instanceof Error ? error.stack : undefined,
      });
    }
  }

  return { discoveredSms, processed: due.length, completed, failed, disabled: false };
}

/**
 * How far back a clinical concern stays on the live-call agenda. Mirrors
 * LOOKBACK_DAYS in open-escalations-block.ts. Concerns never expired before
 * 2026-08-20, which is how an Aug 13 test probe haunted every later call.
 */
export const CONCERN_AGENDA_LOOKBACK_DAYS = 45;

export async function buildPatientMemoryAgenda(
  patientId: string,
  options: { useDevPatientClock?: boolean } = {}
): Promise<{
  now: string;
  criticalContext: string;
  availableTopics: PatientMemoryTopic[];
  loops: PatientConversationLoop[];
  concerns: Awaited<ReturnType<typeof clinicalConcernRepository.findActiveByPatientId>>;
}> {
  const now = await devPatientTestingRepository.nowForPatient(patientId, {
    useDevOverride: options.useDevPatientClock === true,
  });
  const [states, loops, concerns] = await Promise.all([
    patientMemoryV2Repository.findTopicStatesByPatientId(patientId),
    patientMemoryV2Repository.findActiveLoops(patientId, now),
    clinicalConcernRepository.findActiveByPatientId(patientId),
  ]);
  const availableTopics = states.map((state) => state.topic);
  const criticalLines = states.flatMap((state) => [
    ...state.currentBaselines.slice(0, 2).map((item) => `- ${state.topic} baseline: ${item}`),
    ...state.activeBarriers.slice(0, 2).map((item) => `- ${state.topic} barrier: ${item}`),
    ...state.preferences.slice(0, 2).map((item) => `- ${state.topic} preference: ${item}`),
  ]);
  const dueLoops = loops
    .filter((loop) => loop.topic !== 'symptoms')
    .sort((a, b) => {
      const priorityRank = { high: 0, medium: 1, low: 2 } as const;
      const priorityDelta =
        priorityRank[a.priority as keyof typeof priorityRank] -
        priorityRank[b.priority as keyof typeof priorityRank];
      if (priorityDelta !== 0) return priorityDelta;
      return (a.dueAt?.getTime?.() || 0) - (b.dueAt?.getTime?.() || 0);
    })
    .slice(0, 5)
    .map(
      (loop) =>
        `- open loop (${loop.priority}, ${loop.suggestedPhase}): ${loop.topic} - ${loop.promptIntent}`
    );
  // Concerns render as PRIOR, dated observations — never as live facts. The
  // Aug 19 false-911 call traced to a line reading `active concern (emergency,
  // active): Chest Pain … Patient said: "…crushing chest pain…"` with no date,
  // sourced from an Aug 18 test probe. Quote text is stripped, the line is
  // dated and aged, 'emergency-referral-911' bookkeeping is excluded, and
  // anything older than the lookback drops off the agenda entirely.
  const concernCutoff = now.getTime() - CONCERN_AGENDA_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  const concernLines = concerns
    .filter((concern) => concern.canonicalKey !== 'emergency-referral-911')
    .filter((concern) => new Date(concern.lastObservedAt).getTime() >= concernCutoff)
    .slice(0, 8)
    .map((concern) => {
      const lastObserved = new Date(concern.lastObservedAt);
      const dayKey = lastObserved.toISOString().slice(0, 10);
      const ageDays = Math.max(
        0,
        Math.floor((now.getTime() - lastObserved.getTime()) / (24 * 60 * 60 * 1000))
      );
      const summary = (concern.currentSummary || '')
        .replace(/patient said:\s*"[^"]*"/gi, '')
        .replace(/patient said:\s*'[^']*'/gi, '')
        .replace(/patient said:.*$/gim, '')
        .replace(/\s+/g, ' ')
        .trim();
      const baseline = concern.baselineSummary ? ` Baseline: ${concern.baselineSummary}` : '';
      return `- PRIOR concern (last observed ${dayKey}, ${ageDays} day(s) ago; severity then: ${concern.currentSeverity}; status ${concern.status}): ${concern.title} - ${summary}.${baseline} Not reported on this call; ask, do not assume.`;
    });
  return {
    now: now.toISOString(),
    criticalContext: [
      '=== PATIENT MEMORY, CLINICAL CONCERNS, AND OPEN LOOPS ===',
      (() => {
        const { display, partOfDay } = formatPatientLocalClock(now);
        return `Current local time for the patient: ${display} (${partOfDay}).`;
      })(),
      'Reason about the time of day: do not ask about bedtime, overnight, or end-of-day actions (e.g. whether they took a bedtime/nighttime medication, or how they slept last night) as if the day is over unless it is actually evening or night. Frame medication and daily-activity questions around what is plausible at the current time.',
      'Use memory as prior-conversation/admin-note context, not chart truth or escalation policy.',
      'Clinical concerns below are PRIOR observations and follow-up agenda items. At the symptoms step ask about each one BY NAME, as an open question about now ("last time you mentioned some swelling in your ankle — how has that been since?"). Naming it is not assuming it: never state it as a current fact, never tell the patient they said it today, and an answer about one concern applies only to that concern. For a concern whose severity was emergency more than 48 hours ago, ask once whether it came back; if they say no, move on. Escalate only on what the patient reports on THIS call.',
      ...criticalLines.slice(0, 12),
      ...concernLines,
      ...dueLoops,
      `Available memory topics: ${availableTopics.join(', ') || 'none'}`,
    ].join('\n'),
    availableTopics,
    loops,
    concerns,
  };
}

export function getPatientMemoryTopicTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'get_patient_memory_topic',
      description:
        'Retrieve explicit memory from previous patient conversations/admin notes for one topic. Use it before or while discussing that topic. Do not treat memory as chart truth, clinical instruction, or escalation policy.',
      parameters: {
        type: 'object',
        properties: {
          topic: {
            type: 'string',
            enum: PATIENT_MEMORY_V2_TOPICS,
            description: 'The patient memory topic to retrieve.',
          },
          includeHistory: {
            type: 'boolean',
            description: 'Include relevant historical context as well as current state.',
          },
        },
        required: ['topic'],
      },
    },
  };
}

export async function getPatientMemoryTopicToolResult(
  patientId: string,
  topic: PatientMemoryTopic,
  includeHistory = true,
  options: { useDevPatientClock?: boolean } = {}
): Promise<{
  topic: PatientMemoryTopic;
  currentSummary: string;
  currentFacts: Array<{ label: string; value: string }>;
  baselines: string[];
  barriers: string[];
  preferences: string[];
  relevantHistory: string[];
  activeLoops: Array<{ id: string; promptIntent: string; reason: string; suggestedPhase: string; priority: string }>;
  citations: PatientMemoryEvidenceRef[];
}> {
  const now = await devPatientTestingRepository.nowForPatient(patientId, {
    useDevOverride: options.useDevPatientClock === true,
  });
  const [state, events, loops] = await Promise.all([
    patientMemoryV2Repository.findTopicState(patientId, topic),
    patientMemoryV2Repository.findActiveEventsByPatientId(patientId),
    patientMemoryV2Repository.findActiveLoops(patientId, now),
  ]);
  const topicEvents = events.filter((event) => event.topic === topic);
  return {
    topic,
    currentSummary: state?.currentSummary || `No explicit memory is available yet for ${topic}.`,
    currentFacts: (state?.keyFacts || []).map((fact) => ({ label: fact.label, value: fact.value })),
    baselines: state?.currentBaselines || [],
    barriers: state?.activeBarriers || [],
    preferences: state?.preferences || [],
    relevantHistory: includeHistory ? state?.relevantHistory || [] : [],
    activeLoops: loops
      .filter((loop) => loop.topic === topic)
      .map((loop) => ({
        id: loop.id,
        promptIntent: loop.promptIntent,
        reason: loop.reason,
        suggestedPhase: loop.suggestedPhase,
        priority: loop.priority,
      })),
    citations: topicEvents.flatMap((event) => event.evidence || []).slice(0, 12),
  };
}
