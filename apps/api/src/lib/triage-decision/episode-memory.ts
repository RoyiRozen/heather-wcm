/**
 * Remember the answers of one symptom check within a call (Nov 27, 2026, Hal
 * Jordan run 3, Day 2). Each assess_ed_symptom call carried only the newest
 * answer: "a little worse" -> asked "right now?"; "I'm having it right now"
 * (no longer "worse") -> asked "new, worse or the same?" again; "maybe
 * different" (no longer "right now") -> asked "right now?" again. Heather asked
 * in circles, and the decision lost the patient's first words.
 *
 * While the decision is still asking, the tool keeps what this conversation
 * already said about the symptom and merges each new call into it:
 * - comparedToDischarge / happeningNow: a known earlier answer fills an
 *   unknown one; a new known answer replaces it;
 * - the first words about the symptom stay the patientWords; later words join
 *   the answers (the floor and the model read both).
 * A decision, or EPISODE_MEMORY_MS without a new answer, forgets it.
 *
 * Per process, in memory, keyed by the conversation (session or transcript).
 */
import { factsFromAssessArgs } from '../../../../../packages/triage/src/triage-decision/context';
import type { TriageFacts } from '../../../../../packages/triage/src/triage-decision/types';

export const EPISODE_MEMORY_MS = 5 * 60 * 1000;

type Pending = { facts: TriageFacts; at: number };
const pending = new Map<string, Pending>();

/** The merged facts as assess_ed_symptom arguments (what the decision reads). */
export function mergePendingFacts(earlier: TriageFacts | null, args: Record<string, unknown>): Record<string, unknown> {
  if (!earlier) return args;
  const now = factsFromAssessArgs(args);
  const words = earlier.patientWords || now.patientWords;
  const answers = [earlier.answers, earlier.patientWords && now.patientWords !== earlier.patientWords ? now.patientWords : '', now.answers]
    .map((part) => (part ?? '').trim())
    .filter(Boolean)
    .filter((part, index, all) => all.indexOf(part) === index)
    .join('. ');
  return {
    ...args,
    patientWords: words,
    assessmentAnswers: answers,
    comparedToDischarge: now.comparedToDischarge !== 'unknown' ? now.comparedToDischarge : earlier.comparedToDischarge,
    happeningNow: now.happeningNow !== 'unknown' ? now.happeningNow : earlier.happeningNow,
    trend: undefined,
  };
}

export function pendingFactsFor(key: string | null | undefined, now = Date.now()): TriageFacts | null {
  if (!key) return null;
  const entry = pending.get(key);
  if (!entry) return null;
  if (now - entry.at > EPISODE_MEMORY_MS) {
    pending.delete(key);
    return null;
  }
  return entry.facts;
}

export function rememberPendingFacts(key: string | null | undefined, facts: TriageFacts, now = Date.now()): void {
  if (key) pending.set(key, { facts, at: now });
}

export function forgetPendingFacts(key: string | null | undefined): void {
  if (key) pending.delete(key);
}

/**
 * Nov 30, 2026: the condition's questions were handed to Heather on this call.
 * They are the condition's, not one symptom's, so a decision does not clear
 * this: they are asked once per call (again only after EPISODE_MEMORY_MS).
 */
const probed = new Map<string, number>();

export function markConditionQuestionsAsked(key: string | null | undefined, now = Date.now()): void {
  if (key) probed.set(key, now);
}

export function conditionQuestionsAskedFor(key: string | null | undefined, now = Date.now()): boolean {
  if (!key) return false;
  const at = probed.get(key);
  if (at === undefined) return false;
  if (now - at > EPISODE_MEMORY_MS) {
    probed.delete(key);
    return false;
  }
  return true;
}

/** Tests only. */
export function resetPendingFactsForTests(): void {
  inflight.clear();
  decided.clear();
  probed.clear();
  pending.clear();
}

/**
 * Nov 27, 2026 (Hal Jordan run 4, Day 2): the decision took 7 s and its answer
 * landed after the call gave up on the tool. When Heather asks again for the
 * same symptom, she gets that answer instead of a second model call: a call
 * still running for the same words is joined, and a decided answer is reused
 * for DECIDED_REUSE_MS. Keyed by the conversation and the words + answers.
 */
export const DECIDED_REUSE_MS = 3 * 60 * 1000;

const inflight = new Map<string, Promise<unknown>>();
const decided = new Map<string, { result: unknown; at: number }>();

export function factsSignature(args: Record<string, unknown>): string {
  const facts = factsFromAssessArgs(args);
  const norm = (text: string | undefined) => (text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  return [norm(facts.patientWords), facts.comparedToDischarge, facts.happeningNow].join('|');
}

export async function reuseOrRunDecision<T>(
  key: string | null | undefined,
  signature: string,
  run: () => Promise<T>,
  isDecided: (result: T) => boolean,
  now = Date.now()
): Promise<{ result: T; reused: 'decided' | 'in_flight' | null }> {
  if (!key) return { result: await run(), reused: null };
  const slot = `${key}::${signature}`;
  const earlier = decided.get(slot);
  if (earlier && now - earlier.at <= DECIDED_REUSE_MS) return { result: earlier.result as T, reused: 'decided' };
  if (earlier) decided.delete(slot);
  const running = inflight.get(slot);
  if (running) return { result: (await running) as T, reused: 'in_flight' };
  const promise = run();
  inflight.set(slot, promise);
  try {
    const result = await promise;
    if (isDecided(result)) decided.set(slot, { result, at: Date.now() });
    return { result, reused: null };
  } finally {
    inflight.delete(slot);
  }
}
