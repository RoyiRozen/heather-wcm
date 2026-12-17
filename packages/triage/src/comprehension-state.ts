/**
 * Episode-scoped comprehension state (FEATURE_ED_COMPREHENSION, off by default).
 *
 * WHAT THIS FIXES. Comprehension memory today is `getHistoryForPatient`, which
 * selects on `patientId` alone -- no episode, no date bound, no content
 * version. Its own doc comment says "across every call in the protocol", but
 * the query enforces nothing of the kind. So a `correct` recorded during a
 * previous ED visit, or before the medication plan changed, silently suppresses
 * assessment in the NEW episode: the item is simply never asked again.
 *
 * This module is the pure decision layer that replaces that predicate. It
 * decides what to assess, in what order, and when a gap may be considered
 * resolved -- from evidence, never from a bare `outcome` string.
 *
 * FOUR RULES, all of them safety-conservative:
 *
 *  1. AN ANSWER IS NOT EVIDENCE UNLESS IT IS THE PATIENT'S OWN.
 *     `unscorable` (silence, garbled audio, "yes", agreement, or Heather's own
 *     words read back) never resolves anything. It is not `incorrect` either --
 *     it is an absence of evidence, and it keeps the item due.
 *
 *  2. RESOLUTION IS EPISODE-SCOPED AND VERSION-SCOPED.
 *     Evidence from another episode, or judged against a superseded rubric,
 *     does not carry. It is shown as history, never used to skip an ask.
 *
 *  3. A MODEL'S CONFIDENCE IS NOT A PATIENT'S UNDERSTANDING.
 *     `scoredConfidence` gates only whether a DISAGREEMENT is strong enough to
 *     reopen an item. It is never rendered as a comprehension percentage.
 *
 *  4. UNASSESSED IS NOT CORRECT, AND NOT INCORRECT.
 *     A required item nobody got to stays `unassessed` and stays in the
 *     denominator. It must never vanish from a metric to inflate comprehension.
 *
 * PURE: no DB, no clock, no LLM. Every function takes its inputs and returns a
 * decision. Persistence lives in the repository; the call sites live in
 * apps/api. That is what lets the simulation run this byte-identically.
 */

/** How an item stands in THIS episode, against the CURRENT content version. */
export type ComprehensionItemState =
  /** Never asked in this episode (or only asked under a superseded rubric). */
  | 'unassessed'
  /** Asked; the patient gave no usable evidence either way. */
  | 'unscorable'
  /** Asked; evidence was incomplete or wrong, and the gap is open. */
  | 'open'
  /** Evidence covered the required concepts in this episode. */
  | 'resolved';

export type ComprehensionAttemptStage = 'baseline' | 'reassessment' | 'retention';
export type ComprehensionOutcome = 'correct' | 'partial' | 'incorrect' | 'unscorable';

/** One recorded attempt, as the pure layer sees it. */
export interface ComprehensionAttemptView {
  itemKey: string;
  episodeKey: string;
  stage: ComprehensionAttemptStage;
  attemptNumber: number;
  outcome: ComprehensionOutcome;
  /** The patient's own words. Empty/absent means there is no evidence to weigh. */
  patientWords?: string | null;
  missingConcepts?: string[] | null;
  rubricVersion?: string | null;
  contentVersion?: string | null;
  /** Independent second reader; absent when unscored, failed, or still pending. */
  scoredOutcome?: ComprehensionOutcome | null;
  scoredConfidence?: number | null;
  scoringError?: string | null;
  required?: boolean | null;
  createdAt: Date;
}

/** The item as the current content version defines it. */
export interface ComprehensionItemDefinition {
  key: string;
  /** Priority 1 items are required: they stay in the denominator even unasked. */
  required: boolean;
  rubricVersion?: string | null;
  contentVersion?: string | null;
}

/**
 * A disagreement this strong reopens an item that Heather scored `correct`.
 * Below it, the disagreement is surfaced to the care team but does not by
 * itself re-open the gap -- a weak model hunch must not drive the conversation.
 * Matches the existing post-call reader-need threshold so the two agree.
 */
export const REOPEN_ON_READER_DISAGREEMENT_CONFIDENCE = 0.8;

/** Does this attempt carry evidence we may reason from at all? */
export function attemptCarriesEvidence(attempt: ComprehensionAttemptView): boolean {
  if (attempt.outcome === 'unscorable') return false;
  return Boolean(attempt.patientWords && attempt.patientWords.trim().length > 0);
}

/**
 * Is this attempt's judgement still valid under the current content version?
 *
 * A NULL version on either side means "unknown". Unknown is treated as NOT
 * matching the current version, so a legacy row (every pre-0107 row has NULL)
 * can be displayed as history but can never silently skip an assessment.
 */
export function attemptMatchesVersion(
  attempt: ComprehensionAttemptView,
  definition: ComprehensionItemDefinition
): boolean {
  const wanted = definition.rubricVersion ?? definition.contentVersion ?? null;
  if (!wanted) return true; // the content declares no version: nothing to invalidate against
  const got = attempt.rubricVersion ?? attempt.contentVersion ?? null;
  return got === wanted;
}

/**
 * Fold this episode's attempts for ONE item into its state.
 *
 * Ordering is by (createdAt, attemptNumber) so a late-arriving write cannot
 * make an older attempt look like the latest one.
 */
export function deriveItemState(
  definition: ComprehensionItemDefinition,
  attempts: ComprehensionAttemptView[],
  episodeKey: string
): {
  state: ComprehensionItemState;
  latest: ComprehensionAttemptView | null;
  baseline: ComprehensionAttemptView | null;
  missingConcepts: string[];
  readerDisagreement: boolean;
} {
  const scoped = attempts
    .filter((a) => a.episodeKey === episodeKey && a.itemKey === definition.key)
    .filter((a) => attemptMatchesVersion(a, definition))
    .sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() || a.attemptNumber - b.attemptNumber
    );

  const baseline = scoped.find((a) => a.stage === 'baseline') ?? null;
  const latest = scoped.length > 0 ? scoped[scoped.length - 1] : null;

  if (!latest) {
    return { state: 'unassessed', latest: null, baseline, missingConcepts: [], readerDisagreement: false };
  }

  // Rule 1: no usable evidence is not a verdict.
  if (!attemptCarriesEvidence(latest)) {
    return {
      state: 'unscorable',
      latest,
      baseline,
      missingConcepts: latest.missingConcepts ?? [],
      readerDisagreement: false,
    };
  }

  const readerDisagreement =
    latest.scoredOutcome != null && latest.scoredOutcome !== latest.outcome;

  // Rule 3: only a CONFIDENT disagreement reopens. A weak hunch is reported,
  // not acted on; and the reader can only ever make us ask again, never
  // promote an item to resolved that Heather did not hear resolved.
  const strongDisagreement =
    readerDisagreement &&
    latest.outcome === 'correct' &&
    latest.scoredOutcome !== 'correct' &&
    (latest.scoredConfidence ?? 0) >= REOPEN_ON_READER_DISAGREEMENT_CONFIDENCE;

  if (latest.outcome === 'correct' && !strongDisagreement) {
    return { state: 'resolved', latest, baseline, missingConcepts: [], readerDisagreement };
  }

  return {
    state: 'open',
    latest,
    baseline,
    missingConcepts: latest.missingConcepts ?? [],
    readerDisagreement,
  };
}

/** One line of the reinforcement agenda for the next contact. */
export interface ComprehensionAgendaEntry {
  itemKey: string;
  required: boolean;
  state: ComprehensionItemState;
  missingConcepts: string[];
  /** Plain reason this is on the agenda, for the clinician-facing view. */
  reason: string;
}

/**
 * What the NEXT contact should reinforce, most important first.
 *
 * Order: required-and-open, then required-and-unscorable, then
 * required-and-unassessed, then the optional items in the same order. An item
 * already `resolved` in this episode under the current version is not on the
 * agenda at all -- that is the "don't repeat the whole script" requirement.
 */
export function buildReinforcementAgenda(
  definitions: ComprehensionItemDefinition[],
  attempts: ComprehensionAttemptView[],
  episodeKey: string
): ComprehensionAgendaEntry[] {
  const entries: Array<ComprehensionAgendaEntry & { rank: number }> = [];

  for (const definition of definitions) {
    const { state, missingConcepts, readerDisagreement } = deriveItemState(
      definition,
      attempts,
      episodeKey
    );
    if (state === 'resolved') continue;

    const stateRank = state === 'open' ? 0 : state === 'unscorable' ? 1 : 2;
    const reason =
      state === 'open'
        ? readerDisagreement
          ? 'The independent reader disagreed with the live grade; re-check in their own words.'
          : missingConcepts.length > 0
            ? `Still missing: ${missingConcepts.join('; ')}.`
            : 'Answered incompletely; not yet covered.'
        : state === 'unscorable'
          ? 'No usable answer was captured (silence, unclear audio, or only agreement). Ask again.'
          : 'Not assessed yet in this episode.';

    entries.push({
      itemKey: definition.key,
      required: definition.required,
      state,
      missingConcepts,
      reason,
      rank: (definition.required ? 0 : 10) + stateRank,
    });
  }

  return entries
    .sort((a, b) => a.rank - b.rank || a.itemKey.localeCompare(b.itemKey))
    .map(({ rank: _rank, ...entry }) => entry);
}

/**
 * The episode's comprehension rollup, with an HONEST denominator.
 *
 * `requiredTotal` counts every required item the CONTENT defines, not only the
 * ones that happen to have a row. An item nobody assessed is counted in
 * `unassessed` and stays in the denominator, so the ratio can never be inflated
 * by failing to ask. `ratio` is null until at least one required item has been
 * assessed, rather than reporting a misleading 0/0 or 100%.
 */
export interface ComprehensionRollupView {
  requiredTotal: number;
  resolved: number;
  open: number;
  unscorable: number;
  unassessed: number;
  /** resolved / requiredTotal, or null when nothing required was assessed. */
  ratio: number | null;
  /** Required items whose baseline was captured AND later resolved. */
  improvedAfterTeaching: number;
  /** Required items with a captured baseline, i.e. where change is measurable. */
  baselineCaptured: number;
  readerDisagreements: number;
}

export function buildComprehensionRollup(
  definitions: ComprehensionItemDefinition[],
  attempts: ComprehensionAttemptView[],
  episodeKey: string
): ComprehensionRollupView {
  const required = definitions.filter((d) => d.required);
  let resolved = 0;
  let open = 0;
  let unscorable = 0;
  let unassessed = 0;
  let improvedAfterTeaching = 0;
  let baselineCaptured = 0;
  let readerDisagreements = 0;

  for (const definition of required) {
    const derived = deriveItemState(definition, attempts, episodeKey);
    if (derived.readerDisagreement) readerDisagreements += 1;
    if (derived.baseline) {
      baselineCaptured += 1;
      // "Improved" requires a baseline that was NOT already correct and a
      // resolved end state -- otherwise we would count someone who knew it all
      // along as having been taught something.
      if (derived.state === 'resolved' && derived.baseline.outcome !== 'correct') {
        improvedAfterTeaching += 1;
      }
    }
    switch (derived.state) {
      case 'resolved':
        resolved += 1;
        break;
      case 'open':
        open += 1;
        break;
      case 'unscorable':
        unscorable += 1;
        break;
      default:
        unassessed += 1;
    }
  }

  const assessed = resolved + open + unscorable;
  return {
    requiredTotal: required.length,
    resolved,
    open,
    unscorable,
    unassessed,
    ratio: assessed === 0 || required.length === 0 ? null : resolved / required.length,
    improvedAfterTeaching,
    baselineCaptured,
    readerDisagreements,
  };
}

/**
 * Do the episode's comprehension obligations permit STOPPING proactive contact?
 *
 * Only when every required item is resolved in this episode. An unassessed or
 * unscorable required item is explicitly NOT a reason to stop: "we never got an
 * answer" is not "they understand". Symptom resolution alone never satisfies
 * this -- that is the caller's separate check.
 */
export function comprehensionPermitsProactiveClosure(
  rollup: ComprehensionRollupView
): { permitted: boolean; reason: string } {
  if (rollup.requiredTotal === 0) {
    return { permitted: true, reason: 'No required comprehension items are defined for this episode.' };
  }
  if (rollup.resolved === rollup.requiredTotal) {
    return {
      permitted: true,
      reason: `All ${rollup.requiredTotal} required comprehension items were confirmed in this episode.`,
    };
  }
  const outstanding: string[] = [];
  if (rollup.open > 0) outstanding.push(`${rollup.open} still open`);
  if (rollup.unscorable > 0) outstanding.push(`${rollup.unscorable} with no usable answer`);
  if (rollup.unassessed > 0) outstanding.push(`${rollup.unassessed} never assessed`);
  return {
    permitted: false,
    reason: `Comprehension obligations remain: ${outstanding.join(', ')}.`,
  };
}
