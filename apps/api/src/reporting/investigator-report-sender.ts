/**
 * Weekly investigator report: runs, sending, schedule
 * (FEATURE_WEEKLY_INVESTIGATOR_REPORT, Wave 5).
 *
 * ONE WRITER: this file is the only place that changes run or delivery status
 * (grep-enforced in scripts/__tests__/demo-dial-guard-coverage.test.ts).
 *
 * `runInvestigatorReportPass` rides the every-minute pass (in-process
 * scheduler in server.ts + /api/cron/protocol-executor), never throws, and:
 *   1. returns at once when the flag is off, before Monday's send hour, or
 *      when this week is already done (in-memory marker);
 *   2. for each org + patient group with an active recipient: claims the run,
 *      builds it (loader, then summaries), saves the snapshot, status ready;
 *   3. holds it (status held + reason) unless the BAA gate is open:
 *      INVESTIGATOR_REPORT_EMAIL_BAA_CONFIRMED=true AND
 *      INVESTIGATOR_EMAIL_ALLOWED_DOMAINS set;
 *   4. otherwise creates one delivery per recipient, claims each, re-checks
 *      the person at claim time (still active, report on, same group,
 *      allowed domain, INVESTIGATOR_REPORT_SEND_ONLY_TO) and sends ONE e-mail
 *      per recipient. Failed deliveries retry on later passes, 3 tries max.
 *
 * Never logs e-mail bodies, summaries or patient names.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import type {
  InvestigatorPatientGroup,
  InvestigatorReportDelivery,
  InvestigatorReportHeldReason,
  InvestigatorReportRun,
  InvestigatorReportRunStatus,
  StudyInvestigator,
} from '../../../../packages/storage/src/schema';
import {
  investigatorReportRepository,
  type InvestigatorReportRepository,
} from '../../../../packages/storage/src/repositories/investigator-report-repository';
import {
  studyInvestigatorRepository,
  type StudyInvestigatorRepository,
} from '../../../../packages/storage/src/repositories/study-investigator-repository';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { systemSettingsRepository } from '../../../../packages/storage/src/repositories/system-settings-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { createEmailClient } from '../../../../packages/transport/src/email-client';
import {
  DEFAULT_INVESTIGATOR_REPORT_SEND_HOUR,
  DEFAULT_INVESTIGATOR_REPORT_TIMEZONE,
  isSendTime,
  nextSendFor,
  reportWeekFor,
  reportWeekStartingAt,
  type InvestigatorReport,
  type ReportGroup,
  type ReportWeek,
} from './investigator-report';
import {
  GROUP_LABELS,
  investigatorReportSubject,
  renderInvestigatorReportHtml,
  renderInvestigatorReportText,
  type PatientLabelMode,
  type RenderOptions,
} from './investigator-report-render';
import { createSummaryChat, type SummaryChat, type SummaryResult } from './investigator-summary';

const logger = createLogger('investigator-report-sender');

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
/** A failed delivery is retried on a later pass, no sooner than this after its last try. */
export const DELIVERY_RETRY_BACKOFF_MS = 15 * 60 * 1000;
/** A delivery still `sending` this long after its claim was interrupted (manual send re-queues it). */
export const STALE_SENDING_MS = 30 * 60 * 1000;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const TEST_EMAIL_SUBJECT = 'MedComm weekly report: test e-mail';
export const TEST_EMAIL_TEXT = 'This is a test from MedComm. Weekly reports arrive Mondays at 7:00 AM Eastern.';

/* --------------------------------------------------------------------------
 * Configuration + gates
 * ----------------------------------------------------------------------- */

export interface InvestigatorReportConfig {
  enabled: boolean;
  timezone: string;
  sendHour: number;
  baaConfirmed: boolean;
  allowedDomains: string[];
  sendOnlyTo: string[] | null;
  replyTo: string | null;
  dashboardBaseUrl: string | null;
}

function isTrue(value: string | undefined): boolean {
  return !!value && TRUE_VALUES.has(value.trim().toLowerCase());
}

function csv(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
}

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function readInvestigatorReportConfig(env: NodeJS.ProcessEnv = process.env): InvestigatorReportConfig {
  const tzRaw = env.INVESTIGATOR_REPORT_TIMEZONE?.trim();
  const hourRaw = Number(env.INVESTIGATOR_REPORT_SEND_HOUR_LOCAL);
  const sendOnlyTo = csv(env.INVESTIGATOR_REPORT_SEND_ONLY_TO);
  const replyTo = env.INVESTIGATOR_REPORT_REPLY_TO?.trim();
  const base = (env.DASHBOARD_URL || env.BASE_URL || '').trim();
  return {
    enabled: isTrue(env.FEATURE_WEEKLY_INVESTIGATOR_REPORT),
    timezone: tzRaw && validTimezone(tzRaw) ? tzRaw : DEFAULT_INVESTIGATOR_REPORT_TIMEZONE,
    sendHour:
      env.INVESTIGATOR_REPORT_SEND_HOUR_LOCAL?.trim() && Number.isInteger(hourRaw) && hourRaw >= 0 && hourRaw <= 23
        ? hourRaw
        : DEFAULT_INVESTIGATOR_REPORT_SEND_HOUR,
    baaConfirmed: isTrue(env.INVESTIGATOR_REPORT_EMAIL_BAA_CONFIRMED),
    allowedDomains: csv(env.INVESTIGATOR_EMAIL_ALLOWED_DOMAINS).map((d) => d.replace(/^@/, '')),
    sendOnlyTo: sendOnlyTo.length ? sendOnlyTo : null,
    replyTo: replyTo && EMAIL_RE.test(replyTo) ? replyTo : null,
    dashboardBaseUrl: base || null,
  };
}

/** The BAA gate. Held reports are still built and previewable. */
export function sendingGate(config: InvestigatorReportConfig): {
  allowed: boolean;
  heldReason: Extract<InvestigatorReportHeldReason, 'baa_not_confirmed' | 'no_domain_allowlist'> | null;
} {
  if (!config.baaConfirmed) return { allowed: false, heldReason: 'baa_not_confirmed' };
  if (config.allowedDomains.length === 0) return { allowed: false, heldReason: 'no_domain_allowlist' };
  return { allowed: true, heldReason: null };
}

/** Exact domain or a subdomain of an allowed one ("med.example.org" under "example.org"). */
export function emailDomainAllowed(email: string, allowedDomains: readonly string[]): boolean {
  const domain = email.trim().toLowerCase().split('@')[1] ?? '';
  if (!domain) return false;
  return allowedDomains.some((d) => domain === d || domain.endsWith(`.${d}`));
}

export function patientLabelSettingKey(organizationId: string): string {
  return `investigator_report_patient_label:${organizationId}`;
}

/** full_name only takes effect while the BAA gate is open; otherwise initials + id. */
export function effectivePatientLabel(stored: string | null | undefined, config: InvestigatorReportConfig): PatientLabelMode {
  return stored === 'full_name' && sendingGate(config).allowed ? 'full_name' : 'initials_id';
}

export function investigatorReportStatus(now: Date, env: NodeJS.ProcessEnv = process.env) {
  const config = readInvestigatorReportConfig(env);
  const gate = sendingGate(config);
  const next = nextSendFor(now, config.timezone, config.sendHour);
  const last = reportWeekFor(now, config.timezone);
  return {
    enabled: config.enabled,
    sendingAllowed: gate.allowed,
    heldReason: gate.heldReason,
    sendOnlyToActive: !!config.sendOnlyTo,
    allowedDomains: config.allowedDomains,
    timezone: config.timezone,
    sendHourLocal: config.sendHour,
    nextSendAt: next.sendAt.toISOString(),
    nextWeekCovered: { start: next.week.start.toISOString(), end: next.week.end.toISOString(), weekKey: next.week.weekKey },
    /** The most recent complete week (what "last week" means in Admin). */
    lastWeek: { start: last.start.toISOString(), end: last.end.toISOString(), weekKey: last.weekKey },
  };
}

/* --------------------------------------------------------------------------
 * Dependencies (injected in tests and the sim)
 * ----------------------------------------------------------------------- */

export type SendEmailFn = (message: {
  to: string;
  subject: string;
  text: string;
  html: string;
  replyTo?: string;
}) => Promise<{ id?: string | null } | unknown>;

export type InvestigatorReportStore = Pick<
  InvestigatorReportRepository,
  | 'claimRunForBuild'
  | 'reclaimRunForRebuild'
  | 'findRun'
  | 'getRun'
  | 'saveSnapshot'
  | 'setRunStatus'
  | 'ensureDeliveries'
  | 'listDeliveries'
  | 'claimDelivery'
  | 'markDelivery'
  | 'requeueSkippedDeliveries'
  | 'requeueStaleSendingDeliveries'
>;

export type InvestigatorDirectory = Pick<
  StudyInvestigatorRepository,
  'listOrganizationIdsWithRecipients' | 'listActiveRecipientsForOrg' | 'listActiveRecipients' | 'findActiveByEmail'
>;

export interface BuildReportParams {
  organizationId: string;
  organizationName: string;
  group: ReportGroup;
  week: ReportWeek;
  timezone: string;
  summaryChat: SummaryChat | null;
  summaryCache: Map<string, Promise<SummaryResult>>;
}

export interface SenderDeps {
  env?: NodeJS.ProcessEnv;
  /** Default: Resend (createEmailClient), created lazily on the first send. */
  sendEmail?: SendEmailFn;
  store?: InvestigatorReportStore;
  directory?: InvestigatorDirectory;
  getOrganization?: (id: string) => Promise<{ id: string; name: string; isActive: boolean } | null>;
  getSetting?: (key: string) => Promise<string | null>;
  lookupPatientNames?: (patientIds: string[]) => Promise<Map<string, string>>;
  /**
   * Builds the finished (summarized) report. Production passes
   * `buildReportFromDatabase` (investigator-report-runtime.ts: loader +
   * summaries); kept out of this module so the sender never imports the
   * loader's repository graph. Missing = the build fails loudly and the run
   * stays `building` (retried), never a silent empty report.
   */
  buildReport?: (params: BuildReportParams) => Promise<InvestigatorReport>;
  /** Default: the back-office OpenAI client, or null without OPENAI_API_KEY (template summaries). */
  summaryChat?: SummaryChat | null;
}

interface Resolved {
  env: NodeJS.ProcessEnv;
  config: InvestigatorReportConfig;
  store: InvestigatorReportStore;
  directory: InvestigatorDirectory;
  getOrganization: NonNullable<SenderDeps['getOrganization']>;
  getSetting: NonNullable<SenderDeps['getSetting']>;
  lookupPatientNames: NonNullable<SenderDeps['lookupPatientNames']>;
  buildReport: NonNullable<SenderDeps['buildReport']>;
  summaryChat: () => SummaryChat | null;
  sendEmail: () => SendEmailFn;
}

async function missingBuildReport(): Promise<InvestigatorReport> {
  throw new Error('no report builder configured (pass buildReport, see investigator-report-runtime.ts)');
}

function resolve(deps: SenderDeps): Resolved {
  const env = deps.env ?? process.env;
  let email: SendEmailFn | undefined = deps.sendEmail;
  let chat: SummaryChat | null | undefined = deps.summaryChat;
  return {
    env,
    config: readInvestigatorReportConfig(env),
    store: deps.store ?? investigatorReportRepository,
    directory: deps.directory ?? studyInvestigatorRepository,
    getOrganization:
      deps.getOrganization ??
      (async (id) => {
        const org = await organizationRepository.getById(id);
        return org ? { id: org.id, name: org.name, isActive: org.isActive } : null;
      }),
    getSetting: deps.getSetting ?? ((key) => systemSettingsRepository.get(key)),
    lookupPatientNames:
      deps.lookupPatientNames ??
      (async (ids) => {
        const rows = await patientRepository.findByIds(ids);
        const out = new Map<string, string>();
        for (const [id, p] of rows) {
          const name = [p.firstName, p.lastName].filter(Boolean).join(' ').trim();
          if (name) out.set(id, name);
        }
        return out;
      }),
    buildReport: deps.buildReport ?? missingBuildReport,
    summaryChat: () => {
      if (chat === undefined) chat = createSummaryChat();
      return chat;
    },
    sendEmail: () => {
      if (!email) {
        // Created lazily so missing Resend settings can never break boot while the gate is off.
        const client = createEmailClient();
        email = (m) => client.sendEmail({ to: m.to, subject: m.subject, text: m.text, html: m.html, replyTo: m.replyTo });
      }
      return email;
    },
  };
}

function shortError(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.replace(/\s+/g, ' ').slice(0, 200);
}

/* --------------------------------------------------------------------------
 * Build
 * ----------------------------------------------------------------------- */

async function buildAndSave(
  r: Resolved,
  run: InvestigatorReportRun,
  org: { id: string; name: string },
  group: ReportGroup,
  now: Date,
  summaryCache: Map<string, Promise<SummaryResult>>
): Promise<boolean> {
  const week = reportWeekStartingAt(run.weekStart, run.timezone);
  try {
    const report = await r.buildReport({
      organizationId: org.id,
      organizationName: org.name,
      group,
      week,
      timezone: run.timezone,
      summaryChat: r.summaryChat(),
      summaryCache,
    });
    await r.store.saveSnapshot(run.id, {
      snapshot: report as unknown as Record<string, unknown>,
      patientCount: report.patients.length,
      builtAt: now,
    });
    await r.store.setRunStatus(run.id, { status: 'ready', now, error: null });
    logger.info('Investigator report built', { runId: run.id, organizationId: org.id, group, weekKey: week.weekKey, patients: report.patients.length });
    return true;
  } catch (error) {
    // Stays `building` (with a short error) so a later pass re-claims it after 30 minutes.
    await r.store.setRunStatus(run.id, { status: 'building', now, error: `build failed: ${shortError(error)}` }).catch(() => undefined);
    logger.error('Investigator report build failed', error, { runId: run.id, organizationId: org.id, group });
    return false;
  }
}

/* --------------------------------------------------------------------------
 * Deliveries
 * ----------------------------------------------------------------------- */

type SkipReason = 'removed' | 'report_off' | 'group_changed' | 'domain_not_allowed' | 'not_in_send_only_to';

function skipReasonFor(
  investigator: StudyInvestigator | undefined,
  email: string,
  group: InvestigatorPatientGroup,
  config: InvestigatorReportConfig
): SkipReason | null {
  if (!investigator) return 'removed';
  if (!investigator.receivesWeeklyReport) return 'report_off';
  if (investigator.patientGroup !== group) return 'group_changed';
  if (!emailDomainAllowed(email, config.allowedDomains)) return 'domain_not_allowed';
  if (config.sendOnlyTo && !config.sendOnlyTo.includes(email.trim().toLowerCase())) return 'not_in_send_only_to';
  return null;
}

async function renderOptionsFor(
  r: Resolved,
  run: InvestigatorReportRun,
  orgName: string,
  report: InvestigatorReport
): Promise<RenderOptions> {
  const stored = await r.getSetting(patientLabelSettingKey(run.organizationId)).catch(() => null);
  const mode = effectivePatientLabel(stored, r.config);
  const ids = [...report.patients.map((p) => p.patientId), ...report.notReached.map((p) => p.patientId)];
  return {
    orgName,
    groupLabel: GROUP_LABELS[run.patientGroup],
    patientLabel: mode,
    names: mode === 'full_name' ? await r.lookupPatientNames(ids) : undefined,
    dashboardBaseUrl: r.config.dashboardBaseUrl,
    replyTo: r.config.replyTo,
  };
}

/** HTML for the Admin preview, from the stored snapshot. */
export async function renderRunPreview(
  runId: string,
  deps: SenderDeps = {}
): Promise<{ html: string; subject: string } | null> {
  const r = resolve(deps);
  const run = await r.store.getRun(runId);
  if (!run?.snapshot) return null;
  const org = await r.getOrganization(run.organizationId);
  const report = run.snapshot as unknown as InvestigatorReport;
  const opts = await renderOptionsFor(r, run, org?.name ?? report.org.name, report);
  return { html: renderInvestigatorReportHtml(report, opts), subject: investigatorReportSubject(report, opts) };
}

function nextRunStatus(deliveries: InvestigatorReportDelivery[]): {
  status: InvestigatorReportRunStatus | null;
  heldReason: InvestigatorReportHeldReason | null;
  moreWork: boolean;
} {
  const count = (s: InvestigatorReportDelivery['status']) => deliveries.filter((d) => d.status === s).length;
  const sent = count('sent');
  const failed = count('failed');
  const skipped = count('skipped');
  const inFlight = count('queued') + count('sending');
  const retriable = deliveries.some((d) => d.status === 'failed' && d.attempts < 3);
  const moreWork = inFlight > 0 || retriable;
  if (deliveries.length > 0 && skipped === deliveries.length) {
    return { status: 'held', heldReason: 'all_recipients_skipped', moreWork: false };
  }
  if (sent > 0 && failed > 0) return { status: 'partly_sent', heldReason: null, moreWork };
  if (sent > 0) return { status: 'sent', heldReason: null, moreWork };
  if (failed > 0) return { status: 'failed', heldReason: null, moreWork };
  return { status: null, heldReason: null, moreWork };
}

export interface DeliverySummary {
  sent: number;
  failed: number;
  skipped: number;
  status: InvestigatorReportRunStatus;
  heldReason: InvestigatorReportHeldReason | null;
  moreWork: boolean;
}

/** Send a built run to its current recipients. The BAA gate is checked by the caller first. */
async function deliverRun(
  r: Resolved,
  run: InvestigatorReportRun,
  org: { id: string; name: string },
  now: Date,
  opts: { manual: boolean }
): Promise<DeliverySummary> {
  const recipients = await r.directory.listActiveRecipients(run.organizationId, run.patientGroup);
  if (opts.manual) {
    await r.store.requeueSkippedDeliveries(run.id);
    await r.store.requeueStaleSendingDeliveries(run.id, new Date(now.getTime() - STALE_SENDING_MS));
  }
  const deliveries = await r.store.ensureDeliveries(
    run.id,
    recipients.map((i) => ({ investigatorId: i.id, email: i.email }))
  );
  const report = run.snapshot as unknown as InvestigatorReport;
  let rendered: { subject: string; text: string; html: string } | null = null;
  const out = { sent: 0, failed: 0, skipped: 0 };

  for (const delivery of deliveries) {
    const due =
      delivery.status === 'queued' ||
      (delivery.status === 'failed' &&
        delivery.attempts < 3 &&
        (opts.manual || !delivery.claimedAt || now.getTime() - delivery.claimedAt.getTime() >= DELIVERY_RETRY_BACKOFF_MS));
    if (!due) continue;
    const claimed = await r.store.claimDelivery(delivery.id, now);
    if (!claimed) continue; // another pass has it

    const investigator = await r.directory.findActiveByEmail(run.organizationId, claimed.email);
    const skip = skipReasonFor(investigator, claimed.email, run.patientGroup, r.config);
    if (skip) {
      await r.store.markDelivery(claimed.id, { status: 'skipped', skipReason: skip });
      out.skipped += 1;
      continue;
    }

    try {
      if (!rendered) {
        const renderOpts = await renderOptionsFor(r, run, org.name, report);
        rendered = {
          subject: investigatorReportSubject(report, renderOpts),
          text: renderInvestigatorReportText(report, renderOpts),
          html: renderInvestigatorReportHtml(report, renderOpts),
        };
      }
      const result = (await r.sendEmail()({
        to: claimed.email,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
        ...(r.config.replyTo ? { replyTo: r.config.replyTo } : {}),
      })) as { id?: string | null } | undefined;
      await r.store.markDelivery(claimed.id, {
        status: 'sent',
        providerMessageId: result && typeof result === 'object' && typeof result.id === 'string' ? result.id : null,
        sentAt: now,
      });
      out.sent += 1;
    } catch (error) {
      await r.store.markDelivery(claimed.id, { status: 'failed', error: shortError(error) });
      out.failed += 1;
      logger.warn('Investigator report delivery failed', { runId: run.id, deliveryId: claimed.id, attempt: claimed.attempts });
    }
  }

  const after = await r.store.listDeliveries(run.id);
  const next = nextRunStatus(after);
  let status = run.status;
  let heldReason = run.heldReason ?? null;
  if (next.status) {
    status = next.status;
    heldReason = next.heldReason;
    const sentAt = next.status === 'sent' || next.status === 'partly_sent' ? run.sentAt ?? now : run.sentAt ?? null;
    await r.store.setRunStatus(run.id, { status, heldReason, sentAt, now });
  } else if (run.status === 'held') {
    // Gate opened, nothing resolved yet: back to ready until a delivery settles.
    status = 'ready';
    heldReason = null;
    await r.store.setRunStatus(run.id, { status, heldReason, now });
  }
  logger.info('Investigator report deliveries processed', { runId: run.id, ...out, status });
  return { ...out, status, heldReason, moreWork: next.moreWork };
}

async function holdRun(r: Resolved, run: InvestigatorReportRun, reason: InvestigatorReportHeldReason, now: Date): Promise<void> {
  if (run.status === 'held' && run.heldReason === reason) return;
  await r.store.setRunStatus(run.id, { status: 'held', heldReason: reason, now });
}

/* --------------------------------------------------------------------------
 * The weekly pass
 * ----------------------------------------------------------------------- */

export interface PassSummary {
  ranAt: string;
  weekKey: string | null;
  skipped?: 'disabled' | 'before_send_time' | 'week_done';
  organizations: number;
  runsBuilt: number;
  runsHeld: number;
  emailsSent: number;
  emailsFailed: number;
  emailsSkipped: number;
  errors: number;
}

const ALL_GROUPS: readonly InvestigatorPatientGroup[] = ['all', 'ctp', 'ed'];

/** weekKey -> gate fingerprint, for weeks with nothing left to do in this process. */
const weekDone = new Map<string, string>();

export function resetInvestigatorReportPassState(): void {
  weekDone.clear();
}

function gateFingerprint(config: InvestigatorReportConfig): string {
  return JSON.stringify([config.baaConfirmed, config.allowedDomains, config.sendOnlyTo, config.timezone, config.sendHour]);
}

export async function runInvestigatorReportPass(
  opts: { now?: Date; sendEmail?: SendEmailFn; force?: boolean } & SenderDeps = {}
): Promise<PassSummary> {
  const now = opts.now ?? new Date();
  const summary: PassSummary = {
    ranAt: now.toISOString(),
    weekKey: null,
    organizations: 0,
    runsBuilt: 0,
    runsHeld: 0,
    emailsSent: 0,
    emailsFailed: 0,
    emailsSkipped: 0,
    errors: 0,
  };
  try {
    const r = resolve(opts);
    if (!r.config.enabled) return { ...summary, skipped: 'disabled' };
    if (!opts.force && !isSendTime(now, r.config.timezone, r.config.sendHour)) {
      return { ...summary, skipped: 'before_send_time' };
    }
    const week = reportWeekFor(now, r.config.timezone);
    summary.weekKey = week.weekKey;
    const fingerprint = gateFingerprint(r.config);
    if (!opts.force && weekDone.get(week.weekKey) === fingerprint) return { ...summary, skipped: 'week_done' };

    const gate = sendingGate(r.config);
    const summaryCache = new Map<string, Promise<SummaryResult>>();
    let moreWork = false;
    const orgIds = await r.directory.listOrganizationIdsWithRecipients();
    for (const orgId of orgIds) {
      try {
        const org = await r.getOrganization(orgId);
        if (!org || org.isActive === false) continue;
        summary.organizations += 1;
        const recipients = await r.directory.listActiveRecipientsForOrg(orgId);
        const groupsWithRecipients = new Set(recipients.map((i) => i.patientGroup));
        for (const group of ALL_GROUPS) {
          try {
            if (!groupsWithRecipients.has(group)) {
              // Nobody left for this group (removed, switched off, moved group).
              // Settle an unfinished run so its pending deliveries are recorded
              // as skipped instead of retried; never build a new one.
              if (!gate.allowed) continue;
              const orphan = await r.store.findRun(orgId, group, week.start);
              if (orphan && orphan.snapshot && ['ready', 'held', 'partly_sent', 'failed'].includes(orphan.status)) {
                const settled = await deliverRun(r, orphan, org, now, { manual: false });
                summary.emailsSent += settled.sent;
                summary.emailsFailed += settled.failed;
                summary.emailsSkipped += settled.skipped;
                if (settled.moreWork) moreWork = true;
              }
              continue;
            }
            const claim = await r.store.claimRunForBuild({
              organizationId: orgId,
              patientGroup: group,
              weekStart: week.start,
              weekEnd: week.end,
              timezone: r.config.timezone,
              now,
            });
            let run = claim.run;
            if (!run) {
              moreWork = true;
              continue;
            }
            if (claim.claimed) {
              const built = await buildAndSave(r, run, org, group, now, summaryCache);
              if (!built) {
                summary.errors += 1;
                moreWork = true;
                continue;
              }
              summary.runsBuilt += 1;
              run = (await r.store.getRun(run.id)) ?? run;
            }
            if (run.status === 'building') {
              moreWork = true; // another pass is building it
              continue;
            }
            if (run.status === 'sent') continue;
            if (!gate.allowed) {
              await holdRun(r, run, gate.heldReason!, now);
              summary.runsHeld += 1;
              continue;
            }
            const delivered = await deliverRun(r, run, org, now, { manual: false });
            summary.emailsSent += delivered.sent;
            summary.emailsFailed += delivered.failed;
            summary.emailsSkipped += delivered.skipped;
            if (delivered.status === 'held') summary.runsHeld += 1;
            if (delivered.moreWork) moreWork = true;
          } catch (error) {
            summary.errors += 1;
            moreWork = true;
            logger.error('Investigator report run failed', error, { organizationId: orgId, group });
          }
        }
      } catch (error) {
        summary.errors += 1;
        moreWork = true;
        logger.error('Investigator report org pass failed', error, { organizationId: orgId });
      }
    }
    if (!moreWork && !opts.force) weekDone.set(week.weekKey, fingerprint);
  } catch (error) {
    summary.errors += 1;
    logger.error('Investigator report pass failed', error);
  }
  return summary;
}

/* --------------------------------------------------------------------------
 * Admin actions (routes/investigators.ts)
 * ----------------------------------------------------------------------- */

export type AdminActionResult<T> = { ok: true; value: T } | { ok: false; status: 404 | 409; error: string; heldReason?: string };

/** Build last week's run for an org + group if missing, without sending. Rebuild only before anything was sent. */
export async function buildRunNow(
  params: { organizationId: string; group: InvestigatorPatientGroup; now?: Date },
  deps: SenderDeps = {}
): Promise<AdminActionResult<InvestigatorReportRun>> {
  const r = resolve(deps);
  const now = params.now ?? new Date();
  const org = await r.getOrganization(params.organizationId);
  if (!org) return { ok: false, status: 404, error: 'Organization not found' };
  const week = reportWeekFor(now, r.config.timezone);
  const claim = await r.store.claimRunForBuild({
    organizationId: org.id,
    patientGroup: params.group,
    weekStart: week.start,
    weekEnd: week.end,
    timezone: r.config.timezone,
    now,
  });
  let run = claim.run;
  if (!run) return { ok: false, status: 409, error: 'Could not claim the report. Try again in a minute.' };
  if (!claim.claimed) {
    if (run.status === 'building') return { ok: false, status: 409, error: 'This report is being built right now.' };
    const reclaimed = await r.store.reclaimRunForRebuild(run.id, now);
    if (!reclaimed) return { ok: false, status: 409, error: 'This report was already sent, so it cannot be rebuilt.' };
    run = reclaimed;
  }
  const built = await buildAndSave(r, run, org, params.group, now, new Map());
  if (!built) return { ok: false, status: 409, error: 'The report could not be built. It will be retried automatically.' };
  const gate = sendingGate(r.config);
  const fresh = (await r.store.getRun(run.id)) ?? run;
  if (!gate.allowed) await holdRun(r, fresh, gate.heldReason!, now);
  return { ok: true, value: (await r.store.getRun(run.id)) ?? fresh };
}

/** "Send last week's report now": recipients without a successful delivery, same sender, same gates. */
export async function sendRunNow(
  params: { runId: string; organizationId?: string; now?: Date },
  deps: SenderDeps = {}
): Promise<AdminActionResult<DeliverySummary>> {
  const r = resolve(deps);
  const now = params.now ?? new Date();
  const run = await r.store.getRun(params.runId);
  if (!run || (params.organizationId && run.organizationId !== params.organizationId)) {
    return { ok: false, status: 404, error: 'Report not found' };
  }
  if (run.status === 'building' || !run.snapshot) return { ok: false, status: 409, error: 'This report is still being built.' };
  const gate = sendingGate(r.config);
  if (!gate.allowed) {
    await holdRun(r, run, gate.heldReason!, now);
    return { ok: false, status: 409, error: 'Sending is on hold.', heldReason: gate.heldReason! };
  }
  const org = await r.getOrganization(run.organizationId);
  const delivered = await deliverRun(r, run, { id: run.organizationId, name: org?.name ?? 'Organization' }, now, { manual: true });
  return { ok: true, value: delivered };
}

/** Fixed text, no patient information. Works while the gate is off; respects SEND_ONLY_TO. */
export async function sendInvestigatorTestEmail(
  params: { email: string },
  deps: SenderDeps = {}
): Promise<{ ok: true } | { ok: false; status: 409 | 502; error: string }> {
  const r = resolve(deps);
  const email = params.email.trim().toLowerCase();
  if (r.config.sendOnlyTo && !r.config.sendOnlyTo.includes(email)) {
    return { ok: false, status: 409, error: 'This address is not on INVESTIGATOR_REPORT_SEND_ONLY_TO, so no test was sent.' };
  }
  if (r.config.allowedDomains.length && !emailDomainAllowed(email, r.config.allowedDomains)) {
    return { ok: false, status: 409, error: 'This address is not on an allowed domain, so no test was sent.' };
  }
  try {
    await r.sendEmail()({
      to: email,
      subject: TEST_EMAIL_SUBJECT,
      text: TEST_EMAIL_TEXT,
      html: `<!doctype html><html><body style="font-family:Poppins,Arial,sans-serif;color:#2B2A29"><p>${TEST_EMAIL_TEXT}</p></body></html>`,
      ...(r.config.replyTo ? { replyTo: r.config.replyTo } : {}),
    });
    return { ok: true };
  } catch (error) {
    logger.warn('Investigator test e-mail failed', { error: shortError(error) });
    return { ok: false, status: 502, error: 'The e-mail provider did not accept the test. Check RESEND_API_KEY and EMAIL_FROM.' };
  }
}
