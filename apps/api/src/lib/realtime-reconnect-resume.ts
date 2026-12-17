/**
 * What a fresh OpenAI Realtime session needs after a mid-call reconnect.
 *
 * Sept 29, 2026 (session 05977a0a, in-ED teach-back): OpenAI closed the socket
 * (1006) while the patient was answering. The reconnect opened a NEW session
 * that had the prompt but none of the conversation, so when the patient said
 * "Heather?" she started the call over at the first home medicine. This builds
 * the one system message that tells the new session the call is already under
 * way and what was said. Pure: no I/O, no clock.
 */

import type { ConversationTurn } from '../llm/streamRouter';

export const RECONNECT_RESUME_MAX_TURNS = 40;
export const RECONNECT_RESUME_MAX_TURN_CHARS = 600;
export const RECONNECT_RESUME_MAX_TRANSCRIPT_CHARS = 12_000;

export interface ReconnectResumeState {
  /** The caller had started talking and the old session never finished hearing it. */
  callerWasSpeaking: boolean;
  /** A reply was still being generated when the line dropped. */
  assistantWasCutOff: boolean;
  /** What that cut-off reply had said so far, if anything. */
  assistantDraft?: string;
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > RECONNECT_RESUME_MAX_TURN_CHARS
    ? `${flat.slice(0, RECONNECT_RESUME_MAX_TURN_CHARS - 1).trimEnd()}…`
    : flat;
}

/**
 * The spoken turns so far, newest kept when over budget, oldest first. Null when
 * nothing has been said yet (a drop during the opening), in which case the new
 * session starting fresh is correct.
 */
export function buildReconnectResumeContext(
  history: ReadonlyArray<Pick<ConversationTurn, 'role' | 'content'>>,
  state: ReconnectResumeState
): string | null {
  const lines = history
    .filter((turn) => turn.role === 'user' || turn.role === 'assistant')
    .map((turn) => ({ role: turn.role, text: clip(turn.content ?? '') }))
    .filter((turn) => turn.text.length > 0)
    .slice(-RECONNECT_RESUME_MAX_TURNS)
    .map((turn) => `${turn.role === 'assistant' ? 'You' : 'Caller'}: ${turn.text}`);
  const draft = state.assistantWasCutOff ? clip(state.assistantDraft ?? '') : '';
  if (draft) lines.push(`You (cut off mid-reply): ${draft}`);

  if (lines.length === 0) return null;

  let total = lines.reduce((sum, line) => sum + line.length + 1, 0);
  while (lines.length > 1 && total > RECONNECT_RESUME_MAX_TRANSCRIPT_CHARS) {
    total -= (lines.shift()?.length ?? 0) + 1;
  }

  const situation = [
    state.callerWasSpeaking
      ? 'The caller was talking when the line dropped, and you did not hear what they said.'
      : null,
    state.assistantWasCutOff
      ? 'You were speaking when the line dropped, so the caller may not have heard the end of it.'
      : null,
  ].filter(Boolean);

  return [
    'The phone connection to this call dropped for a few seconds and is back now. This is the same call, already in progress, with the same person. Do not greet them or introduce yourself again, and do not start the call over. Everything in the conversation below has already happened; do not go back over anything already covered unless the caller asks.',
    ...situation,
    'The next time you speak, say in a few words that the line cut out for a moment, then continue from where the conversation left off: if the caller was answering, ask them to say it again; if you had just asked a question, ask it again briefly.',
    '',
    'Conversation so far, oldest first:',
    ...lines,
  ].join('\n');
}
