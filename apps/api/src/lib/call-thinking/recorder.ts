/**
 * What steered Heather on a call (FEATURE_CALL_THINKING, off by default): the
 * ONE writer of call_thinking_events (migration 0135).
 *
 * Listen-only, like the call-task and call-hint trackers: flag first (off = no
 * listener, no row, no I/O), every handler synchronous inside try/catch, every
 * write fire-and-forget on a per-call chain so rows land in order. Nothing
 * here can change what Heather hears or says, or delay the call.
 *
 * What is recorded per call:
 *   prompt  the opening prompt and every later instructions update (sha256 per
 *           update; the full text once per distinct prompt on the call)
 *   tool    each tool Heather ran, with capped arguments and answer
 *   nudge   each system nudge (a response requested for a reason, a resume
 *           context); the nudge text when there is one
 *   event   identity confirmed / failed, emergency instruction settled, call ended
 *   said    one marker per Heather line: sha256 of the line, never the words
 */

import { createLogger } from '../../../../../packages/common/src/logger';
import { callThinkingRepository } from '../../../../../packages/storage/src/repositories/call-thinking-repository';
import type { NewCallThinkingEventRow } from '../../../../../packages/storage/src/schema';
import { isFeatureEnabled } from '../feature-flags';
import { compactJson, isRecordedNudgeReason, sha256, UNSTORED_ARGUMENT_TOOLS, type CallThinkingKind } from './model';

const logger = createLogger('call-thinking');

export type CallThinkingChannel = 'voice' | 'web';

interface CallRecord {
  sessionId: string;
  patientId: string | null;
  channel: CallThinkingChannel;
  transcriptId: string | null;
  seq: number;
  lastPromptSha: string | null;
  storedShas: Set<string>;
  chain: Promise<void>;
  failed: boolean;
}

export interface CallThinkingStore {
  insert(row: NewCallThinkingEventRow): Promise<void>;
  attachTranscript(sessionId: string, transcriptId: string): Promise<void>;
}

let store: CallThinkingStore = callThinkingRepository;
const calls = new Map<string, CallRecord>();

/** Tests only. */
export function setCallThinkingStoreForTests(next: CallThinkingStore | null): void {
  store = next ?? callThinkingRepository;
  calls.clear();
}

function enqueue(call: CallRecord, work: () => Promise<void>): void {
  call.chain = call.chain.then(work).catch((error) => {
    if (call.failed) return;
    call.failed = true;
    logger.warn('Call thinking write failed (non-blocking)', {
      sessionId: call.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

function write(
  call: CallRecord,
  kind: CallThinkingKind,
  fields: { trigger?: string | null; promptSha?: string | null; body?: string | null; detail?: Record<string, unknown> | null }
): void {
  call.seq += 1;
  const row: NewCallThinkingEventRow = {
    sessionId: call.sessionId,
    transcriptId: call.transcriptId,
    patientId: call.patientId,
    channel: call.channel,
    seq: call.seq,
    at: new Date(),
    kind,
    trigger: fields.trigger ? fields.trigger.slice(0, 80) : null,
    promptSha: fields.promptSha ?? null,
    body: fields.body ?? null,
    detail: fields.detail ?? null,
  };
  enqueue(call, () => store.insert(row));
}

function promptRow(call: CallRecord, trigger: string, instructions: string, toolNames?: readonly string[]): void {
  const sha = sha256(instructions);
  if (sha === call.lastPromptSha) return;
  call.lastPromptSha = sha;
  const firstTime = !call.storedShas.has(sha);
  call.storedShas.add(sha);
  write(call, 'prompt', {
    trigger,
    promptSha: sha,
    body: firstTime ? instructions : null,
    detail: toolNames ? { tools: [...toolNames].slice(0, 80) } : null,
  });
}

type RouterPayload = Record<string, unknown> | undefined;
type RouterLike = { on: (event: string, handler: (payload: RouterPayload) => void) => unknown };

function str(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function onRouter(call: CallRecord, event: string, payload: RouterPayload): void {
  if (!calls.has(call.sessionId)) return;
  const transcriptId = str(payload?.transcriptId);
  if (transcriptId && !call.transcriptId) noteTranscript(call, transcriptId);
  switch (event) {
    case 'function_call_complete':
    case 'function_call_error': {
      const tool = str(payload?.functionName) ?? 'unknown_tool';
      const hideArgs = UNSTORED_ARGUMENT_TOOLS.has(tool);
      write(call, 'tool', {
        trigger: tool,
        detail: {
          tool,
          ok: event === 'function_call_complete',
          args: hideArgs ? '(not stored)' : compactJson(payload?.arguments, 600),
          answer:
            event === 'function_call_complete'
              ? compactJson(payload?.result, 900)
              : compactJson(payload?.error, 300),
        },
      });
      return;
    }
    case 'response_complete': {
      const text = typeof payload?.fullText === 'string' ? payload.fullText : '';
      write(call, 'said', { detail: { sha: sha256(text.trim()) } });
      return;
    }
    case 'identity_verified':
    case 'identity_failed':
    case 'emergency_instruction_settled':
    case 'conversation_ended':
      write(call, 'event', { trigger: event });
      return;
    default:
      return;
  }
}

function noteTranscript(call: CallRecord, transcriptId: string): void {
  if (call.transcriptId === transcriptId) return;
  call.transcriptId = transcriptId;
  const { sessionId } = call;
  enqueue(call, () => store.attachTranscript(sessionId, transcriptId));
}

/**
 * Start recording a call and wire it to the call's router. Flag first: off =
 * nothing subscribes and every other function here is a no-op for the call.
 * Records the opening prompt the call starts with.
 */
export function attachCallThinkingTracker(
  router: RouterLike,
  ctx: { sessionId: string; channel: CallThinkingChannel; patientId?: string | null; openingPrompt?: string | null }
): boolean {
  try {
    if (!isFeatureEnabled('FEATURE_CALL_THINKING')) return false;
    if (calls.has(ctx.sessionId)) return true;
    const call: CallRecord = {
      sessionId: ctx.sessionId,
      patientId: ctx.patientId ?? null,
      channel: ctx.channel,
      transcriptId: null,
      seq: 0,
      lastPromptSha: null,
      storedShas: new Set(),
      chain: Promise.resolve(),
      failed: false,
    };
    calls.set(ctx.sessionId, call);
    if (ctx.openingPrompt) promptRow(call, 'opening', ctx.openingPrompt);
    for (const event of [
      'function_call_complete',
      'function_call_error',
      'response_complete',
      'identity_verified',
      'identity_failed',
      'emergency_instruction_settled',
      'conversation_ended',
    ]) {
      router.on(event, (payload) => {
        try {
          onRouter(call, event, payload);
        } catch {
          /* never affects the call */
        }
      });
    }
    return true;
  } catch (error) {
    logger.warn('Call thinking tracker not attached (non-blocking)', {
      sessionId: ctx.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Every instructions update the call sends (the engines' one chokepoint). */
export function recordCallThinkingPrompt(
  sessionId: string,
  trigger: string,
  instructions: string,
  toolNames?: readonly string[]
): void {
  try {
    const call = calls.get(sessionId);
    if (!call || typeof instructions !== 'string' || !instructions) return;
    promptRow(call, trigger, instructions, toolNames);
  } catch {
    /* never affects the call */
  }
}

/** A system nudge: a response requested for a reason, or a resume context. */
export function recordCallThinkingNudge(sessionId: string, reason: string, text?: string | null): void {
  try {
    const call = calls.get(sessionId);
    if (!call || !reason || !isRecordedNudgeReason(reason)) return;
    write(call, 'nudge', { trigger: reason, body: text ? text.slice(0, 4000) : null });
  } catch {
    /* never affects the call */
  }
}

/** The call's transcript now exists: tie every row (past and future) to it. */
export function noteCallThinkingTranscript(sessionId: string, transcriptId: string | null | undefined): void {
  try {
    const call = calls.get(sessionId);
    if (!call || !transcriptId) return;
    noteTranscript(call, transcriptId);
  } catch {
    /* never affects the call */
  }
}

/** The call ended: last transcript link, then forget the call once its writes land. */
export function endCallThinking(sessionId: string, transcriptId?: string | null): void {
  try {
    const call = calls.get(sessionId);
    if (!call) return;
    if (transcriptId) noteTranscript(call, transcriptId);
    calls.delete(sessionId);
  } catch {
    /* never affects the call */
  }
}

/** Tests only: wait for a call's queued writes. */
export async function flushCallThinkingForTests(sessionId: string): Promise<void> {
  const call = calls.get(sessionId);
  if (call) await call.chain;
}
