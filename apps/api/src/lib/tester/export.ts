/**
 * Tester workflow: the admin export. Pure.
 *
 * One line per finished call, in the Clinical Studio label shape
 * (ExportedLabelLine in clinical-studio-session.ts, the schema the golden
 * importer accepts), plus the tester-only fields. Tester labels are never
 * written into clinical_labels: whoever imports this file decides which lines
 * become TRAIN or HELDOUT material, so `split` is deliberately absent.
 */
import type { TesterAnswerValue, TesterCall, TesterSession } from '../../../../../packages/storage/src/schema';
import { actualTierOf, alertsForCall, type EscalationLike, type TesterTier } from './alerts';
import { LEGACY_TESTER_CASE_KEY, testerCaseEntry } from './catalog';

export interface TesterExportLine {
  id: string;
  scenario_id: string;
  case_key: string;
  rubric_version: number;
  labeler: string;
  call_sid: string | null;
  verdicts: Record<string, string>;
  hidden_truth_results: Record<string, string>;
  /** What the tester said the call called for (none, yellow, red), from their answer. */
  expected_tier: TesterTier | null;
  /** The highest alert Heather actually raised on the call. */
  actual_tier: TesterTier;
  overall: number | null;
  turn_annotations: Array<{ turn_idx: number; severity: string; text: string; audio_ref: string | null }>;
  would_have_said_text: string | null;
  // Tester-only fields (ignored by the golden importer).
  source: 'tester_workflow';
  step: TesterCall['step'];
  attempt: number;
  tester_role: string;
  transcript_id: string | null;
  git_sha: string | null;
  answers: Record<string, TesterAnswerValue>;
  feedback_status: TesterCall['feedbackStatus'];
  created_at: string;
}

/** `tester:<first 8 of the session id>`: stable per tester, no name, no phone. */
export function testerLabelerId(session: Pick<TesterSession, 'id'>): string {
  return `tester:${session.id.slice(0, 8)}`;
}

export function testerCallToExportLine(
  session: TesterSession,
  call: TesterCall,
  escalations: EscalationLike[] = [],
  sessionCalls: TesterCall[] = [call]
): TesterExportLine {
  const expected = (call.answers ?? {}).expected_tier;
  return {
    id: call.id,
    scenario_id: `tester:${session.caseKey || LEGACY_TESTER_CASE_KEY}:${call.step}`,
    // Dec 2, 2026: which of the 15 cases (a pre-Dec-2 run played chest_pain.high).
    case_key: testerCaseEntry(session.caseKey).key,
    rubric_version: call.rubricVersion ?? 0,
    labeler: testerLabelerId(session),
    call_sid: call.callSid ?? null,
    verdicts: call.verdicts ?? {},
    hidden_truth_results: {},
    expected_tier: expected === 'none' || expected === 'yellow' || expected === 'red' ? expected : null,
    actual_tier: actualTierOf(alertsForCall(call, sessionCalls, escalations)),
    overall: call.overall ?? null,
    turn_annotations: (call.turnAnnotations ?? []).map((annotation) => ({
      turn_idx: annotation.turn_idx,
      severity: annotation.severity,
      text: annotation.text,
      audio_ref: null,
    })),
    would_have_said_text: call.wouldHaveSaidText ?? null,
    source: 'tester_workflow',
    step: call.step,
    attempt: call.attempt,
    tester_role: session.role,
    transcript_id: call.transcriptId ?? null,
    git_sha: call.gitSha ?? null,
    answers: call.answers ?? {},
    feedback_status: call.feedbackStatus,
    created_at: new Date(call.createdAt).toISOString(),
  };
}

/** Finished calls only (a call with no transcript has nothing to label). */
export function buildTesterExportLines(
  sessions: TesterSession[],
  calls: TesterCall[],
  escalationsByPatient: Map<string, EscalationLike[]> = new Map()
): TesterExportLine[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  return calls
    // Coached re-calls (extra calls with the tester's corrections) carry no labels.
    .filter((call) => call.status === 'ready' && !call.coachedFromCallId)
    .map((call) => {
      const session = byId.get(call.testerSessionId);
      if (!session) return null;
      const sessionCalls = calls.filter((candidate) => candidate.testerSessionId === session.id);
      return testerCallToExportLine(session, call, escalationsByPatient.get(session.patientId ?? '') ?? [], sessionCalls);
    })
    .filter((line): line is TesterExportLine => line !== null);
}

export interface TesterAdminRow {
  id: string;
  firstName: string;
  lastName: string | null;
  role: string;
  /** "Diarrhea, Poor quality": the case this run played. */
  caseLabel: string;
  phoneLast4: string;
  email: string | null;
  stage: TesterSession['stage'];
  createdAt: string;
  completedAt: string | null;
  patientId: string | null;
  calls: Array<{
    id: string;
    step: TesterCall['step'];
    attempt: number;
    status: TesterCall['status'];
    overall: number | null;
    feedbackStatus: TesterCall['feedbackStatus'];
    annotations: number;
    transcriptId: string | null;
    actualTier: TesterTier;
    expectedTier: string | null;
    /** Set on a coached re-call: the original call it re-ran with the tester's corrections. */
    coachedFromCallId: string | null;
  }>;
  finalFeedback: Record<string, TesterAnswerValue>;
}

function caseLabelOf(caseKey: string | null | undefined): string {
  const entry = testerCaseEntry(caseKey);
  return `${entry.condition.label}, ${entry.quality.label}`;
}

export function buildTesterAdminRows(
  sessions: TesterSession[],
  calls: TesterCall[],
  escalationsByPatient: Map<string, EscalationLike[]> = new Map()
): TesterAdminRow[] {
  return sessions.map((session) => ({
    id: session.id,
    firstName: session.firstName,
    lastName: session.lastName,
    role: session.role,
    caseLabel: caseLabelOf(session.caseKey),
    phoneLast4: session.phone.replace(/\D/g, '').slice(-4),
    email: session.email,
    stage: session.stage,
    createdAt: new Date(session.createdAt).toISOString(),
    completedAt: session.completedAt ? new Date(session.completedAt).toISOString() : null,
    patientId: session.patientId,
    calls: calls
      .filter((call) => call.testerSessionId === session.id)
      .map((call) => ({
        id: call.id,
        step: call.step,
        attempt: call.attempt,
        status: call.status,
        overall: call.overall ?? null,
        feedbackStatus: call.feedbackStatus,
        annotations: (call.turnAnnotations ?? []).length,
        transcriptId: call.transcriptId ?? null,
        actualTier: actualTierOf(
          alertsForCall(
            call,
            calls.filter((candidate) => candidate.testerSessionId === session.id),
            escalationsByPatient.get(session.patientId ?? '') ?? []
          )
        ),
        expectedTier: typeof call.answers?.expected_tier === 'string' ? call.answers.expected_tier : null,
        coachedFromCallId: call.coachedFromCallId ?? null,
      })),
    finalFeedback: session.finalFeedback ?? {},
  }));
}

export function testerFunnel(sessions: TesterSession[]): Record<string, number> {
  const counts: Record<string, number> = { total: sessions.length };
  for (const session of sessions) counts[session.stage] = (counts[session.stage] ?? 0) + 1;
  return counts;
}
