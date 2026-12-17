/**
 * Loads one organization + patient group + week for the weekly investigator
 * report through repositories, and hands plain rows to the pure builder in
 * investigator-report.ts. Every query is filtered to ONE organization; patients
 * whose row does not carry that organization id are dropped again here
 * (defense in depth), so no investigator can receive another site's patient.
 *
 * Also gathers the per-patient summary inputs (care notes, call notes,
 * escalation reasons, texts). Those carry PHI: they live in memory for the
 * pass only, go to the summarizer, and are never stored or logged.
 */

import type { Escalation, Patient } from '../../../../packages/storage/src/db';
import { callRecordRepository } from '../../../../packages/storage/src/repositories/call-record-repository';
import { streamingSessionRepository } from '../../../../packages/storage/src/repositories/streaming-session-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { aiInteractionRepository } from '../../../../packages/storage/src/repositories/ai-interaction-repository';
import { patientCallSummaryRepository } from '../../../../packages/storage/src/repositories/patient-call-summary-repository';
import { buildPatientCallHistory } from '../lib/call-history';
import { isEdPatientRecord } from '../lib/ed-discharge-context';
import { initialsOf } from './heather-activity';
import { redactForModel } from './investigator-summary';
import {
  buildInvestigatorReport,
  reportWeekStartingAt,
  weekTotals,
  type BuildInvestigatorReportInput,
  type InvestigatorReport,
  type ReportCallInput,
  type ReportEscalationInput,
  type ReportGroup,
  type ReportPatientInput,
  type ReportTextInput,
  type ReportWeek,
  type SummaryInput,
} from './investigator-report';

/**
 * Call records and sessions are read with a small margin on both sides so a
 * call whose record and session straddle midnight on Sunday are still merged
 * into one entry; the builder then keeps entries that STARTED in the week.
 */
const CALL_MERGE_MARGIN_MS = 10 * 60 * 1000;

/** Patient texts handed to the summarizer only when there is no care note (plan Wave 3). */
const MAX_TEXT_CHARS_FOR_SUMMARY = 4000;

interface ChatMessage {
  role?: unknown;
  content?: unknown;
}

function textOf(message: ChatMessage): string | null {
  return typeof message.content === 'string' && message.content.trim() ? message.content : null;
}

/** Patient / Heather message counts in a stored OpenAI-format transcript. */
export function countTranscriptMessages(messages: unknown): {
  patientMessages: number;
  heatherMessages: number;
  firstFromPatient: boolean;
  patientTexts: string[];
} {
  const list = Array.isArray(messages) ? (messages as ChatMessage[]) : [];
  let patientMessages = 0;
  let heatherMessages = 0;
  let first: 'patient' | 'heather' | null = null;
  const patientTexts: string[] = [];
  for (const m of list) {
    const text = textOf(m);
    if (!text) continue;
    if (m.role === 'user') {
      patientMessages += 1;
      patientTexts.push(text);
      first ??= 'patient';
    } else if (m.role === 'assistant') {
      heatherMessages += 1;
      first ??= 'heather';
    }
  }
  return { patientMessages, heatherMessages, firstFromPatient: first === 'patient', patientTexts };
}

/**
 * Escalation reasons are free text written on the call. Before they enter the
 * snapshot (and the e-mail) the patient's name tokens, any phone number and
 * any date are replaced, the same redaction the summarizer applies.
 */
function toEscalationInput(e: Escalation, patient: Patient | undefined): ReportEscalationInput {
  const nameTokens = [patient?.firstName ?? '', patient?.lastName ?? ''].filter(Boolean);
  return {
    id: e.id,
    patientId: e.patientId,
    transcriptId: e.transcriptId ?? null,
    level: e.level,
    promptType: e.promptType,
    reason: redactForModel(e.reason, nameTokens, patient?.phone ?? null),
    createdAt: e.createdAt,
    notificationStatus: e.notificationStatus,
    status: e.status,
    dispositionOutcome: e.dispositionOutcome ?? null,
  };
}

export interface LoadedWeek {
  input: BuildInvestigatorReportInput;
  /** In memory only: the rows the summarizer reads, per patient. */
  patientsById: Map<string, Patient>;
  patientTextsById: Map<string, string[]>;
  escalationRows: Escalation[];
}

/** Rows for one org + group + week, shaped for the pure builder. */
export async function loadInvestigatorWeek(params: {
  organizationId: string;
  organizationName: string;
  group: ReportGroup;
  week: ReportWeek;
  timezone: string;
}): Promise<LoadedWeek> {
  const { organizationId, week } = params;
  const padStart = new Date(week.start.getTime() - CALL_MERGE_MARGIN_MS);
  const padEnd = new Date(week.end.getTime() + CALL_MERGE_MARGIN_MS);
  const [callRecords, sessions, texts, escalations, enrollments] = await Promise.all([
    callRecordRepository.findInPeriodForOrganization(organizationId, padStart, padEnd),
    streamingSessionRepository.findInPeriodForOrganization(organizationId, padStart, padEnd),
    transcriptRepository.findTextConversationsStartedInPeriodForOrganization(organizationId, week.start, week.end),
    escalationRepository.findInPeriod({ start: week.start, end: week.end, organizationIds: [organizationId] }),
    patientProtocolRepository.findActiveEnrollmentsWithTouchpointsInPeriod({
      start: week.start,
      end: week.end,
      organizationIds: [organizationId],
    }),
  ]);

  // Browser voice sessions ("web_" call sids) are represented by their 'web'
  // transcript (and dropped there when staff-created), never counted twice.
  const phoneSessions = sessions.filter((s) => !(s.callSid ?? '').startsWith('web_'));
  const patientBySid = new Map(callRecords.map((c) => [c.twilioCallSid, c.patientId]));
  const sessionById = new Map(phoneSessions.map((s) => [s.id, s]));
  const history = buildPatientCallHistory(callRecords, phoneSessions);

  const calls: ReportCallInput[] = [];
  for (const entry of history) {
    const session = entry.sessionId ? sessionById.get(entry.sessionId) : undefined;
    const patientId = (entry.callSid && patientBySid.get(entry.callSid)) || session?.patientId;
    if (!patientId) continue;
    const sessionSeconds =
      session?.endedAt && session.startedAt
        ? Math.max(0, Math.round((session.endedAt.getTime() - session.startedAt.getTime()) / 1000))
        : null;
    calls.push({
      patientId,
      startedAt: entry.createdAt,
      // Every call_records row is an outbound dial; a record with no session has no direction of its own.
      direction: entry.direction === 'inbound' ? 'inbound' : 'outbound',
      status: entry.status,
      durationSeconds: entry.duration,
      sessionSeconds,
      endReason: entry.endReason,
      transcriptId: entry.transcriptId,
      escalationsTriggered: entry.escalationsTriggered,
    });
  }

  const patientTextsById = new Map<string, string[]>();
  const textInputs: ReportTextInput[] = [];
  for (const t of texts) {
    if (!t.patientId || (t.channel !== 'sms' && t.channel !== 'web')) continue;
    const counts = countTranscriptMessages(t.messages);
    textInputs.push({
      patientId: t.patientId,
      transcriptId: t.id,
      channel: t.channel,
      startedAt: t.startedAt,
      createdByUserId: t.createdByUserId ?? null,
      patientMessages: counts.patientMessages,
      heatherMessages: counts.heatherMessages,
      firstFromPatient: counts.firstFromPatient,
    });
    if (!t.createdByUserId && counts.patientTexts.length) {
      const list = patientTextsById.get(t.patientId) ?? [];
      list.push(...counts.patientTexts);
      patientTextsById.set(t.patientId, list);
    }
  }

  const patientIds = new Set<string>([
    ...calls.map((c) => c.patientId),
    ...textInputs.map((t) => t.patientId),
    ...escalations.map((e) => e.patientId),
    ...enrollments.map((e) => e.patientId),
  ]);
  const fetched = await patientRepository.findByIds([...patientIds]);
  const patientsById = new Map<string, Patient>();
  const patients: ReportPatientInput[] = [];
  for (const [id, p] of fetched) {
    if (p.organizationId !== organizationId) continue; // never another site's patient
    patientsById.set(id, p);
    patients.push({
      patientId: id,
      initials: initialsOf(p.firstName, p.lastName),
      group: isEdPatientRecord({ edDiagnosis: p.edDiagnosis, conditionRoute: p.conditionRoute }) ? 'ed' : 'ctp',
      optOutAt: p.optOutAt ?? null,
    });
  }

  return {
    input: {
      org: { id: organizationId, name: params.organizationName },
      group: params.group,
      week,
      timezone: params.timezone,
      patients,
      activePatientIds: enrollments.map((e) => e.patientId),
      calls,
      texts: textInputs,
      escalations: escalations.map((e) => toEscalationInput(e, patientsById.get(e.patientId))),
      touchpoints: enrollments.flatMap((e) => e.touchpoints.map((tp) => ({ patientId: e.patientId, status: tp.status }))),
    },
    patientsById,
    patientTextsById,
    escalationRows: escalations,
  };
}

/** Summary inputs for the patients listed in the report (in memory only, never stored). */
export async function loadSummaryInputs(
  report: InvestigatorReport,
  loaded: LoadedWeek,
  week: ReportWeek
): Promise<Map<string, SummaryInput>> {
  const ids = report.patients.map((p) => p.patientId);
  const [careNotes, callNotes] = await Promise.all([
    aiInteractionRepository.findCareNotesForPatientsInPeriod(ids, week.start, week.end),
    patientCallSummaryRepository.listByPatientIdsInPeriod(ids, week.start, week.end),
  ]);
  const out = new Map<string, SummaryInput>();
  for (const row of report.patients) {
    const patient = loaded.patientsById.get(row.patientId);
    const notes = careNotes.filter((n) => n.patientId === row.patientId).map((n) => n.summary ?? '');
    const texts = loaded.patientTextsById.get(row.patientId) ?? [];
    out.set(row.patientId, {
      patientId: row.patientId,
      careNotes: notes.filter(Boolean),
      callSummaries: callNotes.filter((n) => n.patientId === row.patientId).map((n) => n.summary),
      escalations: row.escalations.map((e) => ({ level: e.level, promptType: e.promptType, reason: e.reason, page: e.page })),
      patientTexts: notes.length === 0 ? capNewest(texts, MAX_TEXT_CHARS_FOR_SUMMARY) : [],
      calls: row.conversations.filter((c) => c.channel === 'voice' && c.result !== 'not_reached').length,
      texts: row.conversations.filter((c) => c.channel !== 'voice').length,
      talkSeconds: row.totalTalkSeconds,
      nameTokens: [patient?.firstName ?? '', patient?.lastName ?? ''].filter(Boolean),
      phone: patient?.phone ?? null,
    });
  }
  return out;
}

/** Keep the newest texts that fit in `maxChars` (oldest dropped first), in original order. */
export function capNewest(texts: string[], maxChars: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    const t = texts[i];
    if (used + t.length > maxChars) {
      if (kept.length === 0) kept.unshift(t.slice(t.length - maxChars));
      break;
    }
    kept.unshift(t);
    used += t.length;
  }
  return kept;
}

export interface LoadedReport {
  report: InvestigatorReport;
  loaded: LoadedWeek;
}

/** Build the report for one org + group + week (previous week loaded for the change numbers only). */
export async function loadInvestigatorReport(params: {
  organizationId: string;
  organizationName: string;
  group: ReportGroup;
  week: ReportWeek;
  timezone: string;
}): Promise<LoadedReport> {
  const previousStart = new Date(params.week.start.getTime() - 3 * 24 * 60 * 60 * 1000);
  const previous = reportWeekStartingAt(previousStart, params.timezone);
  const [loaded, prevLoaded] = await Promise.all([
    loadInvestigatorWeek(params),
    loadInvestigatorWeek({ ...params, week: previous }).catch(() => null),
  ]);
  const report = buildInvestigatorReport({
    ...loaded.input,
    previousWeek: prevLoaded ? weekTotals(prevLoaded.input) : null,
  });
  return { report, loaded };
}
