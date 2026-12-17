/**
 * Tester workflow: what the page is given. Pure.
 *
 * The tester sees their own session only: the case, where they are, their
 * calls, their own answers. Never a patient id, a call sid or another tester.
 */
import type {
  TesterAnswerValue,
  TesterCall,
  TesterCallStep,
  TesterSession,
  TurnAnnotation,
} from '../../../../../packages/storage/src/schema';
import type { TranscriptTurn } from '../clinical-studio-review';
import { actualTierOf, alertsForCall, type EscalationLike, type TesterAlertView, type TesterTier } from './alerts';
import type { TesterCase } from './case';
import { TESTER_FINAL_QUESTIONS, testerCallQuestions, type TesterQuestion } from './questions';
import { TESTER_MAX_ATTEMPTS_PER_STEP, TESTER_SHORT_CALL_TURNS } from './settings';
import { testerCaseEntry } from './catalog';
import { attemptsUsed, latestCallForStep, reviewCallForStep } from './state';

export interface TesterCallView {
  id: string;
  step: TesterCallStep;
  attempt: number;
  status: TesterCall['status'];
  /** A fixed, tester-safe sentence for a call that did not work. */
  problem: string | null;
  feedbackStatus: TesterCall['feedbackStatus'];
  answers: Record<string, TesterAnswerValue>;
  turnAnnotations: TurnAnnotation[];
  startedAt: string;
  /** The alerts Heather raised on this call (red = emergency, yellow = urgent). */
  alerts: TesterAlertView[];
  /** The highest tier the call reached. */
  actualTier: TesterTier;
}

export interface TesterStepView {
  step: TesterCallStep;
  attemptsUsed: number;
  attemptsLeft: number;
  /** The newest call of the step (ringing, finished or failed). */
  current: TesterCallView | null;
  /** The finished call the answers and the transcript belong to. */
  review: TesterCallView | null;
  questions: TesterQuestion[];
}

export interface TesterSessionView {
  id: string;
  firstName: string;
  phoneLast4: string;
  stage: TesterSession['stage'];
  case: Pick<TesterCase, 'key' | 'program' | 'conditionLabel' | 'qualityLabel' | 'visitDateIso' | 'pdfUrlPath' | 'summary' | 'document'>;
  steps: Record<TesterCallStep, TesterStepView>;
  finalQuestions: TesterQuestion[];
  finalAnswers: Record<string, TesterAnswerValue>;
  shortCallTurns: number;
}

/** Why a call did not work, in words a tester can act on. Never the raw error. */
export function testerCallProblem(call: Pick<TesterCall, 'status' | 'error'>): string | null {
  if (call.status !== 'failed') return null;
  const error = (call.error ?? '').toLowerCase();
  if (/voicemail/.test(error)) return 'The call went to voicemail.';
  if (/^you cancelled/.test(error)) return 'You cancelled the call.';
  if (/busy/.test(error)) return 'The line was busy.';
  if (/not picked up|no answer|without being picked up|cancelled|canceled/.test(error)) return 'The call was not picked up.';
  if (/hold active|stopped/.test(error)) return 'Calls are paused right now. Please try again later.';
  if (/invalid phone/.test(error)) return 'That phone number could not be called.';
  if (/before a transcript|did not finish/.test(error)) return 'The call ended before it really started.';
  return 'The call did not go through.';
}

function callView(call: TesterCall, calls: TesterCall[], escalations: EscalationLike[]): TesterCallView {
  const alerts = alertsForCall(call, calls, escalations);
  return {
    id: call.id,
    step: call.step,
    attempt: call.attempt,
    status: call.status,
    problem: testerCallProblem(call),
    feedbackStatus: call.feedbackStatus,
    answers: call.answers ?? {},
    turnAnnotations: call.turnAnnotations ?? [],
    startedAt: new Date(call.createdAt).toISOString(),
    alerts,
    actualTier: actualTierOf(alerts),
  };
}

export function buildTesterSessionView(input: {
  session: TesterSession;
  calls: TesterCall[];
  testerCase: TesterCase;
  /** The tester patient's escalation rows (each call keeps its own). */
  escalations?: EscalationLike[];
}): TesterSessionView {
  const { session, calls, testerCase } = input;
  const escalations = input.escalations ?? [];
  const stepView = (step: TesterCallStep): TesterStepView => {
    const current = latestCallForStep(calls, step);
    const review = reviewCallForStep(calls, step);
    const used = attemptsUsed(calls, step);
    return {
      step,
      attemptsUsed: used,
      attemptsLeft: Math.max(0, TESTER_MAX_ATTEMPTS_PER_STEP - used),
      current: current ? callView(current, calls, escalations) : null,
      review: review ? callView(review, calls, escalations) : null,
      questions: testerCallQuestions(step, testerCase.program),
    };
  };
  return {
    id: session.id,
    firstName: session.firstName,
    phoneLast4: session.phone.replace(/\D/g, '').slice(-4),
    stage: session.stage,
    case: {
      key: testerCase.key,
      program: testerCase.program,
      conditionLabel: testerCase.conditionLabel,
      qualityLabel: testerCase.qualityLabel,
      visitDateIso: testerCase.visitDateIso,
      pdfUrlPath: testerCase.pdfUrlPath,
      summary: testerCase.summary,
      document: testerCase.document,
    },
    steps: { teach_back: stepView('teach_back'), follow_up: stepView('follow_up') },
    finalQuestions: TESTER_FINAL_QUESTIONS,
    finalAnswers: session.finalFeedback ?? {},
    shortCallTurns: TESTER_SHORT_CALL_TURNS,
  };
}

export interface TesterTranscriptView {
  callId: string;
  step: TesterCallStep;
  turns: TranscriptTurn[];
  annotations: TurnAnnotation[];
}

export function buildTesterTranscriptView(call: TesterCall, turns: TranscriptTurn[]): TesterTranscriptView {
  return { callId: call.id, step: call.step, turns, annotations: call.turnAnnotations ?? [] };
}

// ---------------------------------------------------------------------------
// Earlier runs (Dec 7, 2026)
// ---------------------------------------------------------------------------

export interface TesterRunCallSummary {
  /** Heather reached the tester and the call has a transcript. */
  finished: boolean;
  /** The tester's 1 to 5 rating, once given. */
  overall: number | null;
}

/** One run in the tester's "earlier runs" list: which case, when, how far. No transcript, no answers. */
export interface TesterRunSummary {
  id: string;
  isCurrent: boolean;
  caseKey: string;
  program: 'ed' | 'hf';
  conditionLabel: string;
  qualityLabel: string;
  startedAt: string;
  stage: TesterSession['stage'];
  progress: string;
  /** At least one call reached the tester (the case counts as tested). */
  tested: boolean;
  calls: Record<TesterCallStep, TesterRunCallSummary>;
}

const PROGRESS_BY_STAGE: Record<TesterSession['stage'], string> = {
  case: 'Not started',
  call1: 'On call 1',
  feedback1: 'Answering about call 1',
  call2: 'Ready for call 2',
  feedback2: 'Answering about call 2',
  wrapup: 'Closing questions',
  done: 'Finished',
};

/**
 * The runs one tester opened (same number, same first name), newest first.
 * The name check keeps a mistyped or borrowed number from listing someone
 * else's runs.
 */
export function buildTesterRunHistory(
  current: Pick<TesterSession, 'id' | 'firstName'>,
  runs: Array<{ session: TesterSession; calls: TesterCall[] }>
): TesterRunSummary[] {
  const sameName = (name: string) => name.trim().toLowerCase() === current.firstName.trim().toLowerCase();
  return runs
    .filter(({ session }) => session.id === current.id || sameName(session.firstName))
    .sort((a, b) => new Date(b.session.createdAt).getTime() - new Date(a.session.createdAt).getTime())
    .map(({ session, calls }) => {
      const entry = testerCaseEntry(session.caseKey);
      const callSummary = (step: TesterCallStep): TesterRunCallSummary => {
        const review = reviewCallForStep(calls, step);
        return { finished: Boolean(review), overall: review?.overall ?? null };
      };
      const summary = { teach_back: callSummary('teach_back'), follow_up: callSummary('follow_up') };
      return {
        id: session.id,
        isCurrent: session.id === current.id,
        caseKey: entry.key,
        program: entry.program,
        conditionLabel: entry.condition.label,
        qualityLabel: entry.quality.label,
        startedAt: new Date(session.createdAt).toISOString(),
        stage: session.stage,
        progress: PROGRESS_BY_STAGE[session.stage] ?? 'In progress',
        tested: summary.teach_back.finished || summary.follow_up.finished,
        calls: summary,
      };
    });
}
