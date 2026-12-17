/**
 * CC-11: Comment → developer ping.
 *
 * When a clinical user (admin/reviewer — the reviews router sits behind
 * requireReviewAccess) submits a conversation review, notify developers:
 *  (a) in-app: emit `review:comment_created` on the dashboard event emitter
 *      (same WS broadcast + HTTP-poll fallback shape as escalations), and
 *  (b) optionally Slack via slack-notify (ships dark until
 *      SLACK_DEV_WEBHOOK_URL is set — human decision D-6).
 *
 * The in-app payload stays inside the app boundary, so it may carry
 * transcriptId/callSid/first name/dashboard link. The Slack payload is
 * restricted to { callId, commenterFirstName, dashboardLink } — see
 * slack-notify.ts for the compliance note.
 */

import type EventEmitter from 'events';
import { createLogger } from '../../../../packages/common/src/logger';
import { dashboardEvents } from '../ws/dashboard';
import { sendDevCommentSlackPing, type SendResult } from './slack-notify';

const logger = createLogger('review-comment-notify');

export const REVIEW_COMMENT_EVENT = 'review:comment_created';

export interface ReviewCommentNotification {
  transcriptId: string;
  callSid: string | null;
  commenterFirstName: string;
  /** SPA path to the review detail, e.g. /reviews/{transcriptId} (CC-4 deep link). */
  dashboardLink: string;
  createdAt: string;
}

// Small in-memory buffer so the HTTP polling fallback (dashboard-websocket
// client) can pick up pings when the WS is unavailable. Mirrors the poll
// endpoint's "recent events since timestamp" contract; ephemeral by design.
const RECENT_BUFFER_MAX = 50;
const RECENT_BUFFER_WINDOW_MS = 15 * 60 * 1000;
const recentNotifications: ReviewCommentNotification[] = [];

function pruneBuffer(now: number) {
  const cutoff = now - RECENT_BUFFER_WINDOW_MS;
  while (recentNotifications.length > 0 && new Date(recentNotifications[0].createdAt).getTime() < cutoff) {
    recentNotifications.shift();
  }
  while (recentNotifications.length > RECENT_BUFFER_MAX) {
    recentNotifications.shift();
  }
}

/** Recent review-comment pings for the poll fallback (optionally since a timestamp). */
export function getRecentReviewCommentNotifications(since?: Date | null): ReviewCommentNotification[] {
  pruneBuffer(Date.now());
  if (!since || Number.isNaN(since.getTime())) {
    return [...recentNotifications];
  }
  const sinceMs = since.getTime();
  return recentNotifications.filter((item) => new Date(item.createdAt).getTime() > sinceMs);
}

/** Test hook: clear the poll-fallback buffer. */
export function __clearReviewCommentBufferForTests() {
  recentNotifications.length = 0;
}

/** "Jane Q. Reviewer" → "Jane"; falls back to a neutral label (no email leakage). */
export function firstNameFromUserName(name: unknown): string {
  if (typeof name !== 'string') return 'A reviewer';
  const first = name.trim().split(/\s+/)[0];
  return first || 'A reviewer';
}

export interface NotifyDeps {
  emitter?: Pick<EventEmitter, 'emit'>;
  sendSlack?: typeof sendDevCommentSlackPing;
  now?: () => Date;
}

/**
 * Fire both notification legs. Never throws — the review save must succeed
 * even if every notification leg fails.
 */
export async function notifyReviewCommentCreated(
  input: {
    transcriptId: string;
    callSid?: string | null;
    commenterName?: string | null;
  },
  deps: NotifyDeps = {}
): Promise<{ slack: SendResult | { sent: false; reason: 'error' } }> {
  const emitter = deps.emitter ?? dashboardEvents;
  const sendSlack = deps.sendSlack ?? sendDevCommentSlackPing;
  const now = deps.now ? deps.now() : new Date();

  const notification: ReviewCommentNotification = {
    transcriptId: input.transcriptId,
    callSid: input.callSid ?? null,
    commenterFirstName: firstNameFromUserName(input.commenterName),
    dashboardLink: `/reviews/${input.transcriptId}`,
    createdAt: now.toISOString(),
  };

  // Leg (a): in-app WS event + poll-fallback buffer.
  try {
    recentNotifications.push(notification);
    pruneBuffer(now.getTime());
    emitter.emit(REVIEW_COMMENT_EVENT, notification);
    logger.info('Emitted review comment notification', {
      transcriptId: notification.transcriptId,
      hasCallSid: Boolean(notification.callSid),
    });
  } catch (error) {
    logger.error('Failed to emit review comment notification', error);
  }

  // Leg (b): Slack ping — ONLY the three D-6-allowed fields cross the boundary.
  try {
    const slack = await sendSlack({
      callId: notification.callSid ?? 'unknown',
      commenterFirstName: notification.commenterFirstName,
      dashboardLink: notification.dashboardLink,
    });
    return { slack };
  } catch (error) {
    // sendSlack is never-throw by contract; this is belt-and-braces.
    logger.error('Slack leg failed unexpectedly', error);
    return { slack: { sent: false, reason: 'error' } };
  }
}
