/**
 * The "why" on the alert card (Nov 25, 2026). For an alert raised on a call or
 * text where the triage decision answered, the decision behind it: how the
 * symptom compared with discharge, whether it was happening now, who decided
 * (the 911 list, the model under the rules, unsure, or today's rules when the
 * model did not answer), what the rules changed, and the model's short reason.
 *
 * Pure: the route reads the rows (triageDecisionRepository.listForTranscript)
 * and passes them in. Only LIVE, DECIDED rows count, made on the same
 * conversation from 15 minutes before the alert to 2 minutes after it; the
 * newest wins. No match = null = the card shows nothing new. The rows hold no
 * patient words (a hash only); the reason is the model's own short sentence.
 */
import type { TriageDecisionRow } from '../../../../../packages/storage/src/schema';

export interface AlertDecisionBasis {
  decidedBy: string;
  destination: string | null;
  careTeam: string | null;
  comparedToDischarge: string;
  happeningNow: string;
  redSignId: string | null;
  adjustments: string[];
  reason: string | null;
  /** What the older rules would have decided for the same words. */
  todayTier: string | null;
}

const BEFORE_MS = 15 * 60 * 1000;
const AFTER_MS = 2 * 60 * 1000;

function time(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function pickAlertDecisionBasis(
  escalation: { createdAt: Date | string | null; transcriptId: string | null },
  rows: readonly TriageDecisionRow[]
): AlertDecisionBasis | null {
  const at = time(escalation.createdAt);
  if (at === null || !escalation.transcriptId) return null;
  const candidates = rows
    .filter((row) => row.transcriptId === escalation.transcriptId && row.mode === 'live' && row.step === 'decided')
    .map((row) => ({ row, ms: time(row.createdAt) }))
    .filter((c): c is { row: TriageDecisionRow; ms: number } => c.ms !== null && c.ms >= at - BEFORE_MS && c.ms <= at + AFTER_MS)
    .sort((a, b) => b.ms - a.ms);
  const row = candidates[0]?.row;
  if (!row || !row.decidedBy) return null;
  return {
    decidedBy: row.decidedBy,
    destination: row.destination ?? null,
    careTeam: row.careTeam ?? null,
    comparedToDischarge: row.comparedToDischarge,
    happeningNow: row.happeningNow,
    redSignId: row.redSignId ?? null,
    adjustments: Array.isArray(row.adjustments) ? row.adjustments : [],
    reason: row.reason ? row.reason.slice(0, 240) : null,
    todayTier: row.todayTier ?? null,
  };
}
