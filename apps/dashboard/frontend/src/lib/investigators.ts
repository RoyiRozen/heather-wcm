/**
 * Admin -> Investigators: labels and computed lines (pure, unit-tested).
 * No em dashes in any of this copy.
 */
import type {
  InvestigatorPatientGroup,
  InvestigatorReportRunSummary,
  InvestigatorReportStatus,
  InvestigatorRole,
  StudyInvestigator,
} from '../api';

export const INVESTIGATORS_TITLE = 'Investigators';
export const INVESTIGATORS_HELPER =
  "Investigators get a weekly email every Monday at 7:00 AM Eastern with last week's patient conversations, escalations and a short clinical summary for each patient.";
export const HELD_BANNER =
  "Weekly emails are on hold until the email provider's BAA is confirmed. Reports are still built every Monday and you can preview them here.";
export const FULL_NAME_NOTE = "Available after the email provider's BAA is confirmed.";
export const LABEL_SETTING_TITLE = 'Show patients in the email as';

export const ROLE_OPTIONS: Array<{ value: InvestigatorRole; label: string }> = [
  { value: 'principal_investigator', label: 'Principal investigator' },
  { value: 'co_investigator', label: 'Co-investigator' },
];

export const GROUP_OPTIONS: Array<{ value: InvestigatorPatientGroup; label: string }> = [
  { value: 'all', label: 'All patients' },
  { value: 'ed', label: 'Emergency Department' },
  { value: 'ctp', label: 'Care Transitions (CTP)' },
];

export const ROLE_LABELS = Object.fromEntries(ROLE_OPTIONS.map((o) => [o.value, o.label])) as Record<InvestigatorRole, string>;
export const GROUP_LABELS = Object.fromEntries(GROUP_OPTIONS.map((o) => [o.value, o.label])) as Record<
  InvestigatorPatientGroup,
  string
>;

const MONTH_DAY = (tz: string) => new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'short', day: 'numeric' });

function zoneShort(date: Date, tz: string): string {
  for (const timeZoneName of ['shortGeneric', 'short'] as const) {
    try {
      const part = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        timeZoneName: timeZoneName as Intl.DateTimeFormatOptions['timeZoneName'],
      })
        .formatToParts(date)
        .find((p) => p.type === 'timeZoneName');
      if (part?.value) return part.value;
    } catch {
      // try the next form
    }
  }
  return tz;
}

/** "Oct 5 to Oct 11" for a week stored as [start, end). */
export function weekRange(start: string, end: string, tz: string): string {
  const last = new Date(new Date(end).getTime() - 1);
  const md = MONTH_DAY(tz);
  return `${md.format(new Date(start))} to ${md.format(last)}`;
}

/** "Next report: Monday, Oct 12 at 7:00 AM ET, covering Oct 5 to Oct 11." */
export function nextReportLine(status: Pick<InvestigatorReportStatus, 'nextSendAt' | 'nextWeekCovered' | 'timezone'>): string {
  const at = new Date(status.nextSendAt);
  const tz = status.timezone;
  const day = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', month: 'short', day: 'numeric' }).format(at);
  const time = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' })
    .format(at)
    .replace(/\u202f/g, ' ');
  const covered = weekRange(status.nextWeekCovered.start, status.nextWeekCovered.end, tz);
  return `Next report: ${day} at ${time} ${zoneShort(at, tz)}, covering ${covered}.`;
}

export type StatusTone = 'ok' | 'watch' | 'high' | 'neutral';

/** Plain status words for the past-reports list. Held and failed are never hidden. */
export function runStatusLabel(run: Pick<InvestigatorReportRunSummary, 'status' | 'heldReason'>): { label: string; tone: StatusTone } {
  switch (run.status) {
    case 'sent':
      return { label: 'Sent', tone: 'ok' };
    case 'partly_sent':
      return { label: 'Partly sent', tone: 'watch' };
    case 'failed':
      return { label: 'Failed', tone: 'high' };
    case 'held':
      if (run.heldReason === 'no_domain_allowlist') return { label: 'Held: no allowed domains', tone: 'watch' };
      if (run.heldReason === 'all_recipients_skipped') return { label: 'Held: every recipient skipped', tone: 'watch' };
      return { label: 'Held: BAA not confirmed', tone: 'watch' };
    case 'building':
      return { label: 'Building', tone: 'neutral' };
    default:
      return { label: 'Ready, not sent yet', tone: 'neutral' };
  }
}

const SKIP_LABELS: Record<string, string> = {
  removed: 'removed',
  report_off: 'report switched off',
  group_changed: 'patient group changed',
  domain_not_allowed: 'domain not allowed',
  not_in_send_only_to: 'test mode, not on the send list',
};

/** The "Last sent" cell. */
export function lastSentLabel(lastDelivery: StudyInvestigator['lastDelivery'], tz: string): string {
  if (!lastDelivery) return 'Never';
  const when = lastDelivery.at ? MONTH_DAY(tz).format(new Date(lastDelivery.at)) : '';
  switch (lastDelivery.status) {
    case 'sent':
      return when ? `Sent ${when}` : 'Sent';
    case 'failed':
      return when ? `Failed ${when}` : 'Failed';
    case 'skipped':
      return `Skipped (${SKIP_LABELS[lastDelivery.skipReason ?? ''] ?? 'not sent'})`;
    default:
      return 'Sending';
  }
}

export const TONE_STYLES: Record<StatusTone, { color: string; background: string }> = {
  ok: { color: '#4E8C73', background: '#E5F0EA' },
  watch: { color: '#B57A43', background: '#F8EADB' },
  high: { color: '#D2553F', background: '#FBE7E0' },
  neutral: { color: '#4E7BA6', background: '#E8F1FA' },
};
