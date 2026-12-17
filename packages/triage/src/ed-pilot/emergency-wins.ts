/**
 * R2 P0-2 (ED pilot program, final code review): an overdose shortcut never
 * replaces the 911 line. When the alert is an emergency, or the words carry
 * any 911 sign (a 911 sign on the patient's rows or their papers, or the
 * universal 911 list, which needs no row), neither overdose line is used
 * (WS-F's L17 repeat, WS-B's "no second place"): the 911 line wins. Pure and
 * synchronous; never throws (a failure counts as "no 911 sign" only for the
 * word check, and an emergency level always wins). ED lane only: the callers
 * check the lane first, so HF pays nothing.
 */
import { resolveForConversation } from '../where-to-go/resolve';
import type { WhereToGoConversation } from '../where-to-go/types';

const NO_ROWS: WhereToGoConversation = { conditionIds: [], paperWarnings: [], officeHours: null, setting: 'at_home' };

/** The 911 sentence when the 911 line must win and there is no where-to-go line. */
export const ED_CALL_911_NOW_LINE = 'Please call nine-one-one now.';

/**
 * A backstop for the 911 signs most often said next to an overdose, for when
 * the table does not load or has no row for them (chest pain with no chest
 * row, fainting, unresponsive, not breathing, a seizure, confusion). It only
 * ever makes the 911 line win.
 */
const EMERGENCY_WORDS_BACKSTOP =
  /\b(chest (pain|pressure|tightness|hurts?)|crushing|passed out|pass(ing)? out|faint(ed|ing)?|black(ed)? out|unconscious|unresponsive|won'?t wake|can'?t (stay awake|wake|breathe|catch (my|her|his|their) breath)|not breathing|stopped breathing|seizure|convuls\w*|confused|confusion)\b/i;

/** Do these words carry a 911 sign (the resolver's red pass matched a 911 sign, not its default, or the backstop)? */
export function wordsCarry911Sign(words: string, conversation?: WhereToGoConversation | null): boolean {
  if (!words || !words.trim()) return false;
  if (EMERGENCY_WORDS_BACKSTOP.test(words)) return true;
  try {
    const resolved = resolveForConversation({ ...(conversation ?? NO_ROWS), setting: 'at_home' }, words, 'red');
    return resolved.result.destination === 'call_911' && resolved.result.source !== 'default';
  } catch {
    return false;
  }
}

/** True when an overdose shortcut must not be used: an emergency, or a 911 sign in the words. */
export function emergencyOverridesOverdose(input: {
  level: unknown;
  words: string;
  conversation?: WhereToGoConversation | null;
}): boolean {
  if (input.level === 'emergency') return true;
  return wordsCarry911Sign(input.words, input.conversation);
}
