/**
 * Helpers for the Open Alerts panel: call numbering, alert-type wording, and the
 * two-sentence roll-up shown under each column heading.
 *
 * All pure and data-driven — nothing here invents clinical content. The summary
 * is assembled from counts, stored prompt types, and timestamps that are already
 * on the escalation rows.
 */

export interface AlertLike {
  id: string;
  promptType: string;
  level: 'moderate' | 'urgent' | 'emergency';
  createdAt: string;
  transcriptId?: string | null;
}

/**
 * Map transcript id -> 1-based call number, oldest call being 1.
 *
 * Callers hold transcripts newest-first for display; numbering has to run the
 * other way so "Call 1" is the patient's first call and a given call keeps its
 * number as new ones arrive.
 */
export function buildCallNumbers(
  transcripts: Array<{ id: string; startedAt: string }>
): Map<string, number> {
  const oldestFirst = [...transcripts].sort(
    (a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime()
  );
  return new Map(oldestFirst.map((transcript, index) => [transcript.id, index + 1]));
}

/**
 * "weight-gain-rapid" -> "weight gain rapid"; "discharge_warning_symptom" ->
 * "discharge warning symptom". Stored types use both kebab and snake case.
 */
export function humanizeAlertType(promptType: string): string {
  return promptType
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** "2 hours ago", "yesterday", "on Aug 1" — coarse on purpose. */
export function relativeTime(iso: string, now: Date = new Date()): string | null {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return null;
  const minutes = Math.round((now.getTime() - then.getTime()) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  return `on ${then.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
}

/** "a, b and c" — capped so the sentence cannot run away. */
function joinTypes(types: string[], max = 3): string {
  const shown = types.slice(0, max);
  const remainder = types.length - shown.length;
  const base =
    shown.length <= 1
      ? (shown[0] ?? '')
      : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
  if (remainder > 0) return `${base} and ${remainder} more`;
  return base;
}

/**
 * At most two sentences describing one column's alerts: what they are about, and
 * when the newest one landed. Returns '' for an empty list so the caller can skip
 * the block entirely.
 */
export function summarizeAlerts(
  alerts: AlertLike[],
  callNumbers?: Map<string, number>,
  now: Date = new Date()
): string {
  if (alerts.length === 0) return '';

  const types = [...new Set(alerts.map((alert) => humanizeAlertType(alert.promptType)))].filter(
    Boolean
  );
  // No count here: the column heading already reads "URGENT - 6", and repeating
  // it spent a third of a two-sentence summary restating what is directly above.
  const joined = joinTypes(types);
  const first = joined ? `${joined.charAt(0).toUpperCase()}${joined.slice(1)}.` : '';

  const newest = [...alerts].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  )[0];
  const when = relativeTime(newest.createdAt, now);
  const callNumber = newest.transcriptId ? callNumbers?.get(newest.transcriptId) : undefined;

  const second = !when
    ? ''
    : callNumber != null
      ? `Most recent ${when}, from call ${callNumber}.`
      : `Most recent ${when}.`;

  return [first, second].filter(Boolean).join(' ');
}

const WEEKDAY = '(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day';
const MONTH =
  '(?:January|February|March|April|May|June|July|August|September|October|November|December)';
const RELATIVE = '(?:today|yesterday|tomorrow|\\d+\\s+days?\\s+ago)';
/**
 * "Wednesday, July 22, 2026 (9 days ago)" — the spelled-out date the escalation
 * builder embeds, with its relative gloss in trailing parentheses.
 */
const VERBOSE_DATE = new RegExp(
  `${WEEKDAY},\\s+${MONTH}\\s+\\d{1,2},\\s+\\d{4}(?:\\s*\\((${RELATIVE})\\))?`,
  'gi'
);

/**
 * Strip the spelled-out dates from an alert description.
 *
 * Reasons read "…since last recorded 255 lb (Wednesday, July 22, 2026 (9 days
 * ago))" while the row above already carries a timestamp, so the long date is
 * visual noise. An informative relative gloss is KEPT — "(9 days ago)" is the
 * comparison window the number depends on, and dropping it would leave a weight
 * change with no interval attached.
 *
 * "(today)" is the exception and is dropped too: it restates the row's own
 * timestamp and carries no interval worth reading.
 *
 * Note the two are not the same instant in general — the row timestamp is when
 * the alert was raised, this date is when the earlier reading was taken.
 */
const UNINFORMATIVE_RELATIVE = /^today$/i;

export function stripVerboseDates(reason: string): string {
  if (!reason) return reason;
  return reason
    .replace(VERBOSE_DATE, (_match, relative?: string) =>
      relative && !UNINFORMATIVE_RELATIVE.test(relative) ? relative : ''
    )
    // Collapse the parens and spacing the removal leaves behind.
    .replace(/\(\s*\)/g, '')
    .replace(/\s+([.,;)])/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** "Mon, Aug 3 - 2:14 PM - Call 5" (the call segment is dropped if unknown). */
export function formatAlertOrigin(
  createdAt: string,
  callNumber?: number
): string {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) {
    return callNumber != null ? `Call ${callNumber}` : '';
  }
  const day = date.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return [day, time, callNumber != null ? `Call ${callNumber}` : null]
    .filter(Boolean)
    .join(' - ');
}
