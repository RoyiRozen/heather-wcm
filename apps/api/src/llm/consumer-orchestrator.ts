/**
 * Consumer orchestrator (Wave 4): the goal engine.
 *
 *   - approval gate over SMS: approvePendingAction / declinePendingAction
 *     (compare-and-set on the pending row) → executeApprovedAction, which is
 *     the ONLY place irreversible actions run and always passes through
 *     assertActionExecutable (approvedAt required).
 *   - per-goal planning on @openai/agents: one bounded run per tick with the
 *     consumer prompt + a goal block; tools = the consumer registry (source
 *     'orchestrator', approval-tier still never advertised) + text_user /
 *     set_next_wake / mark_goal_done / mark_goal_stalled.
 *   - the tick rides the existing every-minute pass (called from the
 *     /api/cron/protocol-executor route and the in-process scheduler in
 *     server.ts) — no second cron. Guards: per-patient daily action cap,
 *     maxTurns per run, skip goals waiting on the user, place due calls,
 *     expire approvals (one gentle re-ask, then stall).
 */

import { Agent, run, setDefaultOpenAIKey, setTracingDisabled, tool } from '@openai/agents';
import { createLogger } from '../../../../packages/common/src/logger';
import { createSMSClient } from '../../../../packages/transport/src/sms-client';
import { createOpenAIClient, type OpenAIClient } from '../../../../packages/models/src/openai-client';
import { buildConsumerSystemPrompt } from '../../../../packages/models/src/consumer-system-prompt';
import { getOpenAiApiBaseUrl } from '../../../../packages/common/src/region-config';
import { messageRepository } from '../../../../packages/storage/src/repositories/message-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { agentActionRepository, agentGoalRepository } from '../../../../packages/storage/src/repositories/agent-goal-repository';
import type { AgentAction, AgentGoal, Patient } from '../../../../packages/storage/src/db';
import { getConsumerCaseContext } from '../../../../packages/storage/src/lib/consumer-patient';
import {
  completeGoal,
  stallGoal,
  transitionGoalState,
  type StallReason,
} from '../../../../packages/triage/src/consumer-goal-state';
import { isFeatureEnabled } from '../lib/feature-flags';
import { getGoogleAccessToken, ConnectionUnavailable } from '../lib/connectors/connection-service';
import { createCalendarEvent } from '../lib/connectors/google-client';
import { scheduleOrPlaceClinicCall } from '../lib/consumer-clinic-call';
import { buildConsumerToolRuntime } from './consumer-chat';
import { executeConsumerTool, getConsumerChatTools, type ConsumerToolRuntime } from './consumer-tools';

const logger = createLogger('consumer-orchestrator');

export const DAILY_ACTION_CAP_PER_PATIENT = 60;
export const ORCHESTRATOR_MAX_TURNS = 8;
const DEFAULT_WAKE_ACTIVE_MS = 15 * 60_000;
const DEFAULT_WAKE_WAITING_MS = 6 * 60 * 60_000;

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

/** Text a consumer (persists the outbound message). Never throws. */
export async function textConsumer(patientId: string, body: string): Promise<boolean> {
  try {
    const patient = await patientRepository.findById(patientId);
    if (!patient?.phone || patient.optOutAt) return false;
    // Demo-org dial guard, reported through the existing "did not send" return.
    const { assertAutomatedContactAllowed } = await import(
      '../../../../packages/storage/src/lib/outbound-dial-target'
    );
    const demoGuard = await assertAutomatedContactAllowed({
      patientId,
      organizationId: patient.organizationId,
      to: patient.phone,
    });
    if (!demoGuard.allowed) {
      logger.warn('Consumer text blocked by the demo dial guard', { patientId, reason: demoGuard.reason });
      return false;
    }
    await messageRepository.create({ patientId, direction: 'outbound', content: body, channel: 'sms', createdAt: new Date() });
    const sms = createSMSClient();
    await sms.sendSMSWithRetry({ to: patient.phone, body });
    return true;
  } catch (error) {
    logger.error('textConsumer failed', error, { patientId });
    return false;
  }
}

// ---------------------------------------------------------------------------
// Approval gate
// ---------------------------------------------------------------------------

const YES_PATTERNS = /^(y|yes|yes please|yep|yeah|yup|ok|okay|sure|go ahead|do it|book it|call them|please do|confirm|approved?|go for it|sounds good|that works)\b[.!]*$/i;
const NO_PATTERNS = /^(n|no|nope|no thanks|not now|don'?t|do not|hold off|wait|cancel that|never ?mind|not yet|leave it|skip)\b[.!]*$/i;

export type ApprovalReplyKind = 'yes' | 'no' | 'other';

/** Pure: classify a reply to a pending approval card. */
export function classifyApprovalReply(text: string): ApprovalReplyKind {
  const t = text.trim().replace(/\s+/g, ' ');
  if (YES_PATTERNS.test(t)) return 'yes';
  if (NO_PATTERNS.test(t)) return 'no';
  return 'other';
}

/** Approve (compare-and-set) then execute. Returns the reply to text. */
export async function approvePendingAction(action: AgentAction, opts: { via: 'sms' | 'web'; response: string; now?: Date }): Promise<string> {
  const now = opts.now ?? new Date();
  if (action.approvalExpiresAt && action.approvalExpiresAt.getTime() < now.getTime()) {
    return "That request expired — tell me again what you'd like and I'll set it up fresh.";
  }
  const approved = await agentActionRepository.approve(action.id, { via: opts.via, response: opts.response, at: now });
  if (!approved) return "Looks like that one was already handled. What would you like next?";
  logger.info('Action approved', { actionId: action.id, type: action.type, via: opts.via });
  return executeApprovedAction(approved.id, { now });
}

/** Decline (compare-and-set) → goal back to options_presented, orchestrator revises. */
export async function declinePendingAction(action: AgentAction, opts: { via: 'sms' | 'web'; response: string; now?: Date }): Promise<string> {
  const now = opts.now ?? new Date();
  const declined = await agentActionRepository.decline(action.id, { via: opts.via, response: opts.response, at: now });
  if (!declined) return "Okay — that one was already handled. What would you like next?";
  const goal = await agentGoalRepository.findById(action.goalId);
  if (goal && goal.status === 'awaiting_approval') {
    await transitionGoalState(goal, 'options_presented', { nextActionAt: null, reason: 'approval declined' });
  }
  const what = action.type === 'call' ? "I won't call" : action.type === 'book' ? "I won't book that" : "I won't add that";
  return `No problem — ${what}. Want me to try a different clinic, another time, or leave it for now?`;
}

/**
 * Execute an approved action. The approval gate is enforced by
 * assertActionExecutable inside each executor (markExecuting throws for an
 * unapproved needs-approval row). Returns the reply to text the user.
 */
export async function executeApprovedAction(actionId: string, opts?: { now?: Date }): Promise<string> {
  const now = opts?.now ?? new Date();
  const action = await agentActionRepository.findById(actionId);
  if (!action) return "That step is no longer available.";
  const goal = await agentGoalRepository.findById(action.goalId);
  if (!goal) return "That step is no longer available.";

  switch (action.type) {
    case 'call':
    case 'book': {
      const placed = await scheduleOrPlaceClinicCall(action.id, { now });
      if (placed.status !== 'skipped') {
        await agentGoalRepository.setNextActionAt(goal.id, placed.scheduledFor ?? new Date(now.getTime() + 20 * 60_000));
      }
      return placed.message;
    }
    case 'calendar_event':
      return executeCalendarEvent(action, goal, now);
    default:
      return "Done.";
  }
}

async function executeCalendarEvent(action: AgentAction, goal: AgentGoal, now: Date): Promise<string> {
  const started = await agentActionRepository.markExecuting(action.id, now); // throws if unapproved
  if (!started) return 'That one is already in progress.';
  const input = (action.input ?? {}) as Record<string, any>;
  try {
    const token = await getGoogleAccessToken(goal.patientId, 'google_calendar');
    const start = new Date(input.start);
    const end = input.end ? new Date(input.end) : new Date(start.getTime() + Number(input.durationMinutes ?? 60) * 60_000);
    if (Number.isNaN(start.getTime())) throw new Error('bad start time');
    const patient = await patientRepository.findById(goal.patientId);
    const tz = getConsumerCaseContext(patient)?.timezone || 'America/New_York';
    const bring: string[] = Array.isArray(input.bring) ? input.bring : [];
    const description = [
      input.notes ? String(input.notes) : null,
      input.phone ? `Clinic phone: ${input.phone}` : null,
      input.referringProvider ? `Referred by: ${input.referringProvider}` : null,
      bring.length ? `Bring: ${bring.join(', ')}` : null,
      input.referralLink ? `Referral: ${input.referralLink}` : null,
      'Added by Heather (MedComm).',
    ]
      .filter(Boolean)
      .join('\n');
    const event = await createCalendarEvent(token, {
      summary: String(input.title ?? 'Appointment'),
      description,
      location: input.location ? String(input.location) : undefined,
      start,
      end,
      timeZone: tz,
      attendeeEmail: input.attendeeEmail,
      reminderMinutes: [24 * 60, 120],
    });
    await agentActionRepository.complete(action.id, { output: { eventId: event.id, htmlLink: event.htmlLink ?? null }, externalRef: event.id, at: now });
    await agentGoalRepository.mergeContext(goal.id, { calendarEvent: { id: event.id, htmlLink: event.htmlLink ?? null, start: event.start, end: event.end } });
    if (goal.status === 'booked') await completeGoal(goal, { reason: 'calendar event created' });
    const when = start.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: tz });
    return `On your calendar: ${input.title ?? 'Appointment'} — ${when}${input.location ? `, ${input.location}` : ''}.${bring.length ? ` Bring: ${bring.join(', ')}.` : ''}${event.htmlLink ? ` ${event.htmlLink}` : ''}`;
  } catch (error) {
    if (error instanceof ConnectionUnavailable) {
      await agentActionRepository.fail(action.id, { error: `calendar ${error.reason}` });
      await stallGoal(goal, error.reason === 'expired' ? 'connection_expired' : 'connection_missing');
      return "I couldn't reach your calendar — reconnect it and I'll add the appointment right away.";
    }
    await agentActionRepository.fail(action.id, { error: error instanceof Error ? error.message : String(error) });
    return "I couldn't add that to your calendar just now — I'll retry shortly.";
  }
}

// ---------------------------------------------------------------------------
// Planning agent
// ---------------------------------------------------------------------------

let agentsConfigured = false;
function ensureAgentsSdk(): void {
  if (agentsConfigured) return;
  const apiKey = process.env.OPENAI_API_KEY;
  if (apiKey) setDefaultOpenAIKey(apiKey);
  if (!process.env.OPENAI_BASE_URL) process.env.OPENAI_BASE_URL = getOpenAiApiBaseUrl();
  setTracingDisabled(true);
  agentsConfigured = true;
}

export interface OrchestratorRunResult {
  goalId: string;
  turns: number;
  toolNames: string[];
  textedUser: boolean;
  nextActionAt: Date | null;
  finalStatus: string;
  note?: string;
}

/** Runner seam so the sim / tests can drive the loop without a model. */
export type AgentRunner = (args: {
  instructions: string;
  tools: Array<{ name: string; description: string; parameters: Record<string, unknown>; execute: (args: Record<string, unknown>) => Promise<string> }>;
  input: string;
  maxTurns: number;
}) => Promise<{ finalOutput: string; toolNames: string[] }>;

const defaultAgentRunner: AgentRunner = async ({ instructions, tools, input, maxTurns }) => {
  ensureAgentsSdk();
  const toolNames: string[] = [];
  const agent = new Agent({
    name: 'Heather goal agent',
    instructions,
    model: process.env.CONSUMER_ORCHESTRATOR_MODEL || process.env.OPENAI_MODEL || 'gpt-5.6-sol',
    tools: tools.map((t) =>
      tool({
        name: t.name,
        description: t.description,
        parameters: t.parameters as any,
        strict: false,
        execute: async (args: unknown) => {
          toolNames.push(t.name);
          return t.execute((args ?? {}) as Record<string, unknown>);
        },
      })
    ),
  });
  const result = await run(agent, input, { maxTurns });
  return { finalOutput: typeof result.finalOutput === 'string' ? result.finalOutput : '', toolNames };
};

function goalBlock(goal: AgentGoal, pending: AgentAction | undefined): string {
  const ctx = (goal.context ?? {}) as Record<string, unknown>;
  const compact = {
    referral: ctx.referral,
    chosenOption: ctx.chosenOption,
    preferences: ctx.preferences,
    freeSlots: Array.isArray(ctx.freeSlots) ? (ctx.freeSlots as unknown[]).slice(0, 8) : undefined,
    clinicInfo: ctx.clinicInfo,
    offeredSlots: ctx.offeredSlots,
    booking: ctx.booking,
    calendarEvent: ctx.calendarEvent,
    requirements: ctx.requirements,
    lastCallOutcome: ctx.lastCallOutcome,
    nextCallAt: ctx.nextCallAt,
    lastTransition: ctx.lastTransition,
  };
  return [
    '=== YOUR GOAL RIGHT NOW ===',
    `You own this goal: "${goal.goalText}" (id ${goal.id}, kind ${goal.kind}, status ${goal.status}, autonomy ${goal.autonomyLevel}).`,
    'Optimize for getting them into the appointment they want at the fastest, easiest time. Plan the next useful step, do it with your tools, and STOP.',
    pending
      ? `A YES/NO is pending from the user: "${String((pending.input as Record<string, unknown>).summary ?? pending.type)}". Do NOT ask again and do NOT act on it — set_next_wake and stop.`
      : '',
    'Rules for this run:',
    '- Never place a call, book, or write to their calendar yourself — request_approval creates the card; the user\'s YES executes it.',
    '- If you need something only they know (which option, when they are free, insurance), text_user ONE short question, then set_next_wake(360) and stop.',
    '- If nothing can move until an outside event (approval, a scheduled call, a reconnect), set_next_wake and stop. Do not text the user just to say you are waiting.',
    '- If status is booked and there is no calendarEvent yet: request_approval(calendar_event) with title/start/end/location/bring — unless the booking approval already covered it (input.coversCalendar) in which case call add_calendar_event_now.',
    '- If everything is done, mark_goal_done with a one-line summary for the user.',
    `Goal context (JSON): ${JSON.stringify(compact).slice(0, 4000)}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * One bounded planning run for a goal. Wraps the registry tools plus the four
 * orchestrator-only tools; the model's plain final output is NOT sent — only
 * text_user sends texts (so a chatty model can't spam the user).
 */
export async function runOrchestratorForGoal(
  goal: AgentGoal,
  deps: { openaiClient: OpenAIClient; agentRunner?: AgentRunner; now?: Date }
): Promise<OrchestratorRunResult> {
  const now = deps.now ?? new Date();
  const patient = await patientRepository.findById(goal.patientId);
  if (!patient) {
    await agentGoalRepository.recordRun(goal.id, { at: now, nextActionAt: null });
    return { goalId: goal.id, turns: 0, toolNames: [], textedUser: false, nextActionAt: null, finalStatus: goal.status, note: 'no patient' };
  }
  const runtime = await buildConsumerToolRuntime({ patient, organizationId: goal.organizationId, openaiClient: deps.openaiClient, source: 'orchestrator', now });
  const pending = await agentActionRepository.findPendingApprovalForPatient(patient.id);
  const pendingForGoal = pending && pending.goalId === goal.id ? pending : undefined;

  const instructions = buildConsumerSystemPrompt({
    context: {
      firstName: patient.firstName || 'there',
      connections: runtime.connections,
      activeGoals: runtime.activeGoals.map((g) => ({ id: g.id, kind: g.kind, goalText: g.goalText, status: g.status })),
      emergencyContactCount: runtime.emergencyContactCount,
      pendingApproval: runtime.pendingApprovalSummary ? { summary: runtime.pendingApprovalSummary } : null,
    },
    language: 'en',
    channel: 'sms',
    extraSections: [goalBlock(goal, pendingForGoal)],
  });

  let nextWake: Date | null | undefined;
  let textedUser = false;
  let terminal = false;

  const registryTools = getConsumerChatTools(runtime).map((t) => ({
    name: t.function.name,
    description: t.function.description ?? '',
    parameters: (t.function.parameters ?? { type: 'object', properties: {} }) as Record<string, unknown>,
    execute: async (args: Record<string, unknown>) => (await executeConsumerTool(t.function.name, JSON.stringify(args), runtime)).result,
  }));

  const orchestratorTools = [
    {
      name: 'text_user',
      description: 'Send ONE short SMS to the user (a question or an update). Use sparingly — never just to say you are waiting.',
      parameters: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
      execute: async (args: Record<string, unknown>) => {
        const body = String(args.message ?? '').trim().slice(0, 900);
        if (!body) return 'empty message not sent';
        const ok = await textConsumer(patient.id, body);
        if (ok) {
          textedUser = true;
          await agentActionRepository.create({ goalId: goal.id, patientId: patient.id, type: 'user_message', status: 'succeeded', input: { message: body }, completedAt: now });
        }
        return ok ? 'sent' : 'not sent (opted out or SMS failure)';
      },
    },
    {
      name: 'set_next_wake',
      description: 'When should you look at this goal again? Minutes from now (15–1440). Use 360 when waiting on the user, 1440 when waiting a day.',
      parameters: { type: 'object', properties: { minutes: { type: 'integer', minimum: 15, maximum: 1440 } }, required: ['minutes'] },
      execute: async (args: Record<string, unknown>) => {
        const minutes = Math.min(1440, Math.max(15, Number(args.minutes ?? 360)));
        nextWake = new Date(now.getTime() + minutes * 60_000);
        return `next wake in ${minutes} min`;
      },
    },
    {
      name: 'add_calendar_event_now',
      description: 'ONLY when the user already approved the booking (approval covers the calendar entry): add the booked appointment to their calendar with what to bring.',
      parameters: {
        type: 'object',
        properties: { title: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, location: { type: 'string' }, phone: { type: 'string' }, bring: { type: 'array', items: { type: 'string' } }, notes: { type: 'string' } },
        required: ['title', 'start'],
      },
      execute: async (args: Record<string, unknown>) => {
        const fresh = await agentGoalRepository.findById(goal.id);
        if (!fresh || fresh.status !== 'booked') return 'refused: goal is not booked';
        // The booking approval (approvedAt on the book/call action) covers the calendar write.
        const bookingApproval = (await agentActionRepository.listByGoal(goal.id)).find((a) => (a.type === 'book' || a.type === 'call') && a.approvedAt);
        if (!bookingApproval?.approvedAt) return 'refused: no approved booking on this goal — use request_approval(calendar_event)';
        const action = await agentActionRepository.create({
          goalId: goal.id,
          patientId: patient.id,
          type: 'calendar_event',
          needsApproval: true,
          status: 'approved',
          approvedAt: bookingApproval.approvedAt,
          approvedVia: bookingApproval.approvedVia ?? 'sms',
          approvalResponse: `inherited from ${bookingApproval.id}`,
          input: { ...args, coversCalendar: true },
        });
        const reply = await executeApprovedAction(action.id, { now });
        const ok = await textConsumer(patient.id, reply);
        textedUser = textedUser || ok;
        return reply;
      },
    },
    {
      name: 'mark_goal_done',
      description: 'The goal is complete. Provide the one-line summary the user will get.',
      parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
      execute: async (args: Record<string, unknown>) => {
        const fresh = await agentGoalRepository.findById(goal.id);
        if (!fresh) return 'goal missing';
        const done = await completeGoal(fresh, { reason: 'agent marked done' });
        if (done) {
          terminal = true;
          const ok = await textConsumer(patient.id, String(args.summary ?? 'All set.').slice(0, 600));
          textedUser = textedUser || ok;
          return 'done';
        }
        return 'could not mark done from this status';
      },
    },
    {
      name: 'mark_goal_stalled',
      description: 'Park the goal because it cannot proceed (reason: needs_user_input | connection_missing | clinic_unreachable | no_response). Text the user first if they need to do something.',
      parameters: { type: 'object', properties: { reason: { type: 'string', enum: ['needs_user_input', 'connection_missing', 'clinic_unreachable', 'no_response'] }, note: { type: 'string' } }, required: ['reason'] },
      execute: async (args: Record<string, unknown>) => {
        const fresh = await agentGoalRepository.findById(goal.id);
        if (!fresh) return 'goal missing';
        const stalled = await stallGoal(fresh, String(args.reason) as StallReason, { note: typeof args.note === 'string' ? args.note : undefined });
        terminal = Boolean(stalled);
        return stalled ? 'stalled' : 'could not stall';
      },
    },
  ];

  const runner = deps.agentRunner ?? defaultAgentRunner;
  let toolNames: string[] = [];
  let note: string | undefined;
  try {
    const result = await runner({
      instructions,
      tools: [...registryTools, ...orchestratorTools],
      input: `Take the next step for goal ${goal.id} now. Current status: ${goal.status}. Local time: ${now.toISOString()}.`,
      maxTurns: ORCHESTRATOR_MAX_TURNS,
    });
    toolNames = result.toolNames;
  } catch (error) {
    note = error instanceof Error ? error.message : String(error);
    logger.error('Orchestrator run failed', error, { goalId: goal.id });
  }

  const fresh = (await agentGoalRepository.findById(goal.id)) ?? goal;
  const waiting = fresh.status === 'awaiting_approval' || fresh.status === 'stalled' || Boolean(pendingForGoal);
  let nextActionAt: Date | null;
  if (terminal || fresh.status === 'done' || fresh.status === 'cancelled' || fresh.status === 'stalled') nextActionAt = null;
  else if (nextWake !== undefined) nextActionAt = nextWake;
  else if (fresh.nextActionAt && fresh.nextActionAt.getTime() > now.getTime()) nextActionAt = fresh.nextActionAt; // e.g. a scheduled call
  else nextActionAt = new Date(now.getTime() + (waiting ? DEFAULT_WAKE_WAITING_MS : DEFAULT_WAKE_ACTIVE_MS));
  await agentGoalRepository.recordRun(goal.id, { at: now, nextActionAt });

  logger.info('Orchestrator run finished', { goalId: goal.id, status: fresh.status, toolNames, textedUser, nextActionAt: nextActionAt?.toISOString() ?? null, note });
  return { goalId: goal.id, turns: toolNames.length, toolNames, textedUser, nextActionAt, finalStatus: fresh.status, note };
}

// ---------------------------------------------------------------------------
// Tick
// ---------------------------------------------------------------------------

export interface OrchestratorTickSummary {
  goalsDue: number;
  goalsRun: number;
  callsPlaced: number;
  approvalsExpired: number;
  skippedCap: number;
  errors: number;
}

/** Approval expiry: one gentle re-ask (new 24h card), then stall. */
async function sweepExpiredApprovals(now: Date): Promise<number> {
  const expired = await agentActionRepository.expirePendingApprovals(now);
  for (const action of expired) {
    const goal = await agentGoalRepository.findById(action.goalId);
    if (!goal) continue;
    const input = (action.input ?? {}) as Record<string, unknown>;
    if (!input.reasked) {
      const reask = await agentActionRepository.create({
        goalId: goal.id,
        patientId: goal.patientId,
        type: action.type,
        needsApproval: true,
        status: 'pending_approval',
        input: { ...input, reasked: true, reaskOf: action.id },
        approvalRequestedAt: now,
        approvalExpiresAt: new Date(now.getTime() + 24 * 3_600_000),
      });
      await textConsumer(goal.patientId, `Just checking — still want me to ${String(input.summary ?? action.type).replace(/^./, (c) => c.toLowerCase())}? Reply YES or NO.`);
      logger.info('Approval re-asked once', { goalId: goal.id, actionId: reask.id });
    } else {
      await stallGoal(goal, 'approval_expired', { note: 'no answer to re-ask' });
      await textConsumer(goal.patientId, "I'll leave this here for now — text me anytime and I'll pick it back up.");
    }
  }
  return expired.length;
}

/**
 * The every-minute pass. Safe to call from both the cron route and the
 * in-process scheduler; no-op when the flag is off.
 */
export async function runConsumerOrchestratorTick(opts?: {
  now?: Date;
  limit?: number;
  openaiClient?: OpenAIClient;
  agentRunner?: AgentRunner;
}): Promise<OrchestratorTickSummary> {
  const summary: OrchestratorTickSummary = { goalsDue: 0, goalsRun: 0, callsPlaced: 0, approvalsExpired: 0, skippedCap: 0, errors: 0 };
  if (!isFeatureEnabled('FEATURE_CONSUMER_AGENT')) return summary;
  const now = opts?.now ?? new Date();

  try {
    summary.approvalsExpired = await sweepExpiredApprovals(now);
  } catch (error) {
    summary.errors += 1;
    logger.error('Approval expiry sweep failed', error);
  }

  // Due approved calls (scheduled for clinic hours) — placement is deterministic, no model.
  try {
    for (const action of await agentActionRepository.findApprovedDue(now, 10)) {
      if (action.type === 'calendar_event') continue; // executed inline at approval time
      const placed = await scheduleOrPlaceClinicCall(action.id, { now });
      if (placed.status === 'placed') summary.callsPlaced += 1;
    }
  } catch (error) {
    summary.errors += 1;
    logger.error('Due-call placement failed', error);
  }

  const due = await agentGoalRepository.findDue(now, { limit: opts?.limit ?? 5 });
  summary.goalsDue = due.length;
  if (due.length === 0) return summary;

  let openaiClient = opts?.openaiClient;
  if (!openaiClient) {
    try {
      openaiClient = createOpenAIClient();
    } catch (error) {
      logger.error('Orchestrator tick: no OpenAI client', error);
      summary.errors += 1;
      return summary;
    }
  }

  for (const goal of due) {
    try {
      const since = new Date(now.getTime() - 24 * 3_600_000);
      const count = await agentActionRepository.countCreatedSince(goal.patientId, since);
      if (count >= DAILY_ACTION_CAP_PER_PATIENT) {
        summary.skippedCap += 1;
        await agentGoalRepository.setNextActionAt(goal.id, new Date(now.getTime() + 6 * 3_600_000));
        logger.warn('Orchestrator: daily action cap reached', { goalId: goal.id, patientId: goal.patientId, count });
        continue;
      }
      await runOrchestratorForGoal(goal, { openaiClient, agentRunner: opts?.agentRunner, now });
      summary.goalsRun += 1;
    } catch (error) {
      summary.errors += 1;
      logger.error('Orchestrator: goal run failed', error, { goalId: goal.id });
      await agentGoalRepository.setNextActionAt(goal.id, new Date(now.getTime() + 30 * 60_000)).catch(() => undefined);
    }
  }
  return summary;
}

export type { ConsumerToolRuntime, Patient };
