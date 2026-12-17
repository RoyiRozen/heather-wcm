/**
 * The clinician-facing comprehension view (FEATURE_ED_COMPREHENSION).
 *
 * Pure: rows in, view model out. No DB, no clock. The route loads and scopes
 * the rows; this decides what they MEAN, so the same arithmetic backs the card,
 * the rollup API and the de-identified export and they cannot disagree.
 *
 * WHAT THIS REFUSES TO DO, and why each matters more than what it shows:
 *
 *  - It never renders a model's confidence as a patient's understanding. A
 *    scorer that is 90% sure has said nothing about whether the patient
 *    understands 90% of anything. `readerConfidence` is carried separately and
 *    labelled as the reader's, never as a comprehension score.
 *  - It never reconstructs a baseline that was not captured. Legacy rows have
 *    no attempt ledger behind them, so their baseline is `unknown` -- not
 *    "assumed incorrect", which would manufacture an improvement that never
 *    happened, and not "assumed correct", which would erase a real gap.
 *  - It never lets an unassessed required item disappear. `unassessed` is a
 *    state that shows on the card and stays in the denominator.
 *  - It distinguishes "we did not ask" from "we asked and got nothing usable"
 *    from "we asked and they got it wrong". Collapsing those three is how a
 *    comprehension number stops meaning anything.
 */
import {
  buildComprehensionRollup,
  buildReinforcementAgenda,
  deriveItemState,
  type ComprehensionAgendaEntry,
  type ComprehensionAttemptView,
  type ComprehensionItemDefinition,
  type ComprehensionItemState,
  type ComprehensionRollupView,
} from '../../../../packages/triage/src/comprehension-state';

/** How an answer is shown to a clinician. */
export interface ComprehensionAnswerView {
  /** The patient's own words. Null when there was nothing usable to quote. */
  patientWords: string | null;
  outcome: 'correct' | 'partial' | 'incorrect' | 'unscorable';
  at: string;
  missingConcepts: string[];
  /**
   * The independent reader's grade, if any. `pending` means it has not run;
   * `failed` means it ran and errored -- an honest state, never silence.
   */
  reader:
    | { status: 'agreed'; outcome: string }
    | { status: 'disagreed'; outcome: string; confidence: number | null }
    | { status: 'pending' }
    | { status: 'failed'; detail: string };
}

export interface ComprehensionItemView {
  itemKey: string;
  required: boolean;
  state: ComprehensionItemState;
  /**
   * What they knew BEFORE teaching. `null` means no baseline was captured --
   * for a legacy row that is genuinely unknown and must render as unknown.
   */
  baseline: ComprehensionAnswerView | null;
  /** Where they landed most recently. */
  latest: ComprehensionAnswerView | null;
  /**
   * Did teaching change anything on this item? `null` when unknowable, which
   * is the honest answer whenever no baseline exists.
   */
  changed: 'improved' | 'unchanged' | 'declined' | null;
  missingConcepts: string[];
}

export interface ComprehensionCardView {
  episodeKey: string | null;
  items: ComprehensionItemView[];
  rollup: ComprehensionRollupView;
  agenda: ComprehensionAgendaEntry[];
  /**
   * Plain sentence for the card header. Written so a clinician can read the
   * state without decoding a ratio, and so an absent denominator reads as
   * absent rather than as zero.
   */
  summary: string;
}

const OUTCOME_RANK: Record<string, number> = {
  incorrect: 0,
  unscorable: 0,
  partial: 1,
  correct: 2,
};

function toAnswerView(attempt: ComprehensionAttemptView | null): ComprehensionAnswerView | null {
  if (!attempt) return null;
  const words = attempt.patientWords?.trim();
  return {
    patientWords: words && words.length > 0 ? words : null,
    outcome: attempt.outcome,
    at: attempt.createdAt.toISOString(),
    missingConcepts: attempt.missingConcepts ?? [],
    reader: attempt.scoringError
      ? { status: 'failed', detail: attempt.scoringError }
      : attempt.scoredOutcome == null
        ? { status: 'pending' }
        : attempt.scoredOutcome === attempt.outcome
          ? { status: 'agreed', outcome: attempt.scoredOutcome }
          : {
              status: 'disagreed',
              outcome: attempt.scoredOutcome,
              confidence: attempt.scoredConfidence ?? null,
            },
  };
}

/**
 * Did teaching move this item?
 *
 * Only computable when a baseline exists. An `unscorable` answer on either end
 * makes the comparison meaningless, so it returns null rather than inventing a
 * direction from an absence of evidence.
 */
function deriveChange(
  baseline: ComprehensionAttemptView | null,
  latest: ComprehensionAttemptView | null
): 'improved' | 'unchanged' | 'declined' | null {
  if (!baseline || !latest) return null;
  if (baseline === latest) return null;
  if (baseline.outcome === 'unscorable' || latest.outcome === 'unscorable') return null;
  const before = OUTCOME_RANK[baseline.outcome];
  const after = OUTCOME_RANK[latest.outcome];
  if (after > before) return 'improved';
  if (after < before) return 'declined';
  return 'unchanged';
}

export function buildComprehensionCardView(params: {
  definitions: ComprehensionItemDefinition[];
  attempts: ComprehensionAttemptView[];
  episodeKey: string | null;
}): ComprehensionCardView {
  const { definitions, attempts } = params;
  const episodeKey = params.episodeKey;

  // With no episode scope there is nothing we can honestly attribute to this
  // episode, so we show the items as unassessed rather than mixing in rows
  // from a previous visit.
  const scopedAttempts = episodeKey ? attempts : [];
  const scopeKey = episodeKey ?? '';

  const items: ComprehensionItemView[] = definitions.map((definition) => {
    const derived = deriveItemState(definition, scopedAttempts, scopeKey);
    return {
      itemKey: definition.key,
      required: definition.required,
      state: derived.state,
      baseline: toAnswerView(derived.baseline),
      latest: toAnswerView(derived.latest),
      changed: deriveChange(derived.baseline, derived.latest),
      missingConcepts: derived.missingConcepts,
    };
  });

  const rollup = buildComprehensionRollup(definitions, scopedAttempts, scopeKey);
  const agenda = buildReinforcementAgenda(definitions, scopedAttempts, scopeKey);

  return { episodeKey, items, rollup, agenda, summary: buildSummary(rollup) };
}

/**
 * One sentence, written for a clinician skimming a profile.
 *
 * It deliberately never prints a percentage when nothing has been assessed:
 * "0%" and "not yet assessed" mean very different things to someone deciding
 * whether to call a patient.
 */
export function buildSummary(rollup: ComprehensionRollupView): string {
  if (rollup.requiredTotal === 0) return 'No required comprehension items for this episode.';
  if (rollup.ratio === null) return `${rollup.requiredTotal} required items, none assessed yet.`;

  const parts = [`${rollup.resolved} of ${rollup.requiredTotal} required items confirmed`];
  if (rollup.open > 0) parts.push(`${rollup.open} still open`);
  if (rollup.unscorable > 0) parts.push(`${rollup.unscorable} with no usable answer`);
  if (rollup.unassessed > 0) parts.push(`${rollup.unassessed} not assessed`);
  if (rollup.improvedAfterTeaching > 0) {
    parts.push(`${rollup.improvedAfterTeaching} improved after teaching`);
  }
  if (rollup.readerDisagreements > 0) {
    parts.push(`${rollup.readerDisagreements} flagged by the independent reader`);
  }
  return `${parts.join('; ')}.`;
}
