/**
 * Weekly evidence-pack e-mail (Laura's units, Wave 6) — behind
 * FEATURE_WEEKLY_EVIDENCE_EMAIL (default OFF).
 *
 * For every organization with recipients configured
 * (systemSettings `weekly_evidence_pack_recipients:<orgId>`, JSON string[]),
 * render the previous complete Monday–Sunday week's rollup and send it as an
 * HTML e-mail through the existing Resend transport
 * (packages/transport/src/email-client.ts; the repo has no HTML→PDF library,
 * so the pack is HTML + plain-text). A dedup key
 * (`weekly_evidence_pack_sent:<orgId>:<weekStart>`) is written AFTER a
 * successful send, so a cron re-run can never double-send the same week.
 *
 * PHI rule: the e-mailed payload is the de-identified rollup — counts, rates
 * and a case narrative keyed by initials + short id. The renderer never sees a
 * name, DOB or phone; the test suite lints the rendered payload for both.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { systemSettingsRepository } from '../../../../packages/storage/src/repositories/system-settings-repository';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { createEmailClient } from '../../../../packages/transport/src/email-client';
import { loadWeeklyRollup, weekKeyFor } from './heather-activity-loader';
import { renderEvidencePackHtml, renderEvidencePackText, type WeeklyRollup } from './heather-activity';

const logger = createLogger('weekly-evidence-email');

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

export function isWeeklyEvidenceEmailEnabled(): boolean {
  const raw = process.env.FEATURE_WEEKLY_EVIDENCE_EMAIL;
  return !!raw && TRUE_VALUES.has(raw.trim().toLowerCase());
}

export function weeklyRecipientsKeyForOrg(organizationId: string): string {
  return `weekly_evidence_pack_recipients:${organizationId}`;
}

export function weeklySentKeyForOrg(organizationId: string, weekKey: string): string {
  return `weekly_evidence_pack_sent:${organizationId}:${weekKey}`;
}

/** The previous complete Monday 00:00 → next Monday 00:00 (UTC) window as of `now`. */
export function previousCompleteWeek(now: Date): { start: Date; end: Date } {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  // Roll back to the most recent Monday (0 = Sunday … 1 = Monday).
  const dow = end.getUTCDay();
  const daysSinceMonday = (dow + 6) % 7;
  end.setUTCDate(end.getUTCDate() - daysSinceMonday);
  const start = new Date(end.getTime() - 7 * 24 * 60 * 60 * 1000);
  return { start, end };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function getWeeklyRecipients(organizationId: string): Promise<string[]> {
  const raw = await systemSettingsRepository.get(weeklyRecipientsKeyForOrg(organizationId));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string' && EMAIL_RE.test(v)) : [];
  } catch {
    return [];
  }
}

export async function setWeeklyRecipients(
  organizationId: string,
  recipients: string[],
  updatedByUserId?: string
): Promise<string[]> {
  const cleaned = Array.from(new Set(recipients.map((r) => r.trim().toLowerCase()).filter((r) => EMAIL_RE.test(r))));
  await systemSettingsRepository.set(weeklyRecipientsKeyForOrg(organizationId), JSON.stringify(cleaned), updatedByUserId);
  return cleaned;
}

export interface WeeklySendDeps {
  /** Injectable for tests; default = Resend transport (throws when unconfigured). */
  sendEmail?: (opts: { to: string[]; subject: string; text: string; html: string }) => Promise<unknown>;
  loadRollup?: (orgId: string, start: Date, end: Date) => Promise<WeeklyRollup>;
  now?: Date;
  /** Restrict to these org ids (cron `?organizationId=`); default = all orgs. */
  organizationIds?: string[];
  /** Ignore the dedup key (manual re-send). Still writes it afterwards. */
  force?: boolean;
}

export interface WeeklySendSummary {
  weekStart: string;
  weekEnd: string;
  organizations: number;
  sent: number;
  skippedNoRecipients: number;
  skippedAlreadySent: number;
  failed: number;
  disabled?: boolean;
}

/**
 * Send this week's packs. Never throws; each org is independent. Flag off →
 * returns { disabled: true } without touching anything.
 */
export async function sendWeeklyEvidencePacks(deps: WeeklySendDeps = {}): Promise<WeeklySendSummary> {
  const now = deps.now ?? new Date();
  const { start, end } = previousCompleteWeek(now);
  const summary: WeeklySendSummary = {
    weekStart: start.toISOString(),
    weekEnd: end.toISOString(),
    organizations: 0,
    sent: 0,
    skippedNoRecipients: 0,
    skippedAlreadySent: 0,
    failed: 0,
  };
  if (!isWeeklyEvidenceEmailEnabled()) return { ...summary, disabled: true };

  const weekKey = weekKeyFor(start);
  const orgs = (await organizationRepository.listAllWithCounts().catch(() => [])).filter(
    (o) => o.isActive !== false && (!deps.organizationIds || deps.organizationIds.includes(o.id))
  );
  summary.organizations = orgs.length;

  let sendEmail = deps.sendEmail;
  if (!sendEmail) {
    try {
      const client = createEmailClient();
      sendEmail = (opts) => client.sendEmail(opts);
    } catch (error) {
      logger.warn('Weekly evidence e-mail: transport not configured (RESEND_API_KEY / EMAIL_FROM)', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const org of orgs) {
    try {
      const recipients = await getWeeklyRecipients(org.id);
      if (recipients.length === 0) {
        summary.skippedNoRecipients += 1;
        continue;
      }
      const sentKey = weeklySentKeyForOrg(org.id, weekKey);
      if (!deps.force && (await systemSettingsRepository.get(sentKey))) {
        summary.skippedAlreadySent += 1;
        continue;
      }
      if (!sendEmail) {
        summary.failed += 1;
        continue;
      }
      const rollup = deps.loadRollup
        ? await deps.loadRollup(org.id, start, end)
        : await loadWeeklyRollup({ start, end, organizationIds: [org.id], now });
      await sendEmail({
        to: recipients,
        subject: `Heather weekly evidence pack — ${org.name} — week of ${rollup.period.label}`,
        text: renderEvidencePackText(rollup, org.name),
        html: renderEvidencePackHtml(rollup, org.name),
      });
      await systemSettingsRepository.set(sentKey, now.toISOString());
      summary.sent += 1;
      logger.info('Weekly evidence pack sent', { organizationId: org.id, weekKey, recipients: recipients.length });
    } catch (error) {
      summary.failed += 1;
      logger.error('Weekly evidence pack failed', error, { organizationId: org.id, weekKey });
    }
  }
  return summary;
}
