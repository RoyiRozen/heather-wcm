/**
 * Weekly investigator report: pure assembly (FEATURE_WEEKLY_INVESTIGATOR_REPORT).
 *
 * No database, no model, no clock: `now` is injected and every row arrives
 * through the input, so the week math, the tags, the result rules and the
 * glance numbers are unit-tested on plain objects (and the sim runs them
 * byte-identically). The loader (investigator-report-loader.ts) fetches the
 * rows; the summarizer (investigator-summary.ts) fills `summary`; the renderer
 * (investigator-report-render.ts) turns the result into the e-mail.
 *
 * Rules that matter clinically and are decided here, never by a model:
 *   - Tag: any emergency escalation that week = Emergency; any urgent or
 *     moderate (the yellow zone, `zoneForLevel`) = Urgent; none = Stable.
 *   - Who is listed: at least one reached call or one patient text/web
 *     message that week, or any escalation that week. "Not reached" = at
 *     least one outbound attempt and no conversation.
 *   - Result per conversation, first match wins: Escalated, Not reached,
 *     Transferred, Ended early, Completed. Texts: Escalated, Patient replied,
 *     No reply.
 *
 * The output is JSON-safe (ISO strings, no Dates) because it is stored as the
 * run snapshot. It holds patient ids and initials only, never a name.
 */

import {
  DEFAULT_PATIENT_TIMEZONE,
  localDateTimeToDate,
  localDayKey,
  localParts,
} from '../../../../packages/storage/src/lib/local-time';
import { zoneForLevel } from '../../../../packages/triage/src/escalation-zones';
import { NOT_REACHED } from './heather-activity';

/* --------------------------------------------------------------------------
 * Week math (local calendar, never fixed 7 x 24h)
 * ----------------------------------------------------------------------- */

export const DEFAULT_INVESTIGATOR_REPORT_TIMEZONE = DEFAULT_PATIENT_TIMEZONE;
export const DEFAULT_INVESTIGATOR_REPORT_SEND_HOUR = 7;

export interface ReportWeek {
  /** Monday 00:00 local, as an instant. */
  start: Date;
  /** The next Monday 00:00 local (exclusive). 167 or 169 hours after start in a clock-change week. */
  end: Date;
  /** YYYY-MM-DD of the Monday, in the report timezone. */
  weekKey: string;
}

function mondayCalendar(now: Date, tz: string): { y: number; m: number; d: number } {
  const local = localParts(now, tz);
  const cal = new Date(Date.UTC(local.year, local.month - 1, local.day));
  const daysSinceMonday = (cal.getUTCDay() + 6) % 7;
  cal.setUTCDate(cal.getUTCDate() - daysSinceMonday);
  return { y: cal.getUTCFullYear(), m: cal.getUTCMonth() + 1, d: cal.getUTCDate() };
}

function localMidnight(cal: { y: number; m: number; d: number }, dayOffset: number, hour: number, tz: string): Date {
  const c = new Date(Date.UTC(cal.y, cal.m - 1, cal.d + dayOffset));
  return localDateTimeToDate(
    { year: c.getUTCFullYear(), month: c.getUTCMonth() + 1, day: c.getUTCDate(), hour, minute: 0, second: 0 },
    tz
  );
}

/** Monday 00:00 (local) of the week containing `now`. */
export function startOfLocalWeek(now: Date, tz: string): Date {
  return localMidnight(mondayCalendar(now, tz), 0, 0, tz);
}

/** The most recent COMPLETE week (Monday 00:00 to the next Monday 00:00, local) as of `now`. */
export function reportWeekFor(now: Date, tz: string): ReportWeek {
  const monday = mondayCalendar(now, tz);
  const start = localMidnight(monday, -7, 0, tz);
  const end = localMidnight(monday, 0, 0, tz);
  return { start, end, weekKey: localDayKey(start, tz) };
}

/** The week that starts at `weekStart` (used to rebuild a stored run). */
export function reportWeekStartingAt(weekStart: Date, tz: string): ReportWeek {
  const monday = mondayCalendar(weekStart, tz);
  const start = localMidnight(monday, 0, 0, tz);
  const end = localMidnight(monday, 7, 0, tz);
  return { start, end, weekKey: localDayKey(start, tz) };
}

/** This week's send moment: Monday at `hour` local. */
export function sendMomentForWeekOf(now: Date, tz: string, hour: number): Date {
  return localMidnight(mondayCalendar(now, tz), 0, hour, tz);
}

/** Is it at or after this week's Monday send hour? (Tuesday through Sunday always are.) */
export function isSendTime(now: Date, tz: string, hour: number): boolean {
  return now.getTime() >= sendMomentForWeekOf(now, tz, hour).getTime();
}

/** The next automatic send and the week it will cover. */
export function nextSendFor(now: Date, tz: string, hour: number): { sendAt: Date; week: ReportWeek } {
  const thisWeek = sendMomentForWeekOf(now, tz, hour);
  const sendAt = now.getTime() < thisWeek.getTime() ? thisWeek : localMidnight(mondayCalendar(now, tz), 7, hour, tz);
  return { sendAt, week: reportWeekFor(sendAt, tz) };
}

const MONTH_DAY = (tz: string) => new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'short', day: 'numeric' });
const YEAR = (tz: string) => new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric' });

/** "Oct 5 to Oct 11" (subject) or "Oct 5 to Oct 11, 2026" (header). Crosses a year: "Dec 28, 2026 to Jan 3, 2027". */
export function weekRangeLabel(week: { start: Date | string; end: Date | string }, tz: string, withYear = false): string {
  const start = new Date(week.start);
  const last = new Date(new Date(week.end).getTime() - 1);
  const ys = YEAR(tz).format(start);
  const ye = YEAR(tz).format(last);
  const md = MONTH_DAY(tz);
  if (ys !== ye) return `${md.format(start)}, ${ys} to ${md.format(last)}, ${ye}`;
  return withYear ? `${md.format(start)} to ${md.format(last)}, ${ys}` : `${md.format(start)} to ${md.format(last)}`;
}

/* --------------------------------------------------------------------------
 * Inputs
 * ----------------------------------------------------------------------- */

export type ReportGroup = 'all' | 'ed' | 'ctp';
export type PatientGroupKey = 'ed' | 'ctp';
export type ReportTag = 'emergency' | 'urgent' | 'stable';
export type CallResult = 'escalated' | 'not_reached' | 'transferred' | 'ended_early' | 'completed';
export type TextResult = 'escalated' | 'patient_replied' | 'no_reply';
export type ConversationResult = CallResult | TextResult;
/** `not_paged`: nobody was paged on purpose for an ED patient (ED pilot program, notificationStatus 'skipped'). */
export type PageLanding = 'landed' | 'not_landed' | 'pending' | 'not_paged';

export interface ReportPatientInput {
  patientId: string;
  /** "J.R." (initialsOf); never the name. */
  initials: string;
  /** isEdPatientRecord(...) ? 'ed' : 'ctp', decided by the loader. */
  group: PatientGroupKey;
  optOutAt: Date | string | null;
}

export interface ReportCallInput {
  patientId: string;
  startedAt: Date | string;
  direction: 'inbound' | 'outbound';
  /** Provider / merged status (buildPatientCallHistory). */
  status: string;
  /** call_records.duration in seconds, when the provider reported one. */
  durationSeconds: number | null;
  /** The streaming session's endedAt - startedAt, used when duration is missing. */
  sessionSeconds: number | null;
  endReason: string | null;
  transcriptId: string | null;
  escalationsTriggered: number | null;
}

export interface ReportTextInput {
  patientId: string;
  transcriptId: string;
  channel: 'sms' | 'web';
  startedAt: Date | string;
  /** Set on staff test sessions; such rows are dropped. */
  createdByUserId: string | null;
  patientMessages: number;
  heatherMessages: number;
  /** The patient wrote first (the conversation was patient-initiated). */
  firstFromPatient: boolean;
}

export interface ReportEscalationInput {
  id: string;
  patientId: string;
  transcriptId: string | null;
  level: 'moderate' | 'urgent' | 'emergency';
  promptType: string;
  reason: string;
  createdAt: Date | string;
  notificationStatus: 'pending' | 'sent' | 'failed' | 'skipped';
  status: 'unreviewed' | 'reviewed' | 'resolved';
  dispositionOutcome: string | null;
}

/** Same rows as laura-units diagnostics.touchpointsScheduled / touchpointsCompleted. */
export interface ReportTouchpointInput {
  patientId: string;
  status: string;
}

/**
 * What the two-sentence summarizer reads for one patient. Carries PHI (care
 * notes, texts, name tokens for the PHI check, phone for the request lint):
 * in memory for one pass only, never stored in the snapshot, never logged.
 */
export interface SummaryInput {
  patientId: string;
  /** ai_interactions care_mgmt_followup summaries for the week, oldest first. */
  careNotes: string[];
  /** patient_call_summaries for the week, oldest first. */
  callSummaries: string[];
  escalations: Array<{ level: 'moderate' | 'urgent' | 'emergency'; promptType: string; reason: string; page: PageLanding }>;
  /** The patient's own texts that week (only when there is no care note), newest kept, capped. */
  patientTexts: string[];
  /** Structured counts for the template fallback. */
  calls: number;
  texts: number;
  talkSeconds: number;
  /** For the PHI check only; never sent to the model. */
  nameTokens: string[];
  phone: string | null;
}

export interface WeekTotals {
  spokenWith: number;
  talkSeconds: number;
  escalations: number;
}

export interface BuildInvestigatorReportInput {
  org: { id: string; name: string };
  group: ReportGroup;
  week: ReportWeek;
  timezone: string;
  /** Every patient the rows refer to (org-scoped by the loader). Rows for unknown patients are dropped. */
  patients: ReportPatientInput[];
  /** Patients with an active enrollment (laura-units coverage.enrolled definition). */
  activePatientIds: string[];
  calls: ReportCallInput[];
  texts: ReportTextInput[];
  escalations: ReportEscalationInput[];
  touchpoints: ReportTouchpointInput[];
  previousWeek?: WeekTotals | null;
}

/* --------------------------------------------------------------------------
 * Output (JSON-safe; stored as the run snapshot)
 * ----------------------------------------------------------------------- */

export interface ReportConversation {
  startedAt: string;
  channel: 'voice' | 'sms' | 'web';
  direction: 'inbound' | 'outbound';
  /** Voice only. */
  seconds: number | null;
  /** Text / web only: patient + Heather messages. */
  messageCount: number | null;
  result: ConversationResult;
}

export interface ReportEscalationLine {
  id: string;
  level: 'moderate' | 'urgent' | 'emergency';
  promptType: string;
  reason: string;
  createdAt: string;
  page: PageLanding;
  reviewStatus: 'unreviewed' | 'reviewed' | 'resolved';
  dispositionOutcome: string | null;
}

export type SummarySource = 'ai' | 'template' | 'none';

export interface ReportPatientRow {
  patientId: string;
  initials: string;
  group: PatientGroupKey;
  tag: ReportTag;
  escalations: ReportEscalationLine[];
  conversations: ReportConversation[];
  totalTalkSeconds: number;
  lastContactAt: string | null;
  optedOutThisWeek: boolean;
  summary: string | null;
  summarySource: SummarySource;
}

export interface ReportNotReachedRow {
  patientId: string;
  initials: string;
  group: PatientGroupKey;
  tries: number;
  lastAttemptAt: string;
  optedOutThisWeek: boolean;
}

export interface ReportPageNotLanded {
  escalationId: string;
  patientId: string;
  initials: string;
  level: 'moderate' | 'urgent' | 'emergency';
  promptType: string;
  createdAt: string;
  /**
   * R2 P2-4: nobody was paged on purpose (ED alert after hours or with no ED
   * roster; notificationStatus 'skipped'). Absent for a page that failed.
   */
  notPaged?: true;
}

export interface ReportGlance {
  activePatients: number;
  spokenWith: number;
  notReached: number;
  callsPlaced: number;
  callsReached: number;
  reachPct: number | null;
  inboundCalls: number;
  textConversations: number;
  textConversationsWithReply: number;
  totalTalkSeconds: number;
  medianCallSeconds: number | null;
  checkInsDone: number;
  checkInsDue: number;
  results: Record<ConversationResult, number>;
  escalations: { emergency: number; urgent: number; moderate: number; pagesNotLanded: number; unreviewed: number };
  tags: Record<ReportTag, number>;
}

export interface ReportWeekChange {
  previous: WeekTotals;
  spokenWith: number;
  talkSeconds: number;
  escalations: number;
}

export interface InvestigatorReport {
  version: 1;
  org: { id: string; name: string };
  group: ReportGroup;
  week: { start: string; end: string; weekKey: string };
  timezone: string;
  glance: ReportGlance;
  patients: ReportPatientRow[];
  notReached: ReportNotReachedRow[];
  pagesNotLanded: ReportPageNotLanded[];
  previousWeek: ReportWeekChange | null;
}

/* --------------------------------------------------------------------------
 * Rules
 * ----------------------------------------------------------------------- */

/**
 * Statuses that mean no conversation happened. NOT_REACHED (heather-activity)
 * plus provider states a finished week should never still hold; a call left
 * queued/ringing/initiated never connected.
 */
const NEVER_CONNECTED = new Set(['queued', 'ringing', 'initiated']);
const NOT_REACHED_END_REASONS = new Set(['voicemail', 'no_contact']);
const ENDED_EARLY_REASONS = new Set([
  'patient_hangup',
  'transport_failure',
  'provider_failure',
  'agent_failure',
  'server_failure',
]);

function iso(d: Date | string): string {
  return new Date(d).toISOString();
}

function inWeek(d: Date | string | null | undefined, week: ReportWeek): boolean {
  if (!d) return false;
  const t = new Date(d).getTime();
  return t >= week.start.getTime() && t < week.end.getTime();
}

/** Tag from that week's escalation rows only. */
export function tagForEscalations(levels: ReadonlyArray<'moderate' | 'urgent' | 'emergency'>): ReportTag {
  let tag: ReportTag = 'stable';
  for (const level of levels) {
    const zone = zoneForLevel(level);
    if (zone === 'red') return 'emergency';
    if (zone === 'yellow') tag = 'urgent';
  }
  return tag;
}

function callIsNotReached(call: Pick<ReportCallInput, 'status' | 'endReason'>): boolean {
  const status = String(call.status ?? '').toLowerCase();
  if (NOT_REACHED.has(status) || NEVER_CONNECTED.has(status)) return true;
  return !!call.endReason && NOT_REACHED_END_REASONS.has(call.endReason);
}

/** Result for one call, first match wins (plan decision 4). */
export function callResult(call: ReportCallInput, escalatedTranscriptIds: ReadonlySet<string>): CallResult {
  if ((call.transcriptId && escalatedTranscriptIds.has(call.transcriptId)) || (call.escalationsTriggered ?? 0) > 0) {
    return 'escalated';
  }
  if (callIsNotReached(call)) return 'not_reached';
  if (call.endReason === 'transferred') return 'transferred';
  if (call.endReason && ENDED_EARLY_REASONS.has(call.endReason)) return 'ended_early';
  return 'completed';
}

export function textResult(text: ReportTextInput, escalatedTranscriptIds: ReadonlySet<string>): TextResult {
  if (escalatedTranscriptIds.has(text.transcriptId)) return 'escalated';
  return text.patientMessages > 0 ? 'patient_replied' : 'no_reply';
}

/** Call length: provider duration, else the session's endedAt - startedAt (plan decision 5). */
export function callSeconds(call: Pick<ReportCallInput, 'durationSeconds' | 'sessionSeconds'>): number | null {
  if (typeof call.durationSeconds === 'number' && Number.isFinite(call.durationSeconds)) {
    return Math.max(0, Math.round(call.durationSeconds));
  }
  if (typeof call.sessionSeconds === 'number' && Number.isFinite(call.sessionSeconds)) {
    return Math.max(0, Math.round(call.sessionSeconds));
  }
  return null;
}

function pageLanding(status: ReportEscalationInput['notificationStatus']): PageLanding {
  if (status === 'sent') return 'landed';
  if (status === 'failed') return 'not_landed';
  if (status === 'skipped') return 'not_paged';
  return 'pending';
}

export function medianOf(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function pct(n: number, d: number): number | null {
  return d === 0 ? null : Math.round((n / d) * 100);
}

const TAG_RANK: Record<ReportTag, number> = { emergency: 0, urgent: 1, stable: 2 };

function emptyResults(): Record<ConversationResult, number> {
  return {
    escalated: 0,
    not_reached: 0,
    transferred: 0,
    ended_early: 0,
    completed: 0,
    patient_replied: 0,
    no_reply: 0,
  };
}

/* --------------------------------------------------------------------------
 * Assembly
 * ----------------------------------------------------------------------- */

interface Scoped {
  patientById: Map<string, ReportPatientInput>;
  calls: ReportCallInput[];
  texts: ReportTextInput[];
  escalations: ReportEscalationInput[];
}

/** Drop rows outside the week, outside the group, for unknown patients, and staff tests. */
function scopeInput(input: BuildInvestigatorReportInput): Scoped {
  const patientById = new Map<string, ReportPatientInput>();
  for (const p of input.patients) {
    if (input.group === 'all' || p.group === input.group) patientById.set(p.patientId, p);
  }
  const known = (id: string) => patientById.has(id);
  return {
    patientById,
    calls: input.calls.filter((c) => known(c.patientId) && inWeek(c.startedAt, input.week)),
    texts: input.texts.filter((t) => known(t.patientId) && !t.createdByUserId && inWeek(t.startedAt, input.week)),
    escalations: input.escalations.filter((e) => known(e.patientId) && inWeek(e.createdAt, input.week)),
  };
}

/** Patients spoken with / talk time / escalations for a week: the "change vs last week" numbers. */
export function weekTotals(input: BuildInvestigatorReportInput): WeekTotals {
  const report = buildInvestigatorReport({ ...input, previousWeek: null });
  return {
    spokenWith: report.glance.spokenWith,
    talkSeconds: report.glance.totalTalkSeconds,
    escalations: report.glance.escalations.emergency + report.glance.escalations.urgent + report.glance.escalations.moderate,
  };
}

export function buildInvestigatorReport(input: BuildInvestigatorReportInput): InvestigatorReport {
  const scoped = scopeInput(input);
  const escalatedTranscriptIds = new Set(
    scoped.escalations.map((e) => e.transcriptId).filter((id): id is string => !!id)
  );

  interface Acc {
    conversations: Array<ReportConversation & { at: number }>;
    spoken: boolean;
    talkSeconds: number;
    outboundTries: number;
    lastAttemptAt: number;
    escalations: ReportEscalationInput[];
  }
  const acc = new Map<string, Acc>();
  const get = (id: string): Acc => {
    let a = acc.get(id);
    if (!a) {
      a = { conversations: [], spoken: false, talkSeconds: 0, outboundTries: 0, lastAttemptAt: 0, escalations: [] };
      acc.set(id, a);
    }
    return a;
  };

  const results = emptyResults();
  let callsPlaced = 0;
  let callsReached = 0;
  let inboundCalls = 0;
  const reachedSeconds: number[] = [];

  for (const call of scoped.calls) {
    const a = get(call.patientId);
    const result = callResult(call, escalatedTranscriptIds);
    const reached = result !== 'not_reached';
    const seconds = callSeconds(call);
    const at = new Date(call.startedAt).getTime();
    results[result] += 1;
    if (call.direction === 'outbound') {
      callsPlaced += 1;
      if (reached) callsReached += 1;
      a.outboundTries += 1;
      a.lastAttemptAt = Math.max(a.lastAttemptAt, at);
    } else {
      inboundCalls += 1;
    }
    if (reached) {
      a.spoken = true;
      if (seconds !== null) {
        a.talkSeconds += seconds;
        reachedSeconds.push(seconds);
      }
    }
    a.conversations.push({
      at,
      startedAt: iso(call.startedAt),
      channel: 'voice',
      direction: call.direction,
      seconds,
      messageCount: null,
      result,
    });
  }

  let textConversations = 0;
  let textConversationsWithReply = 0;
  for (const text of scoped.texts) {
    const a = get(text.patientId);
    const result = textResult(text, escalatedTranscriptIds);
    const at = new Date(text.startedAt).getTime();
    results[result] += 1;
    textConversations += 1;
    if (text.patientMessages > 0) {
      textConversationsWithReply += 1;
      a.spoken = true;
    } else {
      // Heather texted and the patient never answered: an outbound attempt.
      a.outboundTries += 1;
      a.lastAttemptAt = Math.max(a.lastAttemptAt, at);
    }
    a.conversations.push({
      at,
      startedAt: iso(text.startedAt),
      channel: text.channel,
      direction: text.firstFromPatient ? 'inbound' : 'outbound',
      seconds: null,
      messageCount: text.patientMessages + text.heatherMessages,
      result,
    });
  }

  for (const e of scoped.escalations) get(e.patientId).escalations.push(e);

  const patients: ReportPatientRow[] = [];
  const notReached: ReportNotReachedRow[] = [];
  for (const [patientId, a] of acc) {
    const p = scoped.patientById.get(patientId)!;
    const optedOutThisWeek = inWeek(p.optOutAt, input.week);
    if (a.spoken || a.escalations.length > 0) {
      const conversations = [...a.conversations].sort((x, y) => x.at - y.at);
      const escalations = [...a.escalations].sort(
        (x, y) => new Date(x.createdAt).getTime() - new Date(y.createdAt).getTime()
      );
      const latestConversation = conversations.length ? conversations[conversations.length - 1].at : 0;
      const latestEscalation = escalations.length ? new Date(escalations[escalations.length - 1].createdAt).getTime() : 0;
      const last = latestConversation || latestEscalation;
      patients.push({
        patientId,
        initials: p.initials,
        group: p.group,
        tag: tagForEscalations(escalations.map((e) => e.level)),
        escalations: escalations.map((e) => ({
          id: e.id,
          level: e.level,
          promptType: e.promptType,
          reason: e.reason,
          createdAt: iso(e.createdAt),
          page: pageLanding(e.notificationStatus),
          reviewStatus: e.status,
          dispositionOutcome: e.dispositionOutcome && e.dispositionOutcome !== 'pending' ? e.dispositionOutcome : null,
        })),
        conversations: conversations.map(({ at: _at, ...c }) => c),
        totalTalkSeconds: a.talkSeconds,
        lastContactAt: last ? new Date(last).toISOString() : null,
        optedOutThisWeek,
        summary: null,
        summarySource: 'none',
      });
    } else if (a.outboundTries > 0) {
      notReached.push({
        patientId,
        initials: p.initials,
        group: p.group,
        tries: a.outboundTries,
        lastAttemptAt: new Date(a.lastAttemptAt).toISOString(),
        optedOutThisWeek,
      });
    }
  }

  patients.sort((x, y) => {
    const rank = TAG_RANK[x.tag] - TAG_RANK[y.tag];
    if (rank !== 0) return rank;
    const lx = x.lastContactAt ? Date.parse(x.lastContactAt) : 0;
    const ly = y.lastContactAt ? Date.parse(y.lastContactAt) : 0;
    if (ly !== lx) return ly - lx;
    return x.patientId.localeCompare(y.patientId);
  });
  notReached.sort((x, y) => y.tries - x.tries || x.patientId.localeCompare(y.patientId));

  // R2 P2-4: a skipped page (nobody paged on purpose) did not land either.
  // Only ED alerts are ever skipped, so a heart failure report is unchanged.
  const pagesNotLanded: ReportPageNotLanded[] = scoped.escalations
    .filter((e) => e.notificationStatus === 'failed' || e.notificationStatus === 'skipped')
    .sort((x, y) => new Date(x.createdAt).getTime() - new Date(y.createdAt).getTime())
    .map((e) => ({
      escalationId: e.id,
      patientId: e.patientId,
      initials: scoped.patientById.get(e.patientId)!.initials,
      level: e.level,
      promptType: e.promptType,
      createdAt: iso(e.createdAt),
      ...(e.notificationStatus === 'skipped' ? { notPaged: true as const } : {}),
    }));

  const groupPatientIds = new Set(scoped.patientById.keys());
  const activePatients = new Set(input.activePatientIds.filter((id) => groupPatientIds.has(id))).size;
  const groupTouchpoints = input.touchpoints.filter((tp) => groupPatientIds.has(tp.patientId));

  const tags: Record<ReportTag, number> = { emergency: 0, urgent: 0, stable: 0 };
  for (const row of patients) tags[row.tag] += 1;

  const levelCount = (level: ReportEscalationInput['level']) => scoped.escalations.filter((e) => e.level === level).length;
  const glance: ReportGlance = {
    activePatients,
    spokenWith: patients.filter((r) => acc.get(r.patientId)?.spoken).length,
    notReached: notReached.length,
    callsPlaced,
    callsReached,
    reachPct: pct(callsReached, callsPlaced),
    inboundCalls,
    textConversations,
    textConversationsWithReply,
    totalTalkSeconds: patients.reduce((sum, r) => sum + r.totalTalkSeconds, 0),
    medianCallSeconds: medianOf(reachedSeconds),
    checkInsDone: groupTouchpoints.filter((tp) => tp.status === 'completed').length,
    checkInsDue: groupTouchpoints.length,
    results,
    escalations: {
      emergency: levelCount('emergency'),
      urgent: levelCount('urgent'),
      moderate: levelCount('moderate'),
      pagesNotLanded: pagesNotLanded.length,
      unreviewed: scoped.escalations.filter((e) => e.status === 'unreviewed').length,
    },
    tags,
  };

  const totalEscalations = glance.escalations.emergency + glance.escalations.urgent + glance.escalations.moderate;
  const previousWeek: ReportWeekChange | null = input.previousWeek
    ? {
        previous: input.previousWeek,
        spokenWith: glance.spokenWith - input.previousWeek.spokenWith,
        talkSeconds: glance.totalTalkSeconds - input.previousWeek.talkSeconds,
        escalations: totalEscalations - input.previousWeek.escalations,
      }
    : null;

  return {
    version: 1,
    org: { id: input.org.id, name: input.org.name },
    group: input.group,
    week: { start: input.week.start.toISOString(), end: input.week.end.toISOString(), weekKey: input.week.weekKey },
    timezone: input.timezone,
    glance,
    patients,
    notReached,
    pagesNotLanded,
    previousWeek,
  };
}
