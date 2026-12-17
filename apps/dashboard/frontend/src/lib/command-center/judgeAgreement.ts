/**
 * The pure halves of the judge agreement panel (CS6 UI).
 *
 * Both folds here are places the panel could quietly mislead the reviewer,
 * which is why they live outside the component with tests on them:
 *
 *  - `kappaBand` turns Cohen's kappa into words. A reviewer should never have
 *    to remember whether 0.38 is good, and the band — not the percentage — is
 *    what decides whether a dimension is trustworthy. Percent agreement on a
 *    lopsided dimension looks strong while carrying no signal at all.
 *  - `groupDisagreementsByCall` collapses the queue to one row per CALL. A
 *    reviewer re-opens a call, not a dimension, and one call commonly
 *    disagrees on several dimensions at once; listing them separately would
 *    make five dimensions on one call read as five calls to review.
 */

export interface AgreementStats {
  n: number;
  agreementPct: number;
  /** Null when undefined — fewer than 2 rows, or no variance to correct for. */
  kappa: number | null;
}

export interface JudgeDisagreement {
  labelId: string;
  transcriptId: string | null;
  scenarioId: string | null;
  dimension: string;
  human: string;
  judge: string;
  /** Resolved server-side so the row can open the call. Null = call not found. */
  reviewCallId: string | null;
}

export interface KappaBand {
  label: string;
  chip: string;
  hint: string;
}

/**
 * Below this, kappa swings sharply on a single extra label — the panel says so
 * rather than letting a reviewer read a confident number off 3 rows.
 */
export const THIN_EVIDENCE_N = 8;

/**
 * Kappa in words, using the Landis & Koch bands these numbers are normally
 * read against.
 *
 * `null` is NOT "bad" — it means kappa is undefined (one category, or too few
 * rows), which is a different message: collect more varied reviews. Calling
 * that "poor" would tell a reviewer the judge failed when nothing has been
 * measured yet.
 */
export function kappaBand(kappa: number | null): KappaBand {
  if (kappa === null) {
    return {
      label: 'Not yet measurable',
      chip: 'bg-[#EEF2F6] text-[#5A6B7B]',
      hint: 'Too few heldout reviews, or every review scored the same verdict. Kappa needs disagreement to be possible before it means anything.',
    };
  }
  if (kappa >= 0.8) {
    return {
      label: 'Near-perfect',
      chip: 'bg-[#E5F0EA] text-[#4E8C73]',
      hint: 'The judge and the clinician are interchangeable on this dimension.',
    };
  }
  if (kappa >= 0.6) {
    return {
      label: 'Substantial',
      chip: 'bg-[#E5F0EA] text-[#4E8C73]',
      hint: 'Usable. Spot-check the disagreements rather than every call.',
    };
  }
  if (kappa >= 0.4) {
    return {
      label: 'Moderate',
      chip: 'bg-[#F8EADB] text-[#B57A43]',
      hint: 'Trending right, not yet trustworthy alone. More ⭐ exemplars on this dimension is the lever.',
    };
  }
  if (kappa >= 0.2) {
    return {
      label: 'Fair',
      chip: 'bg-[#F8EADB] text-[#B57A43]',
      hint: 'The judge has the general idea and misses the calls that matter. Work the queue below.',
    };
  }
  return {
    label: 'Poor',
    chip: 'bg-[#FBE7E0] text-[#D2553F]',
    hint: 'No better than chance. Usually the rubric is ambiguous rather than the judge being wrong. Check whether two reviewers would even agree here.',
  };
}

export interface GroupedDisagreement {
  key: string;
  reviewCallId: string | null;
  scenarioId: string | null;
  rows: JudgeDisagreement[];
}

/**
 * One row per call, insertion-ordered so the queue is stable across refreshes.
 *
 * A disagreement whose call no longer resolves (an imported offline label with
 * no in-studio call) still gets its own row keyed by label — it is real signal
 * about the judge and must not be silently dropped just because there is
 * nothing to open.
 */
export function groupDisagreementsByCall(
  disagreements: JudgeDisagreement[]
): GroupedDisagreement[] {
  const byCall = new Map<string, GroupedDisagreement>();
  for (const disagreement of disagreements) {
    const key = disagreement.reviewCallId ?? `orphan:${disagreement.labelId}`;
    const existing = byCall.get(key);
    if (existing) {
      existing.rows.push(disagreement);
      continue;
    }
    byCall.set(key, {
      key,
      reviewCallId: disagreement.reviewCallId,
      scenarioId: disagreement.scenarioId,
      rows: [disagreement],
    });
  }
  return [...byCall.values()];
}
