/**
 * The symptom check sweep and call end (sibling 5.3, Wave 2.4). Rides the
 * existing every-minute pass (`/api/cron/protocol-executor` and the
 * ENABLE_BACKGROUND_SCHEDULER interval in server.ts); no new cron.
 *
 * Each run:
 *   1. C23: a text check whose answer is due is unresolved, tagged `unanswered`
 *      (no reply) or `unfinished` (replies that never answered it), escalated,
 *      and gets the unresolved text. The timer pauses while a live call is
 *      asking the same check (its last_seen_at is fresh);
 *   2. C24: a call or web check still asking whose session stopped refreshing
 *      it (a restart or a deploy) is unresolved `unfinished` and escalated; the
 *      text only if identity was verified;
 *   3. a decided RED or YELLOW with no escalation after its grace (a restart
 *      during the floor grace), or an unresolved row whose page failed (R2
 *      P1-12), is paged now;
 *   4. stamps the heartbeat, after the passes (R2 SC-8): isSymptomCheckActiveFor
 *      treats a heartbeat older than sweepStaleMinutes as inactive, so a sweep
 *      that keeps failing never keeps the pathway on.
 * Drain mode (R2 P1-15, the flag turned off): the same passes, no heartbeat,
 * while rows are still owed a page or a text; see docs/symptom-check/RUNBOOK.md.
 * Every claim is compare-and-set, so the cron route and the in-process
 * interval never double-fire. Never throws.
 */
import { resolveUnfinished, escalateRow, escalateUnresolvedRow, type SymptomCheckPorts } from './runner';
import { claimEscalation, releaseEscalationClaim } from './state';

/** A claim on a decided row's escalation older than this is taken over. */
export const ESCALATION_CLAIM_STALE_MS = 2 * 60 * 1000;
const DEFAULT_LIMIT = 50;

export interface SweepResult {
  skipped?: 'config' | 'flag_off';
  /** The flag is off and rows were still owed a page or a text (R2 P1-15). */
  drain?: boolean;
  heartbeat: boolean;
  unanswered: number;
  unfinished: number;
  staleLive: number;
  escalated: number;
  errors: number;
}

const empty = (skipped?: SweepResult['skipped']): SweepResult => ({
  ...(skipped ? { skipped } : {}),
  heartbeat: false,
  unanswered: 0,
  unfinished: 0,
  staleLive: 0,
  escalated: 0,
  errors: 0,
});

export async function sweepSymptomChecks(ports: SymptomCheckPorts, opts: { limit?: number; drain?: boolean } = {}): Promise<SweepResult> {
  const config = ports.config();
  if (!config) return empty('config');
  const result = empty();
  if (opts.drain) result.drain = true;
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const now = ports.now();

  const liveFreshMs = config.settings.voiceStaleSeconds * 1000;

  try {
    for (const row of await ports.checks.listDueSmsSymptomChecks(now, limit)) {
      // A live call is asking this check right now: its text timer waits.
      if (row.lastSeenAt && now.getTime() - row.lastSeenAt.getTime() < liveFreshMs) continue;
      const reason = (row.unansweredReplies ?? 0) > 0 ? 'unfinished' : 'unanswered';
      const r = await resolveUnfinished(ports, row, { reason, sendText: true });
      if (r.resolved) result[reason] += 1;
    }
  } catch {
    result.errors += 1;
  }

  try {
    for (const row of await ports.checks.listStaleLiveSymptomChecks(new Date(now.getTime() - liveFreshMs), limit)) {
      const r = await resolveUnfinished(ports, row, { reason: 'unfinished', sendText: row.identityVerified });
      if (r.resolved) result.staleLive += 1;
    }
  } catch {
    result.errors += 1;
  }

  try {
    const staleClaimBefore = new Date(now.getTime() - ESCALATION_CLAIM_STALE_MS);
    for (const row of await ports.checks.listUnescalatedSymptomChecks(now, staleClaimBefore, limit)) {
      if (row.status === 'unresolved') {
        // R2 P1-12: the unresolved page failed earlier; escalateUnresolvedRow claims, retries and logs.
        const id = await escalateUnresolvedRow(ports, config, row);
        if (id) result.escalated += 1;
        continue;
      }
      const claimed = await claimEscalation(ports.checks, row, { now, staleAfterMs: ESCALATION_CLAIM_STALE_MS });
      if (!claimed) continue;
      const tier = claimed.decision === 'red' ? 'red' : 'yellow';
      const rule = claimed.rule ?? 'unknown';
      const id = await escalateRow(ports, config, claimed, { tier, rule, pagedFor: rule });
      if (id) result.escalated += 1;
      else {
        await releaseEscalationClaim(ports.checks, claimed);
        ports.log.error('symptom_check.escalation_failed', { checkId: claimed.id, rule });
      }
    }
  } catch {
    result.errors += 1;
  }

  // After the passes (R2 SC-8); never in drain mode (the pathway is off).
  if (!opts.drain) {
    try {
      await ports.stampHeartbeat(ports.now());
      result.heartbeat = true;
    } catch {
      result.errors += 1;
    }
  }

  if (result.unanswered || result.unfinished || result.staleLive || result.escalated || result.errors) {
    ports.log.info('symptom_check.sweep', {
      unanswered: result.unanswered,
      unfinished: result.unfinished,
      staleLive: result.staleLive,
      escalated: result.escalated,
      errors: result.errors,
      drain: Boolean(opts.drain),
    });
  }
  return result;
}

/**
 * C24 at call end: every check this conversation was still asking is
 * unresolved `unfinished` and escalated; the unresolved text only if identity
 * was verified on the check. Fire-and-forget from cleanupSession; never
 * throws, never delays cleanup.
 */
export async function endConversationChecks(
  ports: SymptomCheckPorts,
  conversationKey: string,
  opts: { checkIds?: readonly string[] } = {}
): Promise<{ resolved: number; errors: number }> {
  if (!ports.config() || !conversationKey) return { resolved: 0, errors: 0 };
  let resolved = 0;
  let errors = 0;
  try {
    const rows = await ports.checks.listAskingSymptomChecksForConversation(conversationKey);
    // R2 P1-13: also the checks this call asked that another conversation opened (a text check picked up on the call).
    for (const id of opts.checkIds ?? []) {
      if (rows.some((r) => r.id === id)) continue;
      const row = await ports.checks.findSymptomCheckById(id).catch(() => null);
      if (row && row.status === 'asking') rows.push(row);
    }
    for (const row of rows) {
      const r = await resolveUnfinished(ports, row, { reason: 'unfinished', sendText: row.identityVerified });
      if (r.resolved) resolved += 1;
    }
  } catch {
    errors += 1;
  }
  return { resolved, errors };
}
