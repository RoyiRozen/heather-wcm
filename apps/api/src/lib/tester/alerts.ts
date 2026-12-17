/**
 * Tester workflow: the alerts Heather raised on a tester's call. Pure.
 *
 * An alert is an `escalations` row on the tester's own synthetic patient. A row
 * belongs to exactly one call: by its transcript when it has one, else by time
 * (the newest call that had started, while live or within a short grace after
 * it ended, for an alert filed as the call closes).
 * Zones follow the product's own rule (`zoneForLevel`): emergency is red,
 * urgent and moderate are yellow.
 *
 * These are test patients: their alerts page only TEST_PAGE_RECIPIENTS, never
 * a real clinician. Shown to the tester who made them, so they can judge
 * whether Heather raised the right alert at the right level.
 */
import type { TesterCall } from '../../../../../packages/storage/src/schema';
import { zoneForLevel } from '../../../../../packages/triage/src/escalation-zones';

export type TesterAlertZone = 'red' | 'yellow';
export type TesterTier = 'red' | 'yellow' | 'none';

export interface TesterAlertView {
  id: string;
  zone: TesterAlertZone;
  /** Fixed words for the level: "Emergency", "Urgent" or "Moderate". */
  levelLabel: string;
  /** What the alert is about, in plain words ("Chest pain"). */
  topic: string;
  /** Heather's short reason, tags stripped and capped. */
  reason: string;
  /** Whether the test page reached anyone ("sent" | "failed" | "pending" | null). */
  notificationStatus: string | null;
  createdAt: string;
}

export interface EscalationLike {
  id: string;
  level: string;
  promptType: string;
  reason: string;
  transcriptId?: string | null;
  notificationStatus?: string | null;
  createdAt: Date | string;
}

/** After a call is over, an alert filed this long after its end still belongs to it. */
export const TESTER_ALERT_GRACE_MS = 3 * 60 * 1000;
const REASON_MAX = 160;

const LEVEL_LABEL: Record<string, string> = { emergency: 'Emergency', urgent: 'Urgent', moderate: 'Moderate' };

function topicOf(promptType: string): string {
  const words = promptType
    .replace(/^(ed|hf|wound)[-_]/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Alert';
}

/** Heather's reason without the system tags some writers add ("[second-reader:...]"). */
function cleanReason(reason: string): string {
  const text = reason
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[—–]/g, ',')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > REASON_MAX ? `${text.slice(0, REASON_MAX - 1).trimEnd()}…` : text;
}

type CallWindow = Pick<TesterCall, 'id' | 'transcriptId' | 'createdAt' | 'updatedAt' | 'status'>;

/**
 * Which call each escalation row belongs to: one call at most, so an alert is
 * never shown on two calls. A row with a transcript goes to the call with
 * that transcript. Otherwise it goes to the newest call that had started by
 * then, if that call was still live or had ended no more than the grace ago.
 */
export function callIdForEscalation(row: Pick<EscalationLike, 'transcriptId' | 'createdAt'>, calls: CallWindow[]): string | null {
  if (row.transcriptId) {
    const byTranscript = calls.find((call) => call.transcriptId === row.transcriptId);
    if (byTranscript) return byTranscript.id;
  }
  const at = new Date(row.createdAt).getTime();
  const started = calls
    .filter((call) => new Date(call.createdAt).getTime() <= at)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  const newest = started[0];
  if (!newest) return null;
  if (newest.status === 'in_progress') return newest.id;
  return at <= new Date(newest.updatedAt).getTime() + TESTER_ALERT_GRACE_MS ? newest.id : null;
}

/** The escalation rows that belong to one call (of all the session's calls). */
export function escalationsForCall<E extends EscalationLike>(call: CallWindow, calls: CallWindow[], rows: E[]): E[] {
  const all = calls.some((candidate) => candidate.id === call.id) ? calls : [...calls, call];
  return rows.filter((row) => callIdForEscalation(row, all) === call.id);
}

export function toAlertView(row: EscalationLike): TesterAlertView | null {
  const level = row.level as Parameters<typeof zoneForLevel>[0];
  if (!LEVEL_LABEL[row.level]) return null;
  return {
    id: row.id,
    zone: zoneForLevel(level),
    levelLabel: LEVEL_LABEL[row.level],
    topic: topicOf(row.promptType),
    reason: cleanReason(row.reason),
    notificationStatus: row.notificationStatus ?? null,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

/** One call's alerts, oldest first. `calls` is every call of the session. */
export function alertsForCall(call: CallWindow, calls: CallWindow[], rows: EscalationLike[]): TesterAlertView[] {
  return escalationsForCall(call, calls, rows)
    .map(toAlertView)
    .filter((alert): alert is TesterAlertView => alert !== null)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** The highest tier a call reached: red, yellow, or none. */
export function actualTierOf(alerts: Array<Pick<TesterAlertView, 'zone'>>): TesterTier {
  if (alerts.some((alert) => alert.zone === 'red')) return 'red';
  if (alerts.some((alert) => alert.zone === 'yellow')) return 'yellow';
  return 'none';
}
