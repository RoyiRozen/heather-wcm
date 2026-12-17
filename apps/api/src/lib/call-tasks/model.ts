/**
 * Live task checklist, the pure model (FEATURE_CALL_TASK_CHECKLIST, off by default).
 *
 * On a call Heather branches off into actions: she alerts the care team, logs a
 * weight, schedules the next call, updates a discharge-plan item, asks to book a
 * visit. Every one of those is a tool call, and every tool call has a result.
 * This module turns them into a short checklist a clinician can read at a glance:
 *
 *   done     (green)   the action went through
 *   pending  (yellow)  it is running, or it is waiting on someone
 *   failed   (red)     it did not go through, or it failed and Heather is
 *                      trying again
 *
 * Four rules keep the checklist honest:
 *
 *   1. Nothing is inferred. A row is a tool Heather actually called, or an
 *      escalation row that actually exists for the call. No model call here.
 *   2. Reads are not tasks. Looking something up (education, a medicine, the
 *      chart, the discharge plan) never becomes a row. Only actions do.
 *   3. The words are fixed. Labels and status lines come from the tables below.
 *      The only argument text shown is a short item name (a medicine, a symptom,
 *      a teach-back topic), capped, with long digit runs removed.
 *   4. An alert is not done until it lands. The row stays yellow until the
 *      escalation's `notificationStatus` says the page or notice was sent, and
 *      turns red when it failed. That value is read, never guessed.
 *
 * Pure: no DB, no network, no clock except the times the caller passes in.
 */

export type CallTaskStatus = 'pending' | 'done' | 'failed';

export type CallTaskReason =
  // pending
  | 'working'
  | 'needs_confirmation'
  | 'awaiting_approval'
  | 'needs_more_info'
  | 'waiting_consent'
  | 'awaiting_call'
  | 'handed_to_care_team'
  | 'alert_sending'
  | 'alert_queued'
  // ED pilot program (2026-10-16): nobody paged on purpose; the alert waits on the dashboard.
  | 'alert_after_hours'
  | 'alert_not_paged'
  // done
  | 'saved'
  | 'scheduled'
  | 'sent'
  | 'verified'
  | 'transfer_started'
  | 'alert_sent'
  | 'already_alerted'
  | 'no_alert_needed'
  | 'nothing_to_do'
  | 'unchanged'
  // failed
  | 'retrying'
  | 'error'
  | 'not_recorded'
  | 'not_verified'
  | 'alert_failed'
  | 'rejected';

export type CallTaskRefType = 'escalation' | 'scheduled_appointment';

/** 'automatic' = an alert raised on the call without a tool row (escalation listener, safety net, wound check). */
export type CallTaskSource = 'heather' | 'automatic';

/** One row of the checklist, as the tracker holds it and the table stores it. */
export interface CallTaskState {
  taskKey: string;
  toolName: string;
  label: string;
  detail: string | null;
  status: CallTaskStatus;
  reason: CallTaskReason;
  attempts: number;
  failures: number;
  refType: CallTaskRefType | null;
  refId: string | null;
  /** Escalation level when the row is an alert (emergency pages, the rest notify). */
  level: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  updatedAt: Date;
  /** Bumped on every change. The table only accepts a higher version. */
  version: number;
}

/** What the card renders. Built from a state (plus alert delivery when known). */
export interface CallTaskViewItem {
  id: string;
  taskKey: string;
  label: string;
  detail: string | null;
  status: CallTaskStatus;
  reason: CallTaskReason;
  statusText: string;
  attempts: number;
  failures: number;
  source: CallTaskSource;
  startedAt: string;
  updatedAt: string;
}

/* ------------------------------------------------------------------ */
/* Which tools are tasks                                                */
/* ------------------------------------------------------------------ */

export interface CallTaskSpec {
  /** Base key. Two tools that do the same job share one (log_weight / log_daily_weight). */
  key: string;
  /** Plain words, what Heather is doing. */
  label: string;
  /** Status line when the tool succeeds and the result says nothing more specific. */
  done: CallTaskReason;
  /**
   * Arguments that tell two calls of this tool apart and name the item (first
   * non-empty wins). Without them, a second call is another try at the same row.
   */
  itemArgs?: readonly string[];
  /** The item is an enum-like key ("return_precautions"): show it as words. */
  itemIsKey?: boolean;
}

/**
 * The tools that are actions. Any tool not listed here (education lookups,
 * medicine lookups, chart reads, motivational helpers, agenda bookkeeping,
 * end_conversation, dev tools) is not a task and never shows.
 */
export const CALL_TASK_SPECS: Readonly<Record<string, CallTaskSpec>> = {
  verify_patient_identity: { key: 'verify_identity', label: 'Confirm who is on the phone', done: 'verified' },
  record_third_party_permission: {
    key: 'third_party_permission',
    label: 'Record permission to talk with a caregiver',
    done: 'saved',
  },
  create_escalation: {
    key: 'alert_care_team',
    label: 'Alert the care team',
    done: 'alert_sent',
    itemArgs: ['promptType'],
    itemIsKey: true,
  },
  triage_escalation: {
    key: 'triage',
    label: 'Check a symptom and alert if needed',
    done: 'alert_sent',
    itemArgs: ['suspectedType'],
    itemIsKey: true,
  },
  send_care_team_summary: { key: 'care_team_summary', label: 'Send a summary to the care team', done: 'sent' },
  reroute_call: { key: 'transfer_call', label: 'Transfer the call to a person', done: 'transfer_started' },
  create_scheduled_appointment: { key: 'request_appointment', label: 'Request an appointment', done: 'saved' },
  update_appointment: { key: 'update_appointment', label: 'Update an appointment', done: 'saved' },
  record_followup_appointment_status: {
    key: 'followup_visit_status',
    label: 'Record the follow-up visit status',
    done: 'saved',
  },
  record_appointment_availability: {
    key: 'booking_availability',
    label: 'Note good times to book a visit',
    done: 'saved',
  },
  record_contact_preferences: { key: 'contact_preferences', label: 'Update contact preferences', done: 'saved' },
  record_loop_update: {
    key: 'discharge_plan_update',
    label: 'Update a discharge plan item',
    done: 'saved',
    itemArgs: ['loopKind', 'update'],
    itemIsKey: true,
  },
  set_next_call_time: { key: 'next_call', label: 'Schedule the next call', done: 'scheduled' },
  schedule_patient_message: { key: 'scheduled_text', label: 'Schedule a text to the patient', done: 'scheduled' },
  send_text_message: { key: 'text_patient_now', label: 'Text the patient during the call', done: 'sent' },
  confirm_escalation_outcome: {
    key: 'confirm_alert_outcome',
    label: 'Confirm what happened after an alert',
    done: 'saved',
  },
  resolve_escalation: {
    key: 'resolve_alert',
    label: 'Note that the patient says an alert is sorted',
    done: 'saved',
  },
  log_daily_weight: { key: 'log_weight', label: 'Log weight', done: 'saved' },
  log_weight: { key: 'log_weight', label: 'Log weight', done: 'saved' },
  log_medication_adherence: {
    key: 'log_medicine',
    label: 'Log a medicine',
    done: 'saved',
    itemArgs: ['medicationName'],
  },
  log_symptom_report: { key: 'log_symptom', label: 'Log a symptom', done: 'saved', itemArgs: ['symptom'] },
  log_teach_back_result: {
    key: 'teach_back',
    label: 'Check understanding (teach-back)',
    done: 'saved',
    itemArgs: ['itemKey'],
    itemIsKey: true,
  },
  record_baseline_understanding: {
    key: 'baseline_understanding',
    label: 'Record what the patient already understands',
    done: 'saved',
    itemArgs: ['itemKey', 'topic'],
    itemIsKey: true,
  },
  record_topic_score: {
    key: 'teach_back',
    label: 'Check understanding (teach-back)',
    done: 'saved',
    itemArgs: ['topic'],
    itemIsKey: true,
  },
  // Wound care protocol (FEATURE_WOUND_CARE_PROTOCOL). A page the wound check
  // raises itself has no tool row; it shows as an automatic alert row.
  record_wound_check: { key: 'wound_check', label: 'Check the wound', done: 'saved' },
  record_wound_supplies_status: { key: 'wound_supplies', label: 'Check wound care supplies', done: 'saved' },
  // The symptom check (FEATURE_SYMPTOM_CHECK): yellow while it asks, done once it decides.
  check_symptom: { key: 'symptom_check', label: 'Check a symptom', done: 'saved', itemArgs: ['family'], itemIsKey: true },
  // Discharge photos (FEATURE_DISCHARGE_PHOTOS). get_discharge_photo_facts is a
  // read, so it has no row.
  request_discharge_photo: {
    key: 'paperwork_photo',
    label: 'Ask for a photo of the discharge papers',
    done: 'sent',
    itemArgs: ['topic'],
    itemIsKey: true,
  },
};

export function callTaskSpecFor(toolName: string | null | undefined): CallTaskSpec | null {
  if (!toolName) return null;
  return Object.prototype.hasOwnProperty.call(CALL_TASK_SPECS, toolName) ? CALL_TASK_SPECS[toolName] : null;
}

/* ------------------------------------------------------------------ */
/* Words                                                                */
/* ------------------------------------------------------------------ */

const REASON_TEXT: Readonly<Record<CallTaskReason, string>> = {
  working: 'Working on it',
  needs_confirmation: 'Waiting for the patient to confirm',
  awaiting_approval: 'Waiting for care team approval',
  needs_more_info: 'Asking the patient a follow-up question',
  waiting_consent: "Waiting for the patient's OK",
  awaiting_call: 'Waiting on a call to the clinic',
  handed_to_care_team: 'Handed to the care team',
  alert_sending: 'Notifying the care team',
  alert_queued: 'Queued for the next business-day review',
  alert_after_hours: 'After hours: review in the morning',
  alert_not_paged: 'On the dashboard, nobody paged (no ED on-call list)',
  saved: 'Saved',
  scheduled: 'Scheduled',
  sent: 'Sent',
  verified: 'Confirmed',
  transfer_started: 'Transfer started',
  alert_sent: 'Care team notified',
  already_alerted: 'Care team was already alerted',
  no_alert_needed: 'No alert needed',
  nothing_to_do: 'Nothing to do',
  unchanged: 'No change needed',
  retrying: 'Trying again',
  error: 'Did not go through',
  not_recorded: 'Could not be saved',
  not_verified: 'Could not confirm identity',
  alert_failed: 'Notice did not go through',
  rejected: 'Not approved by the care team',
};

/** An emergency pages the on-call clinician; every other level is a notice. */
export function statusTextFor(reason: CallTaskReason, level?: string | null): string {
  const emergency = String(level ?? '').toLowerCase() === 'emergency';
  if (emergency) {
    if (reason === 'alert_sending') return 'Paging the on-call clinician';
    if (reason === 'alert_sent') return 'On-call clinician paged';
    if (reason === 'alert_failed') return 'Page did not go through';
  }
  return REASON_TEXT[reason] ?? 'Working on it';
}

const MAX_DETAIL = 60;

/** Enum-like key to words: "return_precautions" -> "Return precautions". */
export function humanizeKey(value: string): string {
  const words = value.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : '';
}

/**
 * A short item name for display. Runs of four or more digits are dropped (a
 * phone number, a date, an id never belongs on the card) and the result is capped.
 */
export function cleanItemText(value: string, isKey = false): string | null {
  const base = isKey ? humanizeKey(value) : value.replace(/\s+/g, ' ').trim();
  const scrubbed = base.replace(/\d{4,}/g, '').replace(/\s+/g, ' ').trim();
  if (!scrubbed) return null;
  const capped = scrubbed.length > MAX_DETAIL ? `${scrubbed.slice(0, MAX_DETAIL - 1).trimEnd()}…` : scrubbed;
  return isKey ? capped : capped.charAt(0).toUpperCase() + capped.slice(1);
}

function firstItemArg(spec: CallTaskSpec, args: Record<string, unknown>): string | null {
  for (const name of spec.itemArgs ?? []) {
    const value = args[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

export function levelLabel(level: unknown): string | null {
  const value = String(level ?? '').trim().toLowerCase();
  if (!value) return null;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * The row key inside one call: the spec key, plus the item when the tool is
 * one-per-item (two different medicines are two rows, the same medicine twice
 * is two tries at one row).
 */
export function taskKeyFor(spec: CallTaskSpec, args: Record<string, unknown>): string {
  const item = firstItemArg(spec, args);
  if (!item) return spec.key;
  const part = item
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return part ? `${spec.key}:${part}` : spec.key;
}

export interface DetailOptions {
  /** Escalation prompt id -> its display name ("weight-gain-rapid" -> "Rapid Weight Gain"). */
  promptName?: (promptType: string) => string | null | undefined;
}

/** The small grey line under the label. */
export function detailFor(
  spec: CallTaskSpec,
  args: Record<string, unknown>,
  options: DetailOptions = {}
): string | null {
  if (spec.key === 'alert_care_team') {
    const promptType = typeof args.promptType === 'string' ? args.promptType.trim() : '';
    const name = promptType ? options.promptName?.(promptType) ?? humanizeKey(promptType) : null;
    const parts = [levelLabel(args.level), name ? cleanItemText(name) : null].filter(Boolean);
    return parts.length ? parts.join(' · ') : null;
  }
  const item = firstItemArg(spec, args);
  if (!item) return null;
  const text = cleanItemText(item, Boolean(spec.itemIsKey));
  if (spec.key === 'log_medicine' && text && typeof args.taken === 'boolean') {
    return `${text} · ${args.taken ? 'taken' : 'missed'}`;
  }
  return text;
}

/* ------------------------------------------------------------------ */
/* Reading a tool result                                               */
/* ------------------------------------------------------------------ */

export interface ToolOutcome {
  status: CallTaskStatus;
  reason: CallTaskReason;
  refType?: CallTaskRefType | null;
  refId?: string | null;
  level?: string | null;
}

/** Result statuses that mean "waiting", and on what. */
const PENDING_STATUSES: Readonly<Record<string, CallTaskReason>> = {
  pending_approval: 'awaiting_approval',
  pending_review: 'awaiting_approval',
  awaiting_approval: 'awaiting_approval',
  needs_live_evidence: 'needs_more_info',
  needs_clarification: 'needs_more_info',
  // The server guard sent the model back to the symptom check (FEATURE_SYMPTOM_CHECK).
  needs_symptom_check: 'needs_more_info',
  // Voice noise guard: a fragment was not taken as the patient's answer; Heather asks again.
  needs_clear_answer: 'needs_more_info',
  awaiting_call: 'awaiting_call',
  deferred: 'handed_to_care_team',
  exception: 'handed_to_care_team',
};

/** Result statuses that are a finished, successful answer with nothing left to do. */
const QUIET_DONE_STATUSES: Readonly<Record<string, CallTaskReason>> = {
  unchanged: 'unchanged',
  no_call: 'nothing_to_do',
  ignored: 'nothing_to_do',
  skipped: 'nothing_to_do',
  no_open_loop: 'nothing_to_do',
  not_escalation: 'no_alert_needed',
  cancelled: 'no_alert_needed',
  duplicate_existing: 'already_alerted',
  already_scheduled: 'scheduled',
};

/** request_discharge_photo result statuses (plan 3.8 step 12). */
const PAPERWORK_PHOTO_OUTCOMES: Readonly<Record<string, ToolOutcome>> = {
  texted: { status: 'done', reason: 'sent' },
  texted_pending: { status: 'done', reason: 'sent' },
  requested: { status: 'done', reason: 'saved' },
  declined: { status: 'done', reason: 'saved' },
  later: { status: 'done', reason: 'saved' },
  declined_recently: { status: 'done', reason: 'nothing_to_do' },
  text_failed: { status: 'failed', reason: 'error' },
};

/** Error codes that are a gate Heather is expected to clear, not a failure. */
const GATE_ERRORS: Readonly<Record<string, CallTaskReason>> = {
  consent_required: 'waiting_consent',
  // Held until the check-in topics are covered; sent later in the call or at its end.
  care_team_summary_not_ready: 'needs_more_info',
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // A bare string result (a legacy escalation id) is handled by the caller.
    }
  }
  return null;
}

function stringField(record: Record<string, unknown>, name: string): string {
  const value = record[name];
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Read one tool result into a status. Specific tools first (alerts, identity),
 * then the conventions every handler follows: `error` / `status: 'error'` /
 * `recorded: false` fail, a listed waiting status is pending, everything else
 * that came back is done.
 */
export function interpretToolResult(toolName: string, args: Record<string, unknown>, result: unknown): ToolOutcome {
  const spec = callTaskSpecFor(toolName);
  const doneReason: CallTaskReason = spec?.done ?? 'saved';
  const record = asRecord(result);

  // A legacy create_escalation returns the new row's id as a bare string.
  if (!record) {
    if (typeof result === 'string' && /^[0-9a-f-]{36}$/i.test(result.trim()) && spec?.key === 'alert_care_team') {
      return { status: 'pending', reason: 'alert_sending', refType: 'escalation', refId: result.trim(), level: stringOrNull(args.level) };
    }
    if (result === null || result === undefined) return { status: 'failed', reason: 'error' };
    return { status: 'done', reason: doneReason };
  }

  const status = stringField(record, 'status');
  const errorCode = typeof record.error === 'string' ? record.error.trim() : record.error ? 'error' : '';

  if (errorCode && GATE_ERRORS[errorCode]) return { status: 'pending', reason: GATE_ERRORS[errorCode] };

  // Alerts: yellow until the page or notice lands (the view folds that in).
  if (spec && (spec.key === 'alert_care_team' || spec.key === 'triage')) {
    const escalationId = stringField(record, 'escalationId') || null;
    const level = stringField(record, 'level') || stringOrNull(args.level);
    if (errorCode || status === 'error' || record.recorded === false) {
      return { status: 'failed', reason: 'error', level };
    }
    if (status === 'duplicate_existing') {
      return { status: 'done', reason: 'already_alerted', refType: escalationId ? 'escalation' : null, refId: escalationId, level };
    }
    if (PENDING_STATUSES[status]) return { status: 'pending', reason: PENDING_STATUSES[status], level };
    if (QUIET_DONE_STATUSES[status]) return { status: 'done', reason: QUIET_DONE_STATUSES[status], level };
    if (escalationId) {
      return { status: 'pending', reason: 'alert_sending', refType: 'escalation', refId: escalationId, level };
    }
    // Created with no id to follow (older result shapes): the row exists, say so plainly.
    return { status: 'done', reason: 'alert_sent', level };
  }

  // The symptom check: asking waits on the patient; a decision is done (its alert is its own row).
  if (spec?.key === 'symptom_check' && !errorCode) {
    if (status === 'asking' || status === 'await_identity') return { status: 'pending', reason: 'needs_more_info' };
    if (status === 'unavailable') return { status: 'failed', reason: 'error' };
    if (status === 'no_check') return { status: 'done', reason: 'nothing_to_do' };
    if (status === 'decided') {
      const tier = stringField(record, 'tier');
      return { status: 'done', reason: tier === 'green' ? 'no_alert_needed' : record.escalated === true ? 'alert_sent' : 'saved' };
    }
  }

  if (spec?.key === 'paperwork_photo' && !errorCode) {
    const outcome = PAPERWORK_PHOTO_OUTCOMES[status];
    if (outcome) return { ...outcome };
  }

  if (errorCode || status === 'error') return { status: 'failed', reason: 'error' };
  if (record.recorded === false) return { status: 'failed', reason: 'not_recorded' };
  if (record.success === false || record.ok === false) return { status: 'failed', reason: 'error' };

  if (spec?.key === 'verify_identity' && record.verified === false) {
    return { status: 'failed', reason: 'not_verified' };
  }
  if (record.needsConfirmation === true) return { status: 'pending', reason: 'needs_confirmation' };
  // The wound check answers "incomplete" until every question in its tree is asked.
  if (stringField(record, 'outcome') === 'incomplete') return { status: 'pending', reason: 'needs_more_info' };
  if (PENDING_STATUSES[status]) {
    const appointmentId = stringField(record, 'appointmentId') || null;
    return {
      status: 'pending',
      reason: PENDING_STATUSES[status],
      ...(appointmentId && spec?.key === 'request_appointment'
        ? { refType: 'scheduled_appointment' as const, refId: appointmentId }
        : {}),
    };
  }
  if (QUIET_DONE_STATUSES[status]) return { status: 'done', reason: QUIET_DONE_STATUSES[status] };
  if (status === 'scheduled' || status === 'rescheduled') return { status: 'done', reason: 'scheduled' };
  return { status: 'done', reason: doneReason };
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/* ------------------------------------------------------------------ */
/* One row through a call                                               */
/* ------------------------------------------------------------------ */

export interface AttemptInput {
  taskKey: string;
  toolName: string;
  label: string;
  detail: string | null;
  at: Date;
}

function fresh(input: AttemptInput): CallTaskState {
  return {
    taskKey: input.taskKey,
    toolName: input.toolName,
    label: input.label,
    detail: input.detail,
    status: 'pending',
    reason: 'working',
    attempts: 0,
    failures: 0,
    refType: null,
    refId: null,
    level: null,
    startedAt: input.at,
    finishedAt: null,
    updatedAt: input.at,
    version: 0,
  };
}

/**
 * Heather called the tool. A first try is yellow ("Working on it"). A try after
 * a failure stays red and says "Trying again": the row does not go quiet
 * while the thing that broke is being retried.
 */
export function startAttempt(prev: CallTaskState | undefined, input: AttemptInput): CallTaskState {
  const base = prev ?? fresh(input);
  const retryAfterFailure = base.status === 'failed';
  return {
    ...base,
    toolName: input.toolName,
    detail: input.detail ?? base.detail,
    status: retryAfterFailure ? 'failed' : 'pending',
    reason: retryAfterFailure ? 'retrying' : 'working',
    attempts: base.attempts + 1,
    finishedAt: null,
    updatedAt: input.at,
    version: base.version + 1,
  };
}

/** The tool came back. A completion with no start on record counts as one try. */
export function completeAttempt(
  prev: CallTaskState | undefined,
  input: AttemptInput & { outcome: ToolOutcome }
): CallTaskState {
  const base = prev ?? { ...fresh(input), attempts: 1 };
  const { outcome } = input;
  return {
    ...base,
    toolName: input.toolName,
    detail: input.detail ?? base.detail,
    status: outcome.status,
    reason: outcome.reason,
    attempts: Math.max(base.attempts, 1),
    failures: base.failures + (outcome.status === 'failed' ? 1 : 0),
    refType: outcome.refType !== undefined ? outcome.refType ?? null : base.refType,
    refId: outcome.refId !== undefined ? outcome.refId ?? null : base.refId,
    level: outcome.level ?? base.level,
    finishedAt: outcome.status === 'pending' ? null : input.at,
    updatedAt: input.at,
    version: base.version + 1,
  };
}

/** The tool threw. */
export function failAttempt(prev: CallTaskState | undefined, input: AttemptInput): CallTaskState {
  return completeAttempt(prev, { ...input, outcome: { status: 'failed', reason: 'error' } });
}

/* ------------------------------------------------------------------ */
/* Alert delivery and the view                                          */
/* ------------------------------------------------------------------ */

/** The slice of an escalation row the checklist reads. */
export interface EscalationDelivery {
  id: string;
  level: string;
  promptType: string;
  notificationStatus: 'pending' | 'sent' | 'failed' | 'skipped' | string;
  /** ED pilot program (0120): why nobody was paged on purpose, with notificationStatus 'skipped'. */
  notificationSkipReason?: string | null;
  afterHours: boolean;
  createdAt: Date;
  transcriptId: string | null;
}

const ALERT_DELIVERY_REASONS: ReadonlySet<CallTaskReason> = new Set([
  'alert_sending',
  'alert_queued',
  'alert_sent',
  'alert_failed',
  'alert_after_hours',
  'alert_not_paged',
]);

/**
 * Fold what really happened to the page into an alert row. Only rows whose
 * status is ABOUT delivery move; "already alerted" and tool failures keep
 * what the tool said.
 */
export function applyEscalationDelivery(task: CallTaskState, delivery: EscalationDelivery | undefined): CallTaskState {
  if (!delivery || task.refType !== 'escalation' || task.refId !== delivery.id) return task;
  if (!ALERT_DELIVERY_REASONS.has(task.reason)) return task;
  const level = delivery.level || task.level;
  if (delivery.notificationStatus === 'sent') return { ...task, status: 'done', reason: 'alert_sent', level };
  if (delivery.notificationStatus === 'failed') return { ...task, status: 'failed', reason: 'alert_failed', level };
  // ED pilot program: a deliberate skip is yellow (the alert waits on the
  // dashboard), never green: nobody was paged.
  if (delivery.notificationStatus === 'skipped') {
    return {
      ...task,
      status: 'pending',
      reason: delivery.notificationSkipReason === 'outside_hours' ? 'alert_after_hours' : 'alert_not_paged',
      level,
    };
  }
  return { ...task, status: 'pending', reason: delivery.afterHours ? 'alert_queued' : 'alert_sending', level };
}

export function toViewItem(sessionId: string, task: CallTaskState, source: CallTaskSource = 'heather'): CallTaskViewItem {
  return {
    id: `${sessionId}:${task.taskKey}`,
    taskKey: task.taskKey,
    label: task.label,
    detail: task.detail,
    status: task.status,
    reason: task.reason,
    statusText: statusTextFor(task.reason, task.level),
    attempts: task.attempts,
    failures: task.failures,
    source,
    startedAt: task.startedAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
  };
}

export interface CallTaskCounts {
  done: number;
  pending: number;
  failed: number;
}

export function countTasks(items: ReadonlyArray<{ status: CallTaskStatus }>): CallTaskCounts {
  const counts: CallTaskCounts = { done: 0, pending: 0, failed: 0 };
  for (const item of items) counts[item.status] += 1;
  return counts;
}

/**
 * The checklist for one call: the tracked rows with alert delivery folded in,
 * plus a row for every escalation raised on the call that no tool row points
 * at (the escalation listener, the safety net and the wound check raise alerts
 * too, and the clinician should see those beside Heather's own). Oldest first.
 */
export function buildCallTaskView(input: {
  sessionId: string;
  tasks: CallTaskState[];
  escalations: EscalationDelivery[];
  options?: DetailOptions;
}): { tasks: CallTaskViewItem[]; counts: CallTaskCounts } {
  const byId = new Map(input.escalations.map((e) => [e.id, e]));
  const referenced = new Set(input.tasks.filter((t) => t.refType === 'escalation' && t.refId).map((t) => t.refId as string));

  const rows: Array<{ state: CallTaskState; source: CallTaskSource }> = input.tasks.map((task) => ({
    state: task.refType === 'escalation' && task.refId ? applyEscalationDelivery(task, byId.get(task.refId)) : task,
    source: 'heather',
  }));

  for (const escalation of input.escalations) {
    if (referenced.has(escalation.id)) continue;
    const name = input.options?.promptName?.(escalation.promptType) ?? humanizeKey(escalation.promptType);
    const detail = [levelLabel(escalation.level), cleanItemText(name), 'raised automatically']
      .filter(Boolean)
      .join(' · ');
    const synthetic: CallTaskState = {
      taskKey: `automatic_alert:${escalation.id}`,
      toolName: 'automatic_alert',
      label: 'Alert the care team',
      detail,
      status: 'pending',
      reason: 'alert_sending',
      attempts: 1,
      failures: 0,
      refType: 'escalation',
      refId: escalation.id,
      level: escalation.level,
      startedAt: escalation.createdAt,
      finishedAt: null,
      updatedAt: escalation.createdAt,
      version: 1,
    };
    rows.push({ state: applyEscalationDelivery(synthetic, escalation), source: 'automatic' });
  }

  rows.sort((a, b) => a.state.startedAt.getTime() - b.state.startedAt.getTime());
  const tasks = rows.map((row) => toViewItem(input.sessionId, row.state, row.source));
  return { tasks, counts: countTasks(tasks) };
}
