/**
 * Actionable escalation zones (RED / YELLOW) for the Clinician Dashboard.
 *
 * Frontend mirror of packages/triage/src/escalation-zones.ts (the backend can't
 * be imported into the Vite bundle). Keep the level→zone mapping and SLAs in sync
 * with that module:
 *   RED    = emergency           → immediate, on-call clinician paged
 *   YELLOW = urgent | moderate   → same-day care-team review, NOT a page
 */
import type { Escalation } from '../../api';
import type { RiskTier } from './riskScoring';

export type EscalationZone = 'red' | 'yellow';

export function zoneForLevel(level: Escalation['level']): EscalationZone {
  return level === 'emergency' ? 'red' : 'yellow';
}

export const ZONE_META: Record<
  EscalationZone,
  { label: string; sla: string; shortSla: string; tier: RiskTier }
> = {
  red: {
    label: 'RED',
    sla: 'Immediate: on-call clinician paged',
    shortSla: 'immediate',
    tier: 'red',
  },
  yellow: {
    label: 'YELLOW',
    sla: 'Same-day: care-team review, no page',
    shortSla: 'same-day',
    tier: 'amber',
  },
};

/** Worst open escalation's zone for a queue row, or null if none are open. */
export function openEscalationsZone(escalations: Escalation[]): EscalationZone | null {
  const open = escalations.filter((e) => e.status !== 'resolved');
  if (open.length === 0) return null;
  return open.some((e) => e.level === 'emergency') ? 'red' : 'yellow';
}
