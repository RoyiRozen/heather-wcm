/**
 * /try coached re-calls (FEATURE_TESTER_REPLY_RETRY): the pure rules.
 *
 * After a tester call ends, the tester can have Heather call again with their
 * corrections: the versions of her lines they rated "Better" (reply retries)
 * on that call or on its earlier coached re-calls. Tries with a safety flag are
 * left out even when rated better. Up to 3 coached re-calls per call; they are
 * extra calls (no stage move, no try used, no questions).
 *
 * The block below is appended to Heather's instructions on that call only. It
 * names the moments and the preferred wording as examples; her clinical and
 * safety rules always come first.
 */
import type { TesterCoachingCorrection, TesterReplyRetryRow } from '../../../../../packages/storage/src/schema';
import { LINE_KIND_LABELS, RETRY_CHIPS, type TesterRetryLineKind } from './reply-retry-model';

export const MAX_COACHED_CALLS_PER_CALL = 3;
export const MAX_CORRECTIONS_PER_CALL = 10;
const TEXT_MAX = 400;

const CHIP_INSTRUCTION = new Map(RETRY_CHIPS.map((chip) => [chip.id, chip.instruction]));

type RetryLike = Pick<
  TesterReplyRetryRow,
  'id' | 'testerCallId' | 'turnIdx' | 'lineKind' | 'mode' | 'chips' | 'direction' | 'originalText' | 'newText' | 'safetyFlags' | 'verdict' | 'createdAt'
>;

/**
 * The corrections a coached re-call carries: tries rated "Better" with no
 * safety flag; the newest one per line; the newest 10 overall, oldest first.
 */
export function correctionsFromRetries(rows: readonly RetryLike[]): TesterCoachingCorrection[] {
  const newestPerLine = new Map<string, RetryLike>();
  for (const row of rows) {
    if (row.verdict !== 'better') continue;
    if (Array.isArray(row.safetyFlags) && row.safetyFlags.length > 0) continue;
    const key = `${row.testerCallId}:${row.turnIdx}`;
    const seen = newestPerLine.get(key);
    if (!seen || new Date(row.createdAt).getTime() >= new Date(seen.createdAt).getTime()) newestPerLine.set(key, row);
  }
  return [...newestPerLine.values()]
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
    .slice(-MAX_CORRECTIONS_PER_CALL)
    .map((row) => ({
      retryId: row.id,
      lineKind: row.lineKind,
      originalText: row.originalText,
      newText: row.newText,
      mode: row.mode,
      asked: (Array.isArray(row.chips) ? row.chips : [])
        .map((id) => CHIP_INSTRUCTION.get(id))
        .filter((text): text is string => Boolean(text)),
      direction: row.direction ?? null,
    }));
}

/** One line of text for the prompt: no line breaks, no double quotes, capped. */
function flat(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/"/g, "'").trim().slice(0, TEXT_MAX);
}

/** The block appended to Heather's instructions on a coached re-call ('' when there is nothing to add). */
export function buildCoachingBlock(corrections: readonly TesterCoachingCorrection[] | null | undefined): string {
  const list = (corrections ?? []).filter((c) => c && typeof c.newText === 'string' && c.newText.trim()).slice(0, MAX_CORRECTIONS_PER_CALL);
  if (list.length === 0) return '';
  const items = list.map((c, index) => {
    const kind = LINE_KIND_LABELS[c.lineKind as TesterRetryLineKind] ?? 'Reply';
    const lines = [
      `${index + 1}. ${kind}.`,
      `   Earlier you said: "${flat(c.originalText)}"`,
      `   Say it more like: "${flat(c.newText)}"`,
    ];
    const asked = [...(c.asked ?? []).map(flat), ...(c.direction ? [`the reviewer's words: "${flat(c.direction)}"`] : [])];
    if (asked.length) lines.push(`   What to change: ${asked.join(' ')}`);
    return lines.join('\n');
  });
  return [
    'REVIEWER COACHING FOR THIS TEST CALL',
    'This is a test call with a made-up patient. A reviewer listened to an earlier version of this call and asked you to say some things differently. When the same kind of moment comes up, say it the way they preferred, in your own natural words for this conversation. The patient may answer differently this time: follow the conversation, do not force a line where it does not fit.',
    'Your clinical and safety rules come first. Never drop a 9-1-1 or emergency instruction, a warning sign or where to go because of a change below. Do not read these notes out and do not mention coaching or a reviewer.',
    ...items,
  ].join('\n\n');
}

export type CoachedStartRefusal = 'not_finished' | 'is_coached' | 'wrong_stage' | 'limit_reached' | 'call_in_flight' | 'no_corrections';

/** Coached re-calls of this call that were actually dialed (or are being dialed). */
export function coachedCallsUsed(
  calls: ReadonlyArray<{ coachedFromCallId: string | null; streamingSessionId: string | null; status: string }>,
  rootCallId: string
): number {
  return calls.filter(
    (call) => call.coachedFromCallId === rootCallId && (call.streamingSessionId !== null || call.status === 'in_progress')
  ).length;
}

export const COACHED_REFUSAL_TEXT: Record<CoachedStartRefusal, string> = {
  not_finished: 'Heather can call again once this call has ended.',
  is_coached: 'Start a coached call from the original call.',
  wrong_stage: "Coached calls are available until you send this call's answers.",
  limit_reached: `You have used all ${MAX_COACHED_CALLS_PER_CALL} coached calls for this call.`,
  call_in_flight: 'A call is in progress. Wait for it to end first.',
  no_corrections: 'Rate a new version of one of her lines "Better" first. Those are the corrections she will use.',
};
