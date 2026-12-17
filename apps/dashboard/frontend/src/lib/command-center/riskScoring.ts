/**
 * Command Center risk model.
 *
 * Blends the signals already available on the existing API into one composite
 * 0–100 score + tier so the High-Risk Patient Queue can rank deterministically.
 * No backend changes required.
 */
import type { Escalation, Patient } from '../../api';

export type RiskTier = 'red' | 'amber' | 'green';

export interface RiskAssessment {
  score: number; // 0–100
  tier: RiskTier;
  /** Short human reasons that drove the score, most important first. */
  drivers: string[];
  /**
   * Epoch ms of the most recent *open* escalation for this patient, or null if
   * there are none. Used by the queue to surface fresh escalations at the top,
   * ahead of patients whose static risk score happens to be higher.
   */
  newestOpenEscalationAt: number | null;
}

const LEVEL_WEIGHT: Record<Escalation['level'], number> = {
  emergency: 60,
  urgent: 38,
  moderate: 18,
};

const PRIORITY_WEIGHT: Record<NonNullable<Patient['priority']>, number> = {
  A: 22,
  B: 11,
  C: 3,
};

function daysSince(dateStr?: string | null): number | null {
  if (!dateStr) return null;
  const t = new Date(dateStr).getTime();
  if (Number.isNaN(t)) return null;
  return Math.floor((Date.now() - t) / (1000 * 60 * 60 * 24));
}

export function assessRisk(patient: Patient, escalations: Escalation[]): RiskAssessment {
  const drivers: string[] = [];
  let score = 0;

  // Pilot P0-9: the hardcoded demo-patient override (score 100 / red regardless of
  // data) was removed — risk must always derive from real signals. Never fabricate
  // clinical values.

  // 1. Open escalations (strongest signal) — take the worst, add a little for volume.
  const open = escalations.filter((e) => e.status !== 'resolved');
  // An active emergency/urgent alert IS high risk regardless of the blended
  // numeric score — force the red tier so the patient highlights red and is not
  // shown as amber just because their other signals are quiet.
  const hasCriticalEscalation = open.some(
    (e) => e.level === 'emergency' || e.level === 'urgent',
  );
  let newestOpenEscalationAt: number | null = null;
  if (open.length) {
    const worst = open.reduce<Escalation['level']>((acc, e) => {
      return LEVEL_WEIGHT[e.level] > LEVEL_WEIGHT[acc] ? e.level : acc;
    }, 'moderate');
    score += LEVEL_WEIGHT[worst];
    if (open.length > 1) score += Math.min((open.length - 1) * 6, 18);
    drivers.push(
      open.length > 1
        ? `${open.length} open alerts (worst: ${worst})`
        : `Open ${worst} alert`,
    );

    // Track the freshest open escalation so the queue can float a brand-new
    // alert to the very top, ahead of patients with a higher static score.
    for (const e of open) {
      const t = new Date(e.createdAt).getTime();
      if (!Number.isNaN(t) && (newestOpenEscalationAt === null || t > newestOpenEscalationAt)) {
        newestOpenEscalationAt = t;
      }
    }
  }

  // 2. Care-manager priority.
  if (patient.priority) {
    score += PRIORITY_WEIGHT[patient.priority];
    if (patient.priority === 'A') drivers.push('Priority A panel');
  }

  // 3. Disease phase — active disease and post-acute are higher acuity.
  if (patient.diseasePhase === 'active-disease') {
    score += 16;
    drivers.push('Active disease phase');
  } else if (patient.diseasePhase === 'post-acute-followup') {
    score += 10;
    drivers.push('Post-acute follow-up');
  }

  // 4. Contact recency — silence is risk.
  const d = daysSince(patient.lastContactAt);
  if (d === null) {
    score += 8;
    drivers.push('No recorded contact');
  } else if (d >= 14) {
    score += 14;
    drivers.push(`No contact in ${d}d`);
  } else if (d >= 7) {
    score += 7;
    drivers.push(`Last contact ${d}d ago`);
  }

  score = Math.max(0, Math.min(100, Math.round(score)));

  const tier: RiskTier = hasCriticalEscalation
    ? 'red'
    : score >= 55
      ? 'red'
      : score >= 28
        ? 'amber'
        : 'green';

  if (!drivers.length) drivers.push('Stable, no active flags');

  return { score, tier, drivers: drivers.slice(0, 3), newestOpenEscalationAt };
}

export const TIER_LABEL: Record<RiskTier, string> = {
  red: 'High risk',
  amber: 'Watch',
  green: 'Stable',
};

export function patientName(p: { firstName?: string | null; lastName?: string | null; phone?: string }): string {
  const name = [p.firstName, p.lastName].filter(Boolean).join(' ').trim();
  return name || p.phone || 'Unknown patient';
}

export function initials(p: { firstName?: string | null; lastName?: string | null }): string {
  const f = (p.firstName || '').trim()[0] || '';
  const l = (p.lastName || '').trim()[0] || '';
  return (f + l).toUpperCase() || '–';
}
