/**
 * Tester workflow (FEATURE_TESTER_WORKFLOW): the public /try page's API.
 *
 * No login. A tester signs up with a name, a mobile number and an invite code,
 * gets a signed session token, and from then on can only reach their own
 * session: start the two calls, read their own transcripts, send answers.
 *
 *   GET  /api/tester/config            is it open, is this invite code good
 *   POST /api/tester/sessions          sign up, creates the synthetic patient
 *   GET  /api/tester/session           the page's whole state
 *   POST /api/tester/session/calls     Start (dials the tester)
 *   GET  /api/tester/session/calls/:id poll one call
 *   GET  /api/tester/session/calls/:id/transcript
 *   GET  /api/tester/session/calls/:id/thinking   what Heather had in mind (FEATURE_CALL_THINKING)
 *   GET  /api/tester/session/calls/:id/retries    "try a different reply" (FEATURE_TESTER_REPLY_RETRY)
 *   POST /api/tester/session/calls/:id/retries    one new version of one of Heather's lines (never sent)
 *   PUT  /api/tester/session/calls/:id/retries/:retryId/verdict
 *   GET  /api/tester/session/calls/:id/coaching   coached re-calls: corrections ready, calls made
 *   POST /api/tester/session/calls/:id/coaching   Heather calls again with the "Better" corrections
 *   PUT  /api/tester/session/calls/:id/feedback
 *   PUT  /api/tester/session/calls/:id/annotations
 *   PUT  /api/tester/session/final
 *   PUT  /api/tester/session/phone     change the number Heather dials
 *   PUT  /api/tester/session/case      pick another case before the first call
 *   GET  /api/tester/session/runs      this tester's runs (which cases they already played)
 *   POST /api/tester/session/restart   start a new run (new patient, same name and number)
 *   GET  /api/tester/admin/*           admins only: list, transcript, export, retries.jsonl
 *
 * Flag off: every path answers 404. Mounted only where the public-acquisition
 * surface is on (never in the wcm-pilot runtime). Logs carry ids and codes.
 */
import { createHash } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { testerRepository } from '../../../../packages/storage/src/repositories/tester-repository';
import { callThinkingRepository } from '../../../../packages/storage/src/repositories/call-thinking-repository';
import { testerReplyRetryRepository } from '../../../../packages/storage/src/repositories/tester-reply-retry-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import type { TesterCall, TesterCallStep, TesterSession } from '../../../../packages/storage/src/schema';
import { transcriptTurnsFromMessages } from '../lib/clinical-studio-review';
import { buildCallThinkingView, type CallThinkingView } from '../lib/call-thinking/model';
import { isFeatureEnabled } from '../lib/feature-flags';
import { buildTesterCase } from '../lib/tester/case';
import { createReplyRetry, realReplyRetryPorts, retryView, setReplyRetryVerdict } from '../lib/tester/reply-retry';
import {
  LINE_KIND_LABELS,
  MAX_RETRIES_PER_CALL,
  RETRY_CHIPS,
  lineKindsFor,
  promptAtLine,
} from '../lib/tester/reply-retry-model';
import { parseTesterCaseKey, testerCaseEntry, testerCaseOptions, testerProgramOf, type TesterCaseKey } from '../lib/tester/catalog';
import {
  TesterCallNotReadyError,
  adoptTesterCallback,
  cancelTesterCall,
  completeTesterStep,
  refreshTesterCall,
  startCoachedTesterCall,
  startTesterCall,
  type TesterCallDeps,
} from '../lib/tester/call';
import {
  COACHED_REFUSAL_TEXT,
  MAX_COACHED_CALLS_PER_CALL,
  coachedCallsUsed,
  correctionsFromRetries,
} from '../lib/tester/coaching-model';
import { alertsForCall, type EscalationLike } from '../lib/tester/alerts';
import { buildTesterAdminRows, buildTesterExportLines, testerFunnel } from '../lib/tester/export';
import { TesterSetupError, createTesterPatient } from '../lib/tester/patient';
import { realTesterCallDeps, realTesterPatientDeps, realTesterStore } from '../lib/tester/real-deps';
import { parseTesterPhone, parseTesterSignup } from '../lib/tester/signup';
import {
  TESTER_FINAL_QUESTIONS,
  testerCallQuestions,
  missingRequiredAnswers,
  sanitizeCallFeedback,
  sanitizeFinalFeedback,
  sanitizeTurnAnnotations,
} from '../lib/tester/questions';
import {
  isTesterWorkflowEnabled,
  isValidTesterInviteCode,
  testerMaxSessions,
  testerMaxSessionsPerPhonePerDay,
} from '../lib/tester/settings';
import {
  TesterCoachedCallRefused,
  TesterStateError,
  attachTesterPatient,
  canStartCoachedCall,
  changeTesterCase,
  changeTesterPhone,
  createTesterSession,
  saveTesterAnnotations,
  saveTesterCallFeedback,
  saveTesterFinalFeedback,
} from '../lib/tester/state';
import type { TesterStore } from '../lib/tester/store';
import { signTesterToken, verifyTesterToken } from '../lib/tester/token';
import { buildTesterRunHistory, buildTesterSessionView, buildTesterTranscriptView, testerCallProblem } from '../lib/tester/view';
import { requireAdmin, requireAuth } from '../middleware/auth';
import { createRateLimiter, publicApiRateLimit } from '../middleware/rate-limit';
import { handleOutboundCallRequest } from './voice';
import { markPatientClockAllowed } from '../lib/internal-call-request';

const logger = createLogger('tester-api');
export const testerRoutes = express.Router();
const router = testerRoutes;

const signupRateLimit = createRateLimiter({ name: 'tester_signup', max: 10, windowSeconds: 3600 });
const callStartRateLimit = createRateLimiter({ name: 'tester_call', max: 12, windowSeconds: 3600 });
const phoneChangeRateLimit = createRateLimiter({ name: 'tester_phone', max: 6, windowSeconds: 3600 });
// Each case change builds a new synthetic patient.
const caseChangeRateLimit = createRateLimiter({ name: 'tester_case', max: 12, windowSeconds: 3600 });
// A model rewrite per try; the per-call cap (10) is the real limit.
const replyRetryRateLimit = createRateLimiter({ name: 'tester_reply_retry', max: 8, windowSeconds: 60 });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type TesterRequest = Request & { tester?: TesterSession };

const store: TesterStore = realTesterStore;

function visitorHash(req: Request): string {
  const ip = req.ip || 'unknown';
  const ua = req.get('user-agent') || 'unknown';
  return createHash('sha256').update(`${ip}::${ua}`).digest('hex');
}

/**
 * The Clinical Studio dial: the existing outbound-call handler with a captured
 * response, so a tester call IS the dashboard call path (outreach hold, the
 * contact hook, recording, AMD rules), not a copy of it.
 */
async function launchViaOutboundHandler(
  baseReq: Request,
  body: {
    patientId: string;
    phoneNumber: string;
    initiatedBy: string;
    callVariant?: string;
    callGuidance?: string;
    useDevPatientClock?: boolean;
  }
): Promise<{ sessionId: string | null; callSid: string | null }> {
  let statusCode = 200;
  let payload: Record<string, unknown> = {};
  const captured = {
    status(code: number) {
      statusCode = code;
      return captured;
    },
    json(data: Record<string, unknown>) {
      payload = data ?? {};
      return captured;
    },
  } as unknown as Response;

  const reqLike = Object.create(baseReq) as Request;
  reqLike.body = body;
  // HF runs ask for the patient's simulated clock; a tester has no developer
  // role, so this server-built request is marked as allowed (never a client value).
  if (body.useDevPatientClock === true) markPatientClockAllowed(reqLike);
  await handleOutboundCallRequest(reqLike, captured);

  if (statusCode >= 400) {
    const message =
      (typeof payload.message === 'string' && payload.message) ||
      (typeof payload.error === 'string' && payload.error) ||
      `Outbound call failed (${statusCode})`;
    throw new Error(message);
  }
  return {
    sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : null,
    callSid: typeof payload.callSid === 'string' ? payload.callSid : null,
  };
}

function callDeps(req: Request): TesterCallDeps {
  return realTesterCallDeps((input) => launchViaOutboundHandler(req, input));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function caseFor(session: TesterSession) {
  return buildTesterCase({
    caseKey: session.caseKey,
    firstName: session.firstName,
    lastName: session.lastName,
    visitDate: new Date(session.createdAt),
  });
}

/** The tester patient's escalations; a failed read shows no alerts rather than failing the page. */
async function escalationsFor(patientId: string | null): Promise<EscalationLike[]> {
  if (!patientId) return [];
  return escalationRepository.findByPatientId(patientId).catch(() => []);
}

async function viewFor(session: TesterSession, calls?: TesterCall[]) {
  const [rows, escalations] = await Promise.all([
    calls ? Promise.resolve(calls) : store.listCallsForSession(session.id),
    escalationsFor(session.patientId),
  ]);
  return buildTesterSessionView({ session, calls: rows, testerCase: caseFor(session), escalations });
}

/** Escalations for every listed session's patient, for the admin list and the export. */
async function escalationsByPatient(sessions: TesterSession[]): Promise<Map<string, EscalationLike[]>> {
  const patientIds = [...new Set(sessions.map((session) => session.patientId).filter((id): id is string => Boolean(id)))];
  const entries = await Promise.all(patientIds.map(async (id) => [id, await escalationsFor(id)] as const));
  return new Map(entries);
}

function sendStateError(res: Response, error: unknown): boolean {
  if (error instanceof TesterStateError) {
    const status =
      error.code === 'not_found' ? 404 : error.code === 'answers_missing' ? 400 : error.code === 'attempts_used' ? 429 : 409;
    res.status(status).json({ error: error.message, code: error.code });
    return true;
  }
  return false;
}

/** The tester's own call, or null (a call of another session is "not found"). */
async function ownCall(req: TesterRequest, callId: string): Promise<TesterCall | null> {
  if (!UUID_RE.test(callId) || !req.tester) return null;
  const call = await store.getCall(callId);
  return call && call.testerSessionId === req.tester.id ? call : null;
}

// ---------------------------------------------------------------------------
// Gate + auth
// ---------------------------------------------------------------------------

router.use((_req: Request, res: Response, next: NextFunction) => {
  if (!isTesterWorkflowEnabled()) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});

async function requireTester(req: TesterRequest, res: Response, next: NextFunction): Promise<void> {
  const header = req.get('authorization') ?? '';
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  const testerSessionId = verifyTesterToken(token);
  if (!testerSessionId) {
    res.status(401).json({ error: 'Session expired', code: 'session_expired' });
    return;
  }
  try {
    const session = await store.getSession(testerSessionId);
    if (!session) {
      res.status(401).json({ error: 'Session expired', code: 'session_expired' });
      return;
    }
    req.tester = session;
    next();
  } catch (error) {
    logger.error('Tester session lookup failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
}

// ---------------------------------------------------------------------------
// Public
// ---------------------------------------------------------------------------

router.get('/config', publicApiRateLimit, (req: Request, res: Response) => {
  res.json({ open: true, codeOk: isValidTesterInviteCode(req.query.c), cases: testerCaseOptions() });
});

type RunInput = {
  firstName: string;
  lastName: string | null;
  phone: string;
  role: TesterSession['role'];
  inviteCode: string | null;
  caseKey: TesterCaseKey;
};

type RunRefusal = { status: number; error: string; code: string };

/**
 * Open one run: a tester session plus its own synthetic patient. Shared by the
 * sign-up and by "Start a new run", so both pass the same caps (the session
 * total and the per-number daily limit).
 */
async function openTesterRun(req: Request, input: RunInput, event: 'tester.signed_up' | 'tester.restarted', previousSessionId?: string) {
  const now = new Date();
  if ((await store.countSessions()) >= testerMaxSessions()) {
    return { refused: { status: 503, error: 'Testing is full for now. Thank you for your interest.', code: 'closed' } as RunRefusal };
  }
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  if ((await store.countSessionsForPhoneSince(input.phone, dayAgo)) >= testerMaxSessionsPerPhonePerDay()) {
    return {
      refused: {
        status: 429,
        error: 'This number has already been used a few times today. Please try again tomorrow.',
        code: 'phone_limit',
      } as RunRefusal,
    };
  }

  const created = await createTesterSession(store, {
    firstName: input.firstName,
    lastName: input.lastName,
    phone: input.phone,
    role: input.role,
    inviteCode: input.inviteCode,
    caseKey: input.caseKey,
    visitorHash: visitorHash(req),
    now,
  });
  const setup = await createTesterPatient(
    { testerSessionId: created.id, caseKey: input.caseKey, firstName: input.firstName, lastName: input.lastName, now: new Date(created.createdAt) },
    realTesterPatientDeps()
  );
  const session = await attachTesterPatient(store, created.id, {
    patientId: setup.patient.id,
    patientProtocolId: setup.patientProtocolId,
  });
  logger.info(event === 'tester.signed_up' ? 'Tester signed up' : 'Tester started a new run', {
    callflowEvent: event,
    testerSessionId: session.id,
    previousTesterSessionId: previousSessionId,
    patientId: setup.patient.id,
    role: session.role,
  });
  return { session };
}

function sendRunSetupError(res: Response, error: unknown, failedEvent: string): void {
  if (error instanceof TesterSetupError) {
    logger.error('Tester workflow is not set up', { callflowEvent: 'tester.not_set_up', code: error.code });
    res.status(503).json({ error: 'Testing is not open yet. Please try again a little later.', code: 'not_set_up' });
    return;
  }
  logger.error('Tester run could not be opened', {
    callflowEvent: failedEvent,
    errorName: error instanceof Error ? error.name : typeof error,
    errorMessage: error instanceof Error ? error.message.slice(0, 200) : undefined,
  });
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
}

router.post('/sessions', signupRateLimit, async (req: Request, res: Response) => {
  const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  // Honeypot: a filled hidden field gets a plain OK and nothing happens.
  if (typeof b.website === 'string' && b.website.trim()) {
    res.json({ ok: true });
    return;
  }
  const parsed = parseTesterSignup(b);
  if (!parsed.ok) {
    res.status(parsed.field === 'code' ? 403 : 400).json({ error: parsed.error, field: parsed.field });
    return;
  }
  const input = parsed.value;
  try {
    const opened = await openTesterRun(
      req,
      { firstName: input.firstName, lastName: input.lastName, phone: input.phone, role: input.role, inviteCode: input.code, caseKey: input.caseKey },
      'tester.signed_up'
    );
    if ('refused' in opened && opened.refused) {
      res.status(opened.refused.status).json({ error: opened.refused.error, code: opened.refused.code });
      return;
    }
    const session = opened.session as TesterSession;
    res.status(201).json({ token: signTesterToken(session.id), session: await viewFor(session, []) });
  } catch (error) {
    sendRunSetupError(res, error, 'tester.signup_failed');
  }
});

/**
 * "Start a new run": a fresh session and a fresh synthetic patient with the same
 * name, number and role, so the tester can do both calls again. The finished run
 * stays exactly as it was (its answers, transcripts and alerts are kept for the
 * results), and its held protocol steps never dial. Not while a call is ringing
 * or live. Counts against the same per-number daily limit as a sign-up.
 */
router.post('/session/restart', signupRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  const current = req.tester as TesterSession;
  try {
    if (!current.inviteCode || !isValidTesterInviteCode(current.inviteCode)) {
      res.status(403).json({ error: 'This invite link is no longer open.', code: 'code_closed' });
      return;
    }
    // Dec 2, 2026: the new run may play another case; none sent = the same case.
    const requested = (req.body ?? {}).caseKey;
    const caseKey = requested === undefined || requested === null || requested === '' ? testerCaseEntry(current.caseKey).key : parseTesterCaseKey(requested);
    if (!caseKey) {
      res.status(400).json({ error: 'Please pick a case.', field: 'caseKey' });
      return;
    }
    const deps = callDeps(req);
    const calls = await store.listCallsForSession(current.id);
    const refreshed = await Promise.all(
      calls.map((call) => (call.status === 'in_progress' ? refreshTesterCall(call, deps) : Promise.resolve(call)))
    );
    if (refreshed.some((call) => call?.status === 'in_progress')) {
      res.status(409).json({ error: 'Please wait for the call to finish first.', code: 'call_in_flight' });
      return;
    }
    const opened = await openTesterRun(
      req,
      {
        firstName: current.firstName,
        lastName: current.lastName,
        phone: current.phone,
        role: current.role,
        inviteCode: current.inviteCode,
        caseKey,
      },
      'tester.restarted',
      current.id
    );
    if ('refused' in opened && opened.refused) {
      res.status(opened.refused.status).json({ error: opened.refused.error, code: opened.refused.code });
      return;
    }
    const session = opened.session as TesterSession;
    res.status(201).json({ token: signTesterToken(session.id), session: await viewFor(session, []) });
  } catch (error) {
    sendRunSetupError(res, error, 'tester.restart_failed');
  }
});

router.get('/session', publicApiRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  try {
    const session = req.tester as TesterSession;
    const deps = callDeps(req);
    // Bring any call still marked in flight up to date, so a reload never shows a stale ring.
    const calls = await store.listCallsForSession(session.id);
    await Promise.all(calls.filter((call) => call.status === 'in_progress').map((call) => refreshTesterCall(call, deps)));
    // Dec 1, 2026: a missed call the tester called back becomes the step's call.
    await adoptTesterCallback((await store.getSession(session.id)) ?? session, deps);
    const fresh = (await store.getSession(session.id)) ?? session;
    res.json({ session: await viewFor(fresh) });
  } catch (error) {
    logger.error('Tester session read failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

router.post('/session/calls', callStartRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  const session = req.tester as TesterSession;
  const step = (req.body ?? {}).step as TesterCallStep;
  if (step !== 'teach_back' && step !== 'follow_up') {
    res.status(400).json({ error: 'Unknown call' });
    return;
  }
  try {
    const result = await startTesterCall({ session, step }, callDeps(req));
    res.status(result.reused ? 200 : 201).json({ callId: result.call.id, reused: result.reused, session: await viewFor(result.session) });
  } catch (error) {
    if (error instanceof TesterCallNotReadyError) {
      res.status(409).json({ error: error.message, code: 'notes_pending', retryAfterMs: error.retryAfterMs });
      return;
    }
    if (sendStateError(res, error)) return;
    logger.warn('Tester call start failed', {
      callflowEvent: 'tester.call_start_failed',
      testerSessionId: session.id,
      step,
      errorMessage: error instanceof Error ? error.message.slice(0, 200) : undefined,
    });
    const fresh = (await store.getSession(session.id).catch(() => null)) ?? session;
    res.status(502).json({ error: 'The call could not be placed. Please try again.', code: 'dial_failed', session: await viewFor(fresh) });
  }
});

router.get('/session/calls/:id', publicApiRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  try {
    const call = await ownCall(req, req.params.id);
    if (!call) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const deps = callDeps(req);
    await refreshTesterCall(call, deps);
    await adoptTesterCallback((await store.getSession((req.tester as TesterSession).id)) ?? (req.tester as TesterSession), deps);
    const session = (await store.getSession((req.tester as TesterSession).id)) ?? (req.tester as TesterSession);
    res.json({ session: await viewFor(session) });
  } catch (error) {
    logger.error('Tester call poll failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

/**
 * Dec 1, 2026 (tester feedback): "Can't answer? Cancel this call" while Heather
 * is calling. Hangs up, records the call as not reached, frees the retry.
 */
router.post('/session/calls/:id/cancel', callStartRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  try {
    const call = await ownCall(req, req.params.id);
    if (!call) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    await cancelTesterCall(call, callDeps(req));
    const session = (await store.getSession((req.tester as TesterSession).id)) ?? (req.tester as TesterSession);
    res.json({ session: await viewFor(session) });
  } catch (error) {
    logger.error('Tester call cancel failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

/**
 * A call's transcript. Dec 7, 2026: also while the call is live (both voice
 * engines save the transcript turn by turn; its id is on the call's streaming
 * session), so the tester can read along. A live call is read-only: lines are
 * graded once it ends.
 */
/** The transcript of one of the tester's own calls: the finished one, or the live one's so far. */
async function testerCallTranscriptId(
  req: TesterRequest,
  call: TesterCall | null | undefined
): Promise<{ transcriptId: string | null; live: boolean }> {
  if (call?.status === 'ready' && call.transcriptId) return { transcriptId: call.transcriptId, live: false };
  if (call?.status === 'in_progress' && call.streamingSessionId) {
    const session = await callDeps(req).findStreamingSession(call.streamingSessionId);
    return { transcriptId: session?.transcriptId ?? null, live: true };
  }
  return { transcriptId: null, live: false };
}

router.get('/session/calls/:id/transcript', publicApiRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  try {
    const call = await ownCall(req, req.params.id);
    const { transcriptId, live } = await testerCallTranscriptId(req, call);
    if (!call || (!transcriptId && !live)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const transcript = transcriptId ? await transcriptRepository.findById(transcriptId) : null;
    res.set('Cache-Control', 'no-store');
    res.json({ ...buildTesterTranscriptView(call, transcriptTurnsFromMessages(transcript?.messages)), live });
  } catch (error) {
    logger.error('Tester transcript read failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

/**
 * What Heather had in mind on one of the tester's own calls (FEATURE_CALL_THINKING;
 * off = 404, and the page shows the plain transcript): the instructions she
 * started with, how they changed before each of her lines, the checks she ran
 * and their answers. Keyed by the line's place in the transcript the page shows
 * (the same turns as /transcript). Also while the call is live.
 */
router.get('/session/calls/:id/thinking', publicApiRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  try {
    if (!isFeatureEnabled('FEATURE_CALL_THINKING')) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const call = await ownCall(req, req.params.id);
    const { transcriptId, live } = await testerCallTranscriptId(req, call);
    if (!call || !transcriptId) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const [transcript, rows] = await Promise.all([
      transcriptRepository.findById(transcriptId),
      callThinkingRepository.listForTranscript(transcriptId),
    ]);
    const turns = transcriptTurnsFromMessages(transcript?.messages).map((turn) => ({ role: turn.role, content: turn.text }));
    res.set('Cache-Control', 'no-store');
    res.json({ callId: call.id, recorded: rows.length > 0, live, ...buildCallThinkingView(rows, turns) });
  } catch (error) {
    logger.error('Tester call thinking read failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

/**
 * "Try a different reply" (FEATURE_TESTER_REPLY_RETRY; off = 404). Finished
 * calls only. The tester picks one of Heather's lines and gets a new version:
 * chips or a direction ask the model, starting from what she had at that line
 * (the recorded call thinking), or the tester writes it. Nothing is sent to
 * anyone; each try is kept as feedback, with the tester's verdict.
 */
async function replyRetryContext(
  req: TesterRequest,
  callId: string
): Promise<{ call: TesterCall; turns: Array<{ role: string; content: string }>; view: CallThinkingView | null } | null> {
  const call = await ownCall(req, callId);
  if (!call || call.status !== 'ready' || !call.transcriptId) return null;
  const [transcript, rows] = await Promise.all([
    transcriptRepository.findById(call.transcriptId),
    isFeatureEnabled('FEATURE_CALL_THINKING') ? callThinkingRepository.listForTranscript(call.transcriptId) : Promise.resolve([]),
  ]);
  const turns = transcriptTurnsFromMessages(transcript?.messages).map((turn) => ({ role: turn.role, content: turn.text }));
  return { call, turns, view: rows.length > 0 ? buildCallThinkingView(rows, turns) : null };
}

function replyRetryOff(res: Response): boolean {
  if (isFeatureEnabled('FEATURE_TESTER_REPLY_RETRY')) return false;
  res.status(404).json({ error: 'Not found' });
  return true;
}

router.get('/session/calls/:id/retries', publicApiRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  try {
    if (replyRetryOff(res)) return;
    const context = await replyRetryContext(req, req.params.id);
    if (!context) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const rows = await testerReplyRetryRepository.listForCall(context.call.id);
    const kinds = lineKindsFor(context.turns, context.view);
    const linesWithPrompt: number[] = Object.keys(kinds)
      .map(Number)
      .filter((idx) => promptAtLine(context.view, idx) !== null);
    res.set('Cache-Control', 'no-store');
    res.json({
      callId: context.call.id,
      lineKinds: kinds,
      lineKindLabels: LINE_KIND_LABELS,
      chips: RETRY_CHIPS.map((chip) => ({ id: chip.id, label: chip.label, kinds: chip.kinds })),
      // Chips and directions need the instructions recorded for that line; writing it yourself always works.
      canGenerate: linesWithPrompt.length > 0,
      linesWithPrompt,
      retries: rows.map(retryView),
      remaining: Math.max(0, MAX_RETRIES_PER_CALL - rows.length),
      max: MAX_RETRIES_PER_CALL,
    });
  } catch (error) {
    logger.error('Tester reply retries read failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

const RETRY_STATUS: Record<string, number> = {
  call_not_finished: 409,
  not_heather_line: 400,
  limit_reached: 429,
  not_recorded: 409,
  no_model: 503,
  model_failed: 502,
  empty_reply: 502,
};

router.post(
  '/session/calls/:id/retries',
  replyRetryRateLimit,
  requireTester,
  async (req: TesterRequest, res: Response) => {
    try {
      if (replyRetryOff(res)) return;
      const context = await replyRetryContext(req, req.params.id);
      if (!context) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await createReplyRetry(
        { call: context.call, turns: context.turns, view: context.view, turnIdx: body.turnIdx, body },
        realReplyRetryPorts()
      );
      if (!result.ok) {
        res.status(RETRY_STATUS[result.code] ?? 400).json({ error: result.code, code: result.code });
        return;
      }
      res.status(201).json({ retry: result.retry, remaining: result.remaining });
    } catch (error) {
      logger.error('Tester reply retry failed', { errorName: error instanceof Error ? error.name : typeof error });
      res.status(500).json({ error: 'Something went wrong' });
    }
  }
);

router.put(
  '/session/calls/:id/retries/:retryId/verdict',
  publicApiRateLimit,
  requireTester,
  async (req: TesterRequest, res: Response) => {
    try {
      if (replyRetryOff(res)) return;
      const call = await ownCall(req, req.params.id);
      if (!call || !UUID_RE.test(req.params.retryId)) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      const result = await setReplyRetryVerdict(
        { callId: call.id, retryId: req.params.retryId, body: req.body },
        realReplyRetryPorts()
      );
      if (!result.ok) {
        res.status(result.code === 'not_found' ? 404 : 400).json({ error: result.code, code: result.code });
        return;
      }
      res.json({ retry: result.retry });
    } catch (error) {
      logger.error('Tester reply retry verdict failed', { errorName: error instanceof Error ? error.name : typeof error });
      res.status(500).json({ error: 'Something went wrong' });
    }
  }
);

/**
 * Coached re-calls (FEATURE_TESTER_REPLY_RETRY; off = 404). After a call ends
 * the tester can have Heather call again, up to 3 times, with the versions of
 * her lines they rated "Better" (on that call or its earlier coached calls;
 * tries with a safety flag are left out). Extra calls: the run's stage, tries
 * and questions are untouched. `:id` may be the original call or one of its
 * coached calls.
 */
async function coachingContext(req: TesterRequest, callId: string) {
  const call = await ownCall(req, callId);
  if (!call) return null;
  const root = call.coachedFromCallId ? await ownCall(req, call.coachedFromCallId) : call;
  if (!root) return null;
  const deps = callDeps(req);
  let calls = await store.listCallsForSession(root.testerSessionId);
  const inFlight = calls.filter((candidate) => candidate.coachedFromCallId === root.id && candidate.status === 'in_progress');
  if (inFlight.length > 0) {
    await Promise.all(inFlight.map((candidate) => refreshTesterCall(candidate, deps)));
    calls = await store.listCallsForSession(root.testerSessionId);
  }
  const coached = calls.filter((candidate) => candidate.coachedFromCallId === root.id);
  const retryRows = await testerReplyRetryRepository.listForCalls([root.id, ...coached.map((candidate) => candidate.id)]);
  const corrections = correctionsFromRetries(retryRows);
  const session = (await store.getSession(root.testerSessionId)) ?? (req.tester as TesterSession);
  return { root, calls, coached, corrections, session, deps };
}

function coachingView(context: NonNullable<Awaited<ReturnType<typeof coachingContext>>>) {
  const { root, calls, coached, corrections, session } = context;
  const allowed = canStartCoachedCall(session, calls, root, corrections.length);
  const used = coachedCallsUsed(calls, root.id);
  return {
    rootCallId: root.id,
    step: root.step,
    corrections: corrections.map((correction) => ({
      retryId: correction.retryId,
      lineKind: correction.lineKind,
      originalText: correction.originalText,
      newText: correction.newText,
    })),
    calls: coached.map((call) => ({
      id: call.id,
      attempt: call.attempt,
      status: call.status,
      problem: testerCallProblem(call),
      startedAt: new Date(call.createdAt).toISOString(),
      corrections: Array.isArray(call.coaching) ? call.coaching.length : 0,
    })),
    used,
    max: MAX_COACHED_CALLS_PER_CALL,
    canStart: allowed.ok,
    refusal: allowed.ok ? null : allowed.code,
    refusalText: allowed.ok ? null : COACHED_REFUSAL_TEXT[allowed.code],
  };
}

router.get('/session/calls/:id/coaching', publicApiRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  try {
    if (replyRetryOff(res)) return;
    const context = await coachingContext(req, req.params.id);
    if (!context) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    res.set('Cache-Control', 'no-store');
    res.json(coachingView(context));
  } catch (error) {
    logger.error('Tester coaching read failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

router.post('/session/calls/:id/coaching', callStartRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  try {
    if (replyRetryOff(res)) return;
    const context = await coachingContext(req, req.params.id);
    if (!context) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    try {
      const result = await startCoachedTesterCall(
        { session: context.session, rootCallId: context.root.id, coaching: context.corrections },
        context.deps
      );
      const fresh = await coachingContext(req, context.root.id);
      res.status(result.reused ? 200 : 201).json({ callId: result.call.id, reused: result.reused, ...(fresh ? coachingView(fresh) : {}) });
    } catch (error) {
      if (error instanceof TesterCoachedCallRefused) {
        res.status(409).json({ error: COACHED_REFUSAL_TEXT[error.code], code: error.code });
        return;
      }
      if (sendStateError(res, error)) return;
      logger.warn('Tester coached call start failed', {
        callflowEvent: 'tester.coached_call_start_failed',
        testerCallId: context.root.id,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      res.status(502).json({ error: 'The call could not be placed. Please try again.', code: 'dial_failed' });
    }
  } catch (error) {
    logger.error('Tester coached call failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

router.put('/session/calls/:id/feedback', publicApiRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  try {
    const call = await ownCall(req, req.params.id);
    if (!call) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const body = (req.body ?? {}) as { answers?: unknown; complete?: unknown };
    const program = testerProgramOf((req.tester as TesterSession).caseKey);
    const feedback = sanitizeCallFeedback(call.step, body.answers, program);
    const complete = body.complete === true;
    const saved = await saveTesterCallFeedback(store, call.id, feedback, {
      complete,
      missing: complete ? missingRequiredAnswers(testerCallQuestions(call.step, program), feedback.answers) : [],
      now: new Date(),
    });
    if (complete) await completeTesterStep(saved.call, callDeps(req));
    res.json({ session: await viewFor(saved.session) });
  } catch (error) {
    if (sendStateError(res, error)) return;
    logger.error('Tester feedback save failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

router.put('/session/calls/:id/annotations', publicApiRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  try {
    const call = await ownCall(req, req.params.id);
    if (!call || !call.transcriptId) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const transcript = await transcriptRepository.findById(call.transcriptId);
    const turnCount = transcriptTurnsFromMessages(transcript?.messages).length;
    const annotations = sanitizeTurnAnnotations((req.body ?? {}).annotations, turnCount);
    const saved = await saveTesterAnnotations(store, call.id, annotations);
    res.json({ annotations: saved.turnAnnotations });
  } catch (error) {
    if (sendStateError(res, error)) return;
    logger.error('Tester annotations save failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

/** Change the number Heather dials (a mistyped number, or another phone). */
router.put('/session/phone', phoneChangeRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  const session = req.tester as TesterSession;
  const phone = parseTesterPhone((req.body ?? {}).phone);
  if (!phone) {
    res.status(400).json({ error: 'Please enter a valid US mobile number.', field: 'phone' });
    return;
  }
  try {
    // A call that already ended must not block the change: bring calls up to date first.
    const deps = callDeps(req);
    const calls = await store.listCallsForSession(session.id);
    await Promise.all(calls.filter((call) => call.status === 'in_progress').map((call) => refreshTesterCall(call, deps)));
    // The same daily limit a sign-up has, so the edit cannot be used to ring many numbers.
    if (phone !== session.phone) {
      const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      if ((await store.countSessionsForPhoneSince(phone, dayAgo)) >= testerMaxSessionsPerPhonePerDay()) {
        res.status(429).json({ error: 'This number has already been used a few times today. Please try another.', code: 'phone_limit' });
        return;
      }
    }
    const updated = await changeTesterPhone(store, session.id, phone);
    logger.info('Tester changed the number to dial', { callflowEvent: 'tester.phone_changed', testerSessionId: session.id });
    res.json({ session: await viewFor(updated) });
  } catch (error) {
    if (sendStateError(res, error)) return;
    logger.error('Tester phone change failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

/**
 * Dec 7, 2026: pick another case for this run, on the case screen, before the
 * first call. A fresh synthetic patient is built for the new case and the run
 * moves onto it; nothing is dialed and it does not count as a new run.
 */
router.put('/session/case', caseChangeRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  const session = req.tester as TesterSession;
  const caseKey = parseTesterCaseKey((req.body ?? {}).caseKey);
  if (!caseKey) {
    res.status(400).json({ error: 'Please pick a case.', field: 'caseKey' });
    return;
  }
  try {
    if (testerCaseEntry(session.caseKey).key === caseKey) {
      res.json({ session: await viewFor(session) });
      return;
    }
    if (session.stage !== 'case' || (await store.listCallsForSession(session.id)).length > 0) {
      res.status(409).json({ error: 'The case can only be changed before the first call.', code: 'wrong_stage' });
      return;
    }
    const setup = await createTesterPatient(
      { testerSessionId: session.id, caseKey, firstName: session.firstName, lastName: session.lastName, now: new Date() },
      realTesterPatientDeps()
    );
    const updated = await changeTesterCase(store, session.id, {
      caseKey,
      patientId: setup.patient.id,
      patientProtocolId: setup.patientProtocolId,
    });
    logger.info('Tester changed the case', {
      callflowEvent: 'tester.case_changed',
      testerSessionId: session.id,
      previousPatientId: session.patientId,
      patientId: setup.patient.id,
    });
    res.json({ session: await viewFor(updated) });
  } catch (error) {
    if (sendStateError(res, error)) return;
    sendRunSetupError(res, error, 'tester.case_change_failed');
  }
});

/**
 * Dec 7, 2026: the tester's runs (same number and first name), newest first,
 * so they can see which cases they already played. Case, date and how far
 * each run got; never a transcript or another run's answers.
 */
router.get('/session/runs', publicApiRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  try {
    const current = req.tester as TesterSession;
    const sessions = await store.listSessionsForPhone(current.phone, 50);
    if (!sessions.some((session) => session.id === current.id)) sessions.push(current);
    const runs = await Promise.all(sessions.map(async (session) => ({ session, calls: await store.listCallsForSession(session.id) })));
    res.set('Cache-Control', 'no-store');
    res.json({ runs: buildTesterRunHistory(current, runs) });
  } catch (error) {
    logger.error('Tester run list failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

router.put('/session/final', publicApiRateLimit, requireTester, async (req: TesterRequest, res: Response) => {
  try {
    const body = (req.body ?? {}) as { answers?: unknown; complete?: unknown };
    const answers = sanitizeFinalFeedback(body.answers);
    const complete = body.complete === true;
    const session = await saveTesterFinalFeedback(store, (req.tester as TesterSession).id, answers, {
      complete,
      missing: complete ? missingRequiredAnswers(TESTER_FINAL_QUESTIONS, answers) : [],
      now: new Date(),
    });
    res.json({ session: await viewFor(session) });
  } catch (error) {
    if (sendStateError(res, error)) return;
    logger.error('Tester final save failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

router.get('/admin/sessions', requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const sessions = await testerRepository.listSessions(1000, 0);
    const [calls, escalations] = await Promise.all([
      testerRepository.listCallsForSessions(sessions.map((session) => session.id)),
      escalationsByPatient(sessions),
    ]);
    res.json({ funnel: testerFunnel(sessions), sessions: buildTesterAdminRows(sessions, calls, escalations) });
  } catch (error) {
    logger.error('Tester admin list failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

router.get('/admin/calls/:id/transcript', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const call = UUID_RE.test(req.params.id) ? await store.getCall(req.params.id) : null;
    if (!call || !call.transcriptId) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const session = await store.getSession(call.testerSessionId);
    const [transcript, escalations, sessionCalls] = await Promise.all([
      transcriptRepository.findById(call.transcriptId),
      escalationsFor(session?.patientId ?? null),
      store.listCallsForSession(call.testerSessionId),
    ]);
    res.set('Cache-Control', 'no-store');
    res.json({
      ...buildTesterTranscriptView(call, transcriptTurnsFromMessages(transcript?.messages)),
      alerts: alertsForCall(call, sessionCalls, escalations),
      answers: call.answers,
      verdicts: call.verdicts,
      overall: call.overall,
      wouldHaveSaidText: call.wouldHaveSaidText,
    });
  } catch (error) {
    logger.error('Tester admin transcript failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

/** Every "try a different reply" of the last 90 days (FEATURE_TESTER_REPLY_RETRY), one JSON line each. */
router.get('/admin/retries.jsonl', requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    if (replyRetryOff(res)) return;
    const rows = await testerReplyRetryRepository.listSince(new Date(Date.now() - 90 * 24 * 60 * 60 * 1000));
    const lines = rows.map((row) => ({
      ...retryView(row),
      testerSessionId: row.testerSessionId,
      testerCallId: row.testerCallId,
      model: row.model,
      promptSha: row.promptSha,
    }));
    res.set({
      'Content-Type': 'application/x-ndjson',
      'Content-Disposition': 'attachment; filename="tester-reply-retries.jsonl"',
      'Cache-Control': 'no-store',
    });
    res.send(lines.map((line) => JSON.stringify(line)).join('\n') + (lines.length > 0 ? '\n' : ''));
  } catch (error) {
    logger.error('Tester reply retries export failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});

router.get('/admin/export.jsonl', requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const sessions = await testerRepository.listSessions(1000, 0);
    const [calls, escalations] = await Promise.all([
      testerRepository.listCallsForSessions(sessions.map((session) => session.id)),
      escalationsByPatient(sessions),
    ]);
    const lines = buildTesterExportLines(sessions, calls, escalations);
    res.set({
      'Content-Type': 'application/x-ndjson',
      'Content-Disposition': 'attachment; filename="tester-labels.jsonl"',
      'Cache-Control': 'no-store',
    });
    res.send(lines.map((line) => JSON.stringify(line)).join('\n') + (lines.length > 0 ? '\n' : ''));
  } catch (error) {
    logger.error('Tester export failed', { errorName: error instanceof Error ? error.name : typeof error });
    res.status(500).json({ error: 'Something went wrong' });
  }
});
