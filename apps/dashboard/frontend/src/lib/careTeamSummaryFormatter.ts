/**
 * Human-readable formatter for the `care_team_summary` patient memory attribute.
 *
 * The voice agent stores care-team summaries as structured JSON objects
 * (see `processCareTeamSummaryToolCall`). We want those objects rendered as
 * short, clear, clinician-friendly prose anywhere they surface in the UI
 * (dashboard notification toast, patient file, etc.) instead of as raw JSON.
 */

export interface CareTeamSummaryValue {
  confirmationStatus?: string | null;
  visitOrLabType?: string | null;
  keyNewInfo?: string | null;
  tasksForTeam?: Array<{
    task?: string;
    owner?: string;
    priority?: string;
    deadline?: string;
  }> | null;
  reschedulePreferences?: string | null;
  labPreference?: string | null;
  summaryNotes?: string | null;
  generatedAt?: string | null;
}

const VISIT_LABELS: Record<string, string> = {
  home_visit: 'Home visit',
  lab_order: 'Lab order',
  follow_up: 'Follow-up',
  medication_check: 'Medication check',
  other: 'Visit',
};

const STATUS_LABELS: Record<string, string> = {
  confirmed: 'confirmed',
  cancelled: 'cancelled',
  rescheduled: 'rescheduled',
  no_contact: 'no contact',
  voicemail_left: 'voicemail left',
  not_applicable: '',
};

const LAB_PREFERENCE_LABELS: Record<string, string> = {
  home_draw: 'home draw',
  lab_site: 'lab site',
  no_preference: 'no preference',
  not_applicable: '',
};

const OWNER_LABELS: Record<string, string> = {
  nurse: 'Nurse',
  care_manager: 'Care Manager',
  provider: 'Provider',
  scheduler: 'Scheduler',
  unassigned: 'Unassigned',
};

export function isCareTeamSummary(attribute: string | undefined | null): boolean {
  return attribute === 'care_team_summary';
}

function titleCase(value: string): string {
  return value
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function labelVisit(value?: string | null): string {
  if (!value) return 'Visit';
  return VISIT_LABELS[value] || titleCase(value);
}

function labelStatus(value?: string | null): string {
  if (!value) return '';
  return STATUS_LABELS[value] || titleCase(value);
}

/**
 * One-line headline describing the outcome (e.g. "Follow-up confirmed" or "Check-in complete").
 */
export function formatCareTeamSummaryHeadline(value: CareTeamSummaryValue): string {
  const statusKey = value.confirmationStatus?.trim().toLowerCase();
  if (statusKey === 'not_applicable') {
    return 'Check-in complete';
  }

  const visit = labelVisit(value.visitOrLabType);
  const status = labelStatus(value.confirmationStatus);
  if (!status) return visit;
  return `${visit} ${status}`;
}

/**
 * Short, human-readable single-line description suitable for a notification
 * toast or inline list entry.
 */
export function formatCareTeamSummaryShort(value: CareTeamSummaryValue): string {
  const parts: string[] = [formatCareTeamSummaryHeadline(value)];

  if (value.summaryNotes) {
    parts.push(value.summaryNotes.trim());
  } else if (value.keyNewInfo) {
    parts.push(`New info: ${value.keyNewInfo.trim()}`);
  }

  const taskCount = value.tasksForTeam?.length || 0;
  if (taskCount > 0) {
    parts.push(`${taskCount} task${taskCount === 1 ? '' : 's'} for the team`);
  }

  return parts.join(' · ');
}

/**
 * Multi-line, richly formatted version suitable for the patient file panel.
 */
export function formatCareTeamSummaryDetailed(value: CareTeamSummaryValue): string[] {
  const lines: string[] = [];

  lines.push(formatCareTeamSummaryHeadline(value));

  if (value.summaryNotes) {
    lines.push(value.summaryNotes.trim());
  }

  if (value.keyNewInfo) {
    lines.push(`New info from patient: ${value.keyNewInfo.trim()}`);
  }

  if (value.reschedulePreferences) {
    lines.push(`Reschedule preferences: ${value.reschedulePreferences.trim()}`);
  }

  const labPref = value.labPreference ? LAB_PREFERENCE_LABELS[value.labPreference] ?? titleCase(value.labPreference) : '';
  if (labPref) {
    lines.push(`Lab preference: ${labPref}`);
  }

  const tasks = value.tasksForTeam || [];
  if (tasks.length > 0) {
    lines.push('Tasks for the team:');
    for (const task of tasks) {
      const owner = task.owner ? (OWNER_LABELS[task.owner] || titleCase(task.owner)) : 'Unassigned';
      const priority = task.priority ? ` [${task.priority}]` : '';
      const deadline = task.deadline ? ` (by ${task.deadline})` : '';
      lines.push(`  • ${task.task || 'Task'}: ${owner}${priority}${deadline}`);
    }
  }

  return lines;
}

/**
 * Safely coerce an unknown value into the `CareTeamSummaryValue` shape if it
 * looks like one, otherwise return null.
 */
export function coerceCareTeamSummary(value: unknown): CareTeamSummaryValue | null {
  if (!value || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  const hasAnyKey =
    'confirmationStatus' in obj ||
    'visitOrLabType' in obj ||
    'summaryNotes' in obj ||
    'keyNewInfo' in obj ||
    'tasksForTeam' in obj;
  if (!hasAnyKey) return null;
  return obj as CareTeamSummaryValue;
}
