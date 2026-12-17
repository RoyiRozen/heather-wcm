/**
 * Care-loop metrics (close the loop, C5.6). Pure — the caller supplies the loops.
 *
 * Headline: autonomous resolution rate per loop kind. Supporting: verified
 * closure rate, patient asks per closed loop, median hours to closure, care-team
 * touches (one-tap approvals + handoffs + care-team closes). Every loop is
 * counted once per kind (deduped by id), so replaying rows never moves a number.
 *
 * "Resolved alone" here uses the same rule as the resolution ledger: closed
 * verified, not on the patient's word, zero patient asks, and not closed by the
 * care team (a pending result's clinician review is the designed step, so it
 * still counts). A one-tap approval does not change the bucket but is counted
 * as a care-team touch.
 */
import type { CareLoopKind, CareLoopStatus, CareLoopVerifiedBy } from '../../../../packages/storage/src/schema';
import { CARE_LOOP_KINDS } from '../../../../packages/storage/src/schema';

export interface CareLoopMetricInput {
  id: string;
  patientId: string;
  kind: CareLoopKind;
  status: CareLoopStatus;
  verifiedBy?: CareLoopVerifiedBy | null;
  patientAsks: number;
  oneTapApprovals: number;
  createdAt: Date;
  closedAt?: Date | null;
}

export interface CareLoopKindMetrics {
  identified: number;
  closedVerified: number;
  closedReported: number;
  handedOff: number;
  waived: number;
  open: number;
  resolvedAlone: number;
  autonomousResolutionRatePct: number | null;
  verifiedClosureRatePct: number | null;
  medianHoursToClosure: number | null;
  patientAsksPerClosedLoop: number | null;
  careTeamTouches: number;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(value * 10) / 10;
}

const pct = (n: number, d: number) => (d === 0 ? null : Math.round((n / d) * 100));

export function isResolvedAlone(loop: Pick<CareLoopMetricInput, 'kind' | 'status' | 'verifiedBy' | 'patientAsks'>): boolean {
  if (loop.status !== 'closed_verified' || loop.patientAsks > 0) return false;
  return loop.verifiedBy !== 'care_team' || loop.kind === 'pending_result';
}

function summarize(loops: CareLoopMetricInput[]): CareLoopKindMetrics {
  const counted = loops.filter((l) => l.status !== 'cancelled');
  const closed = counted.filter((l) => l.status === 'closed_verified' || l.status === 'closed_reported');
  const resolvedAlone = counted.filter(isResolvedAlone).length;
  const closedVerified = counted.filter((l) => l.status === 'closed_verified').length;
  const handedOff = counted.filter((l) => l.status === 'handed_off').length;
  const hours = closed.filter((l) => l.closedAt).map((l) => (l.closedAt!.getTime() - l.createdAt.getTime()) / 3_600_000);
  return {
    identified: counted.length,
    closedVerified,
    closedReported: counted.filter((l) => l.status === 'closed_reported').length,
    handedOff,
    waived: counted.filter((l) => l.status === 'waived').length,
    open: counted.filter((l) => ['open', 'working', 'waiting_external'].includes(l.status)).length,
    resolvedAlone,
    autonomousResolutionRatePct: pct(resolvedAlone, counted.length),
    verifiedClosureRatePct: pct(closedVerified, closed.length),
    medianHoursToClosure: median(hours),
    patientAsksPerClosedLoop: closed.length ? Math.round((closed.reduce((sum, l) => sum + l.patientAsks, 0) / closed.length) * 100) / 100 : null,
    careTeamTouches:
      counted.reduce((sum, l) => sum + l.oneTapApprovals, 0) +
      handedOff +
      counted.filter((l) => l.status === 'waived').length +
      counted.filter((l) => l.status === 'closed_verified' && l.verifiedBy === 'care_team' && l.kind !== 'pending_result').length,
  };
}

export function computeCareLoopMetrics(loops: CareLoopMetricInput[]): {
  byKind: Record<CareLoopKind, CareLoopKindMetrics>;
  total: CareLoopKindMetrics;
  /** Distinct patients with at least one loop (care-team touches per patient = total.careTeamTouches / patients). */
  patients: number;
} {
  const unique = [...new Map(loops.map((l) => [l.id, l])).values()];
  const byKind = Object.fromEntries(CARE_LOOP_KINDS.map((kind) => [kind, summarize(unique.filter((l) => l.kind === kind))])) as Record<CareLoopKind, CareLoopKindMetrics>;
  return { byKind, total: summarize(unique), patients: new Set(unique.map((l) => l.patientId)).size };
}
