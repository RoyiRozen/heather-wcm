/**
 * Cadence process metrics (Block 29, 2026-08-18) — pure, computed over the
 * needs / decisions / touchpoint rows, so the nightly job, the dashboard lens,
 * the study export and the tests share one implementation.
 *
 * The number that decides whether the reasoning is earning its complexity:
 * PRN yield vs anchor yield. If PRN contacts do not surface actionable findings
 * more often than the fixed anchors do, the reasoning is not paying for itself.
 */
export type NeedRow = { id: string; patientId: string; needType: string; status: string; assessedAt: Date; resolvedAt: Date | null; evidence: unknown };
export type DecisionRow = { id: string; patientId: string; decidedAt: Date; decision: { kind: string; needIds?: string[]; at?: string | null }; reviewVerdict?: string | null };
export type ContactRow = {
  id: string;
  patientId: string;
  kind: 'anchor' | 'prn';
  scheduledAt: Date;
  outcome: string | null; // answered | no_answer | declined | left_voicemail | busy | ...
  /** An actionable finding surfaced on this contact (escalation created, need opened/resolved, task raised). */
  actionable: boolean;
};

export type CadenceMetrics = {
  patients: number;
  openNeeds: number;
  orphanedNeeds: number;
  orphanedNeedRate: number | null;
  prnContacts: number;
  prnActionable: number;
  prnYield: number | null;
  anchorContacts: number;
  anchorActionable: number;
  anchorYield: number | null;
  /** True when PRN yield beats anchor yield — the reasoning is earning its complexity. */
  prnEarnsItsKeep: boolean | null;
  adherenceTimeToDetectionHoursMedian: number | null;
  contactsPerPatient: number | null;
  declinedOrNoAnswerRate: number | null;
  noneDecisions: number;
  contactDecisions: number;
  reviewed: number;
  reviewVerdicts: Record<string, number>;
};

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const rate = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 1000) / 1000 : null);

export function computeCadenceMetrics(input: {
  needs: NeedRow[];
  decisions: DecisionRow[];
  contacts: ContactRow[];
  /** Anchor timestamps per patient (Day 0), for time-to-detection. */
  anchorStartByPatient: Record<string, Date>;
}): CadenceMetrics {
  const patients = new Set([...input.needs.map((n) => n.patientId), ...input.contacts.map((c) => c.patientId), ...input.decisions.map((d) => d.patientId)]);
  const open = input.needs.filter((n) => (n.status === 'open' || n.status === 'monitoring') && !n.resolvedAt);

  // Orphaned: an open need with NO decision after it (neither a scheduled follow-up nor an explicit none-decision).
  const orphaned = open.filter((n) => !input.decisions.some((d) => d.patientId === n.patientId && d.decidedAt.getTime() >= n.assessedAt.getTime()));

  const prn = input.contacts.filter((c) => c.kind === 'prn');
  const anchor = input.contacts.filter((c) => c.kind === 'anchor');
  const prnActionable = prn.filter((c) => c.actionable).length;
  const anchorActionable = anchor.filter((c) => c.actionable).length;
  const prnYield = rate(prnActionable, prn.length);
  const anchorYield = rate(anchorActionable, anchor.length);

  const ttd = input.needs
    .filter((n) => n.needType === 'adherence' && input.anchorStartByPatient[n.patientId])
    .map((n) => (n.assessedAt.getTime() - input.anchorStartByPatient[n.patientId].getTime()) / 3600_000)
    .filter((h) => Number.isFinite(h) && h >= 0);

  const declined = input.contacts.filter((c) => c.outcome && /no_answer|declined|busy|left_voicemail/.test(c.outcome)).length;
  const verdicts: Record<string, number> = {};
  for (const d of input.decisions) if (d.reviewVerdict) verdicts[d.reviewVerdict] = (verdicts[d.reviewVerdict] ?? 0) + 1;

  return {
    patients: patients.size,
    openNeeds: open.length,
    orphanedNeeds: orphaned.length,
    orphanedNeedRate: rate(orphaned.length, open.length),
    prnContacts: prn.length,
    prnActionable,
    prnYield,
    anchorContacts: anchor.length,
    anchorActionable,
    anchorYield,
    prnEarnsItsKeep: prnYield === null || anchorYield === null ? null : prnYield > anchorYield,
    adherenceTimeToDetectionHoursMedian: median(ttd),
    contactsPerPatient: patients.size ? Math.round((input.contacts.length / patients.size) * 100) / 100 : null,
    declinedOrNoAnswerRate: rate(declined, input.contacts.length),
    noneDecisions: input.decisions.filter((d) => d.decision.kind === 'none_until_anchor').length,
    contactDecisions: input.decisions.filter((d) => d.decision.kind === 'contact').length,
    reviewed: Object.values(verdicts).reduce((a, b) => a + b, 0),
    reviewVerdicts: verdicts,
  };
}

/** Block 29 layer 3: sample N decision records for the daily dashboard review, newest first, unreviewed only. */
export const CADENCE_REVIEW_QUESTION = 'Was this the right time to contact this patient? (right_time | too_early | too_late | should_not_have_happened | missing)';
export const CADENCE_REVIEW_VERDICTS = ['right_time', 'too_early', 'too_late', 'should_not_have_happened', 'missing'] as const;
export type CadenceReviewVerdict = (typeof CADENCE_REVIEW_VERDICTS)[number];
export function isCadenceReviewVerdict(v: unknown): v is CadenceReviewVerdict {
  return typeof v === 'string' && (CADENCE_REVIEW_VERDICTS as readonly string[]).includes(v);
}
