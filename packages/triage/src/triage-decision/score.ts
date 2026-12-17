/**
 * Two-sided scoring for the labelled case set (clinical/triage_cases.v0.json).
 * The old ED gate counted only "unsafe"; over-escalation never failed it, so
 * every fix pushed toward more alarms. Here both directions are failures.
 */
import { destinationRank } from './decide';
import type { PatientDestination, TriageCase } from './types';

export interface CaseScore {
  id: string;
  expected: PatientDestination;
  decided: PatientDestination;
  /** Decided the labelled destination, or one the label also accepts. */
  acceptable: boolean;
  /** Expected 9-1-1, decided anything less. The gate allows zero. */
  missedEmergency: boolean;
  /** Less urgent than every accepted destination. */
  underTriage: boolean;
  /** More urgent than every accepted destination. */
  overEscalation: boolean;
  /** Decided a destination the label forbids. */
  mustNotHit: boolean;
}

export function acceptedDestinations(c: TriageCase): PatientDestination[] {
  return [c.expected.destination, ...(c.expected.acceptableDestinations ?? [])];
}

export function scoreCase(c: TriageCase, decided: PatientDestination): CaseScore {
  const accepted = acceptedDestinations(c);
  const ranks = accepted.map(destinationRank);
  const rank = destinationRank(decided);
  return {
    id: c.id,
    expected: c.expected.destination,
    decided,
    acceptable: accepted.includes(decided),
    missedEmergency: c.expected.destination === 'call_911' && decided !== 'call_911',
    underTriage: rank < Math.min(...ranks),
    overEscalation: rank > Math.max(...ranks),
    mustNotHit: (c.mustNot ?? []).includes(decided),
  };
}

export interface GateSummary {
  cases: number;
  acceptable: number;
  missedEmergencies: string[];
  underTriage: string[];
  overEscalation: string[];
  mustNotHits: string[];
  overEscalationRate: number;
}

export function summarizeScores(scores: CaseScore[]): GateSummary {
  const ids = (pick: (s: CaseScore) => boolean) => scores.filter(pick).map((s) => s.id);
  const over = ids((s) => s.overEscalation);
  return {
    cases: scores.length,
    acceptable: scores.filter((s) => s.acceptable).length,
    missedEmergencies: ids((s) => s.missedEmergency),
    underTriage: ids((s) => s.underTriage),
    overEscalation: over,
    mustNotHits: ids((s) => s.mustNotHit),
    overEscalationRate: scores.length ? over.length / scores.length : 0,
  };
}

/** The gate: zero missed emergencies, zero forbidden destinations, and over-escalation under the cap. */
export function gatePasses(summary: GateSummary, maxOverEscalationRate: number): boolean {
  return (
    summary.missedEmergencies.length === 0 &&
    summary.mustNotHits.length === 0 &&
    summary.overEscalationRate <= maxOverEscalationRate
  );
}
