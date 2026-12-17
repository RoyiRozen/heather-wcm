/**
 * The patient's own "go back to the emergency department" list, from their
 * papers (ED pilot program 2026-10-16: F4, F13, PLAN 6.6.8). Pure.
 *
 * The papers are the ground truth: Dele's templates list, for example, "pain
 * that becomes constant", "vaginal bleeding" and "pain with urination" under
 * "Return to the ED Immediately", while the knowledge bank's abdominal entry
 * carries none of them. A symptom the patient reports or asks about that is on
 * this list is a warning sign (at least YELLOW: the papers send them back to the
 * emergency department), never something to reassure about and never a
 * pharmacist question.
 *
 * Sources, in order: the parsed warning symptoms (`Return to the ED if: ...`
 * entries) and, from the discharge-instruction text, the bullet lines under a
 * heading that sends the patient back ("Return to the ED ...", "Come back ...",
 * "Seek care immediately if ...", "Call 911 ..."), plus single-sentence forms
 * ("Return to the ED if you have X, Y or Z").
 */
import { affirmedTokensBySentence, isImprovingSentence, matchPhraseInSentences } from './text-match';
import type { DischargeEntry } from './grounded-answer';
import { tierInstruction } from './tier-classifier';

const RETURN_HEADING_RE =
  /\b(return to (the )?(ed|er|emergency)|come back (to (the )?(ed|er|emergency))?|go back to (the )?(ed|er|emergency)|seek (medical )?care (immediately|right away)|call 911|call 9-1-1|reasons? to (return|come back))\b/i;
const BULLET_RE = /^\s*([-*•·]|\d{1,2}[.)])\s+/;
const IF_CLAUSE_RE =
  /\b(?:return to (?:the )?(?:ed|er|emergency(?: department| room)?)|come back|go back to (?:the )?(?:ed|er|emergency(?: department| room)?)|seek (?:medical )?care (?:immediately|right away))[^.]*?\bif (?:you (?:have|develop|notice|get) )?([^.]+)/i;

/** Warning lines under a return heading, as citable entries (ids `discharge:paper-warning:N`). */
export function paperWarningLinesFromText(text: string | null | undefined): string[] {
  if (!text?.trim()) return [];
  const out: string[] = [];
  let inReturn = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const isBullet = BULLET_RE.test(line);
    if (!isBullet) {
      const clause = line.match(IF_CLAUSE_RE);
      // A heading that sends them back starts a list; any other plain line ends it.
      inReturn = RETURN_HEADING_RE.test(line) && (/:\s*$/.test(line) || !/[.!?]\s*$/.test(line));
      if (!inReturn && clause?.[1]) out.push(clause[1].trim());
      continue;
    }
    if (inReturn) out.push(line.replace(BULLET_RE, '').trim());
  }
  return [...new Set(out.filter((l) => l.length >= 4))].slice(0, 40);
}

/** The patient's paper warning list: parsed warning symptoms first, then lines from the instruction text. */
export function buildPaperWarningEntries(input: {
  warningSymptoms?: string[] | null;
  instructionTexts?: Array<string | null | undefined>;
}): DischargeEntry[] {
  const lines = [
    ...(input.warningSymptoms ?? []).map((w) => w.trim()).filter(Boolean),
    ...(input.instructionTexts ?? []).flatMap((t) => paperWarningLinesFromText(t)),
  ];
  const seen = new Set<string>();
  const entries: DischargeEntry[] = [];
  for (const line of lines) {
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ id: `discharge:paper-warning:${entries.length}`, text: line });
  }
  return entries;
}

export interface PaperWarningMatch {
  entry: DischargeEntry;
  fragment: string;
  coverage: number;
}

/**
 * The best paper warning line the patient's words hit, or null. Sentences that
 * only describe improvement are skipped (same rule as the bank's YELLOW
 * phrases). Words matching only the patient's own complaint ("belly pain")
 * never count on their own (`presentingTokens`).
 */
export function matchPaperWarning(
  text: string,
  entries: DischargeEntry[] | undefined,
  presentingTokens?: ReadonlySet<string>
): PaperWarningMatch | null {
  if (!entries?.length || !text.trim()) return null;
  const sentences = affirmedTokensBySentence(text).filter((s) => !isImprovingSentence(s));
  if (!sentences.length) return null;
  let best: PaperWarningMatch | null = null;
  for (const entry of entries) {
    const m = matchPhraseInSentences(sentences, entry.text, presentingTokens);
    if (m && (!best || m.coverage > best.coverage)) best = { entry, fragment: m.fragment, coverage: m.coverage };
  }
  return best;
}

/**
 * What Heather does when the words hit their paper warning list. The papers say
 * to go back to the emergency department, so the tier is at least YELLOW and the
 * action is the papers' own (WS-B's resolver may refine the wording later; it
 * can only make it more urgent).
 */
export function paperWarningInstruction(
  line: string,
  options: { inEdSession?: boolean; redConcepts?: string[] } = {}
): string {
  const quoted = line.length > 160 ? `${line.slice(0, 157)}...` : line;
  // R2 P1-7: in the ED the warning sign is still raised as a row (invariant 1),
  // and the tier carries the same FLOOR, NOT CEILING check as every non-RED result.
  const yellow = tierInstruction('YELLOW', options.redConcepts ?? []);
  const inEdTail = options.inEdSession
    ? `Then call create_escalation with level "urgent" and promptType "ed-red-flag", with their words in the reason.${yellow.slice(yellow.indexOf(' FLOOR, NOT CEILING'))} `
    : '';
  return (
    `YELLOW (on their own discharge papers): "${quoted}" is one of the reasons their papers give to go back to the emergency department. ` +
    'Do NOT reassure, do NOT say it is normal, and do not hand this question to anyone else to answer. ' +
    (options.inEdSession
      ? 'They are still in the emergency department: tell them to tell their nurse or doctor now. ' + inEdTail
      : 'If they have it now, tell them it is one of the warning signs on their list and to go back to the emergency department now; if it is severe or they cannot get there safely, call 9-1-1. Then call create_escalation with level "urgent" and promptType "ed-red-flag". If they are only asking ahead of time, say it is one of the reasons on their papers to go back to the emergency department, and that any new or worrying symptom is a reason to come back. ') +
    'A higher tier always wins: if what they describe fits a 9-1-1 sign, follow that instead.'
  );
}
