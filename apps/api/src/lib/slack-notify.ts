/**
 * CC-11: Slack developer ping for conversation review comments.
 *
 * COMPLIANCE (decision D-6): the Slack workspace is NOT HIPAA-tier. Nothing
 * patient-identifying may leave the app boundary. The outbound payload is
 * built EXCLUSIVELY from { callId, commenterFirstName, dashboardLink } —
 * no patient name, no comment/note text, no diagnosis, no transcript content.
 * Do not add fields here without a compliance review.
 *
 * Ships dark: if SLACK_DEV_WEBHOOK_URL is unset, this module is a no-op
 * (the in-app notification path still works).
 */

import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('slack-notify');

const SLACK_TIMEOUT_MS = 3000;

/** The ONLY fields allowed to leave the app boundary (D-6). */
export interface DevCommentPing {
  callId: string;
  commenterFirstName: string;
  dashboardLink: string;
}

export interface SendResult {
  sent: boolean;
  reason?: 'webhook_not_configured' | 'request_failed' | 'non_ok_response';
}

/**
 * Build the Slack webhook body. Accepts arbitrary extra fields on the input
 * (defense in depth) but reads ONLY the three allowed fields — anything else
 * (note text, patient name, etc.) is dropped, never serialized.
 */
export function buildDevCommentSlackPayload(input: Record<string, unknown>): { text: string } {
  const callId = typeof input.callId === 'string' && input.callId.trim() ? input.callId.trim() : 'unknown';
  const commenterFirstName =
    typeof input.commenterFirstName === 'string' && input.commenterFirstName.trim()
      ? input.commenterFirstName.trim()
      : 'A reviewer';
  const dashboardLink =
    typeof input.dashboardLink === 'string' && input.dashboardLink.trim() ? input.dashboardLink.trim() : '';

  return {
    text: `New reviewer comment from ${commenterFirstName} on call ${callId}. Review: ${dashboardLink}`,
  };
}

/**
 * POST the ping to SLACK_DEV_WEBHOOK_URL. Never throws — failures are logged
 * and reported in the result so the comment-save path is never affected.
 */
export async function sendDevCommentSlackPing(
  input: DevCommentPing,
  deps: {
    webhookUrl?: string | undefined;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {}
): Promise<SendResult> {
  const webhookUrl =
    'webhookUrl' in deps ? deps.webhookUrl : process.env.SLACK_DEV_WEBHOOK_URL;

  if (!webhookUrl) {
    // Ships dark: env unset means no Slack leg at all.
    return { sent: false, reason: 'webhook_not_configured' };
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? SLACK_TIMEOUT_MS;
  const payload = buildDevCommentSlackPayload(input as unknown as Record<string, unknown>);

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!response.ok) {
        logger.warn('Slack dev ping returned non-OK status', { status: response.status });
        return { sent: false, reason: 'non_ok_response' };
      }
      return { sent: true };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    // Never throw: a Slack outage must not break comment creation.
    logger.warn('Slack dev ping failed', { error: (error as Error)?.message });
    return { sent: false, reason: 'request_failed' };
  }
}

// ---------------------------------------------------------------------------
// Clinician feedback triage ping (clinician input layer).
//
// Same D-6 boundary as above: the payload is built EXCLUSIVELY from counts,
// kinds, a severity word, and a dashboard link. No feedback text, no item
// titles (model-generated titles can embed transcript/PHI content), no
// patient identifiers. Ships dark: SLACK_FEEDBACK_WEBHOOK_URL unset = no-op.
// ---------------------------------------------------------------------------

/** The ONLY fields allowed to leave the app boundary for a triage ping (D-6). */
export interface FeedbackTriagePing {
  itemCount: number;
  kindCounts: Record<string, number>;
  topSeverity: string;
  dashboardLink: string;
}

/**
 * Build the Slack webhook body from the four allowed fields — anything else
 * on the input is dropped, never serialized (defense in depth).
 */
export function buildFeedbackTriageSlackPayload(input: Record<string, unknown>): { text: string } {
  const itemCount = typeof input.itemCount === 'number' && input.itemCount > 0 ? input.itemCount : 0;
  const topSeverity = typeof input.topSeverity === 'string' && input.topSeverity.trim()
    ? input.topSeverity.trim()
    : 'unknown';
  const dashboardLink =
    typeof input.dashboardLink === 'string' && input.dashboardLink.trim() ? input.dashboardLink.trim() : '';
  const kindCounts =
    input.kindCounts && typeof input.kindCounts === 'object' && !Array.isArray(input.kindCounts)
      ? (input.kindCounts as Record<string, unknown>)
      : {};
  const kinds = Object.entries(kindCounts)
    .filter(([, count]) => typeof count === 'number' && count > 0)
    .map(([kind, count]) => `${count} ${kind}`)
    .join(', ');

  return {
    text:
      `Clinician feedback triaged: ${itemCount} proposal${itemCount === 1 ? '' : 's'}` +
      (kinds ? ` (${kinds})` : '') +
      ` · top severity ${topSeverity}. Review: ${dashboardLink}`,
  };
}

/**
 * POST the triage ping to SLACK_FEEDBACK_WEBHOOK_URL. Never throws — a Slack
 * outage must not affect the triage pipeline.
 */
export async function sendFeedbackTriageSlackPing(
  input: FeedbackTriagePing,
  deps: {
    webhookUrl?: string | undefined;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {}
): Promise<SendResult> {
  const webhookUrl =
    'webhookUrl' in deps ? deps.webhookUrl : process.env.SLACK_FEEDBACK_WEBHOOK_URL;

  if (!webhookUrl) {
    // Ships dark: env unset means no Slack leg at all.
    return { sent: false, reason: 'webhook_not_configured' };
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? SLACK_TIMEOUT_MS;
  const payload = buildFeedbackTriageSlackPayload(input as unknown as Record<string, unknown>);

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!response.ok) {
        logger.warn('Slack feedback triage ping returned non-OK status', { status: response.status });
        return { sent: false, reason: 'non_ok_response' };
      }
      return { sent: true };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    logger.warn('Slack feedback triage ping failed', { error: (error as Error)?.message });
    return { sent: false, reason: 'request_failed' };
  }
}
