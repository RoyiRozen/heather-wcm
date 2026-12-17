/**
 * FEATURE_DISCHARGE_PHOTOS: the live-call watcher (plan 3.8 step 6). One per
 * realtime session; idle until the lane is on and identity is verified; polls
 * the packets, keeps the block current, claims and applies notices, and asks
 * the session to speak when the line is quiet.
 *
 * - Polls every LIVE_POLL_REQUEST_MS (2 s) while a request made on this call
 *   is open (at most LIVE_POLL_REQUEST_MAX_MS after `onRequested`, and only
 *   until that request's packet has a built outcome), else LIVE_POLL_IDLE_MS.
 * - Each active poll reads the patient's 3 newest packets and the pending
 *   pages. The chart, language and time zone are loaded once.
 * - The block is built by composeDischargePhotoContext only (the same builder
 *   the SMS context loader uses).
 * - Packet writes go through state.ts only (claim / spoken / release).
 * - Every timer is unref()'d and cleared in stop(). A failed poll waits for the
 *   next tick; nothing here throws into the call.
 * - Logs carry ids, counts and fixed codes only (never block or notice text).
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { isAskEnabled, settleMs } from '../../../../../packages/triage/src/discharge-photos/eligibility';
import {
  deriveLiveNotice,
  newestPacket,
  noticeNeedsClaim,
  seedLiveNoticeLastSeen,
  type LiveNoticeLastSeen,
} from '../../../../../packages/triage/src/discharge-photos/live-notice';
import { composeDischargePhotoContext } from '../../../../../packages/triage/src/discharge-photos/prompt-blocks';
import {
  claimLiveNotice,
  markLiveNoticeSpoken,
  releaseLiveNotice,
} from '../../../../../packages/triage/src/discharge-photos/state';
import {
  LIVE_POLL_IDLE_MS,
  LIVE_POLL_REQUEST_MAX_MS,
  LIVE_POLL_REQUEST_MS,
  WATCHER_KICK_AFTER_MS,
  type ChartSnapshot,
  type DischargePhotoPorts,
  type LiveNotice,
  type LiveSessionAdapter,
  type PhotoLanguage,
} from '../../../../../packages/triage/src/discharge-photos/types';

const logger = createLogger('discharge-photos');

/** How many packets each poll reads (plan 3.8 step 6). */
export const LIVE_POLL_PACKET_LIMIT = 3;

/** While a kick condition holds, the watcher re-kicks the worker at most this often. */
export const LIVE_REKICK_MIN_INTERVAL_MS = 10_000;

export interface DischargePhotoWatch {
  start(): void;
  stop(): Promise<void>;
  pollNow(): Promise<void>;
  onRequested(): void;
  onResponseComplete(i: { createdAt: number | undefined; textLength: number }): void;
  onPlaybackDrained(): void;
  /**
   * The session pushed its instructions. `included` is true only when that
   * push actually carried the live notice (identity verified, no escalation).
   * A notice counts as spoken only by a reply created after it was rendered.
   */
  onNoticeRendered(included: boolean): void;
}

interface AppliedNotice {
  notice: LiveNotice;
  claimed: boolean;
  /**
   * adapter.now() when a push that really carried the notice went out
   * (onNoticeRendered(true)); undefined until then and again after a push
   * that left it out (an escalation hides it).
   */
  renderedAt: number | undefined;
  /** A push left the notice out: re-apply once the escalation is over. */
  hidden: boolean;
  /** trySpeak came back 'requested' (at most one proactive request per notice). */
  speakRequested: boolean;
  /** trySpeak came back 'busy': re-arm once from onPlaybackDrained. */
  retryOnDrain: boolean;
  /** The one drain re-arm has been used. */
  drainRetried: boolean;
}

function toTime(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(t) ? null : t;
}

export function createDischargePhotoWatch(
  adapter: LiveSessionAdapter,
  portOverrides?: Partial<DischargePhotoPorts>
): DischargePhotoWatch {
  let started = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | null = null;

  let resolvedPorts: DischargePhotoPorts | null = null;
  let activePatientId: string | null = null;
  let chart: ChartSnapshot | null = null;
  let language: PhotoLanguage = 'en';
  let timeZone = 'America/New_York';
  let lastSeen: LiveNoticeLastSeen | null = null;

  let requestedAt: number | undefined;
  /** A built outcome (not page_received) arrived for the request this call made. */
  let requestSettled = false;
  let current: AppliedNotice | null = null;
  let lastKickAt: number | undefined;

  async function ports(): Promise<DischargePhotoPorts> {
    if (!resolvedPorts) {
      const { resolveDischargePhotoPorts } = await import('./ports');
      resolvedPorts = resolveDischargePhotoPorts(portOverrides);
    }
    return resolvedPorts;
  }

  function requestOpen(): boolean {
    if (requestedAt === undefined || requestSettled) return false;
    return adapter.now() - requestedAt < LIVE_POLL_REQUEST_MAX_MS;
  }

  function nextDelay(): number {
    return requestOpen() ? LIVE_POLL_REQUEST_MS : LIVE_POLL_IDLE_MS;
  }

  function schedule(): void {
    if (stopped || !started) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void tick();
    }, nextDelay());
    timer.unref?.();
  }

  async function tick(): Promise<void> {
    if (stopped) return;
    await pollNow();
    schedule();
  }

  function speak(): void {
    if (!current || current.speakRequested) return;
    let outcome: ReturnType<LiveSessionAdapter['trySpeak']>;
    try {
      outcome = adapter.trySpeak();
    } catch {
      return;
    }
    if (outcome === 'requested') current.speakRequested = true;
    else if (outcome === 'busy' && !current.drainRetried) current.retryOnDrain = true;
  }

  async function releaseClaim(applied: AppliedNotice, p: DischargePhotoPorts): Promise<void> {
    if (!applied.claimed) return;
    try {
      await releaseLiveNotice(applied.notice.packetId, adapter.sessionId, p);
    } catch (error) {
      logger.warn('Live notice release failed', {
        callflowEvent: 'discharge_photos.live_notice_release_failed',
        sessionId: adapter.sessionId,
        packetId: applied.notice.packetId,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  async function activate(p: DischargePhotoPorts, patientId: string): Promise<void> {
    if (activePatientId === patientId && chart) return;
    const [loadedChart, patient, tz] = await Promise.all([
      p.chart(patientId),
      p.patients.findById(patientId).catch(() => null),
      p.timeZone(patientId).catch(() => timeZone),
    ]);
    chart = loadedChart;
    language = patient?.language === 'es' ? 'es' : 'en';
    timeZone = tz || timeZone;
    activePatientId = patientId;
    lastSeen = null;
  }

  /**
   * Nudge the worker while work is stuck: a page has waited more than
   * WATCHER_KICK_AFTER_MS with no read claim, or the newest packet is still
   * `collecting` past its settle window. Re-kicks at most every
   * LIVE_REKICK_MIN_INTERVAL_MS while the condition holds.
   */
  async function maybeKick(
    p: DischargePhotoPorts,
    patientId: string,
    pending: Array<{ id: string; createdAt: Date; readClaimedAt: Date | null }>,
    newest: ReturnType<typeof newestPacket>
  ): Promise<void> {
    const nowMs = p.now().getTime();
    const pageWaiting = pending.some(
      (page) => page.readClaimedAt === null && nowMs - (toTime(page.createdAt) ?? nowMs) > WATCHER_KICK_AFTER_MS
    );
    let settled = false;
    if (newest && newest.status === 'collecting') {
      const lastPage = toTime(newest.lastPageAt);
      settled = lastPage !== null && nowMs - lastPage >= settleMs(true);
    }
    if (!pageWaiting && !settled) return;
    if (lastKickAt !== undefined && nowMs - lastKickAt < LIVE_REKICK_MIN_INTERVAL_MS) return;
    lastKickAt = nowMs;
    p.kick(patientId);
  }

  async function poll(): Promise<void> {
    if (stopped) return;
    if (!adapter.isActive() || !adapter.isLaneOn() || !adapter.isIdentityVerified()) return;
    const patientId = adapter.getPatientId();
    if (!patientId) return;

    const p = await ports();
    await activate(p, patientId);
    if (!chart) return;

    const [packets, pending] = await Promise.all([
      p.packets.listForPatient(patientId, { limit: LIVE_POLL_PACKET_LIMIT }),
      p.media.listPendingPagesForPatient(patientId),
    ]);
    if (stopped) return;

    // 1. The standing block.
    const context = composeDischargePhotoContext({
      packets,
      chart,
      channel: 'voice',
      language,
      timeZone,
      now: p.now(),
      askEnabled: isAskEnabled(),
    });
    const nextBlock = context.promptBlock ? context.promptBlock : undefined;
    if (nextBlock !== adapter.getBlock()) {
      adapter.setBlock(nextBlock);
      adapter.applyConfig('discharge_photo_update');
    }

    // 2. A notice, unless an urgent symptom is being handled (it stays unseen
    //    and is offered on a later poll).
    const newest = newestPacket(packets);
    if (!lastSeen) lastSeen = seedLiveNoticeLastSeen(packets);
    if (newest && !adapter.isEscalationActive()) {
      const notice = deriveLiveNotice(packets, lastSeen);
      if (notice) {
        let claimed = false;
        let usable = true;
        if (noticeNeedsClaim(notice.kind)) {
          claimed = await claimLiveNotice(notice.packetId, adapter.sessionId, notice.statusVersion, p);
          usable = claimed;
        }
        if (stopped) {
          if (claimed) {
            await releaseClaim(
              {
                notice,
                claimed,
                renderedAt: undefined,
                hidden: false,
                speakRequested: false,
                retryOnDrain: false,
                drainRetried: false,
              },
              p
            );
          }
          return;
        }
        if (usable) {
          const previous = current;
          if (previous && previous.claimed) {
            const same =
              previous.notice.packetId === notice.packetId && previous.notice.statusVersion === notice.statusVersion;
            if (!same) await releaseClaim(previous, p);
          }
          current = {
            notice,
            claimed,
            renderedAt: undefined,
            hidden: false,
            speakRequested: false,
            retryOnDrain: false,
            drainRetried: false,
          };
          if (requestedAt !== undefined && notice.kind !== 'page_received') requestSettled = true;
          adapter.setNotice(notice);
          adapter.applyConfig('discharge_photo_notice');
          logger.info('Live notice applied', {
            callflowEvent: 'discharge_photos.live_notice_applied',
            sessionId: adapter.sessionId,
            packetId: notice.packetId,
            kind: notice.kind,
          });
          speak();
        }
      }
      lastSeen.set(newest.id, { status: newest.status, version: newest.version });
    }

    // 2b. A notice an escalation pushed out of the instructions goes back in
    //     once the escalation is over.
    if (current && current.hidden && !adapter.isEscalationActive()) {
      adapter.applyConfig('discharge_photo_notice');
      speak();
    }

    // 3. Nudge the worker when a page waits or the settle window has passed.
    await maybeKick(p, patientId, pending, newest);
  }

  async function pollNow(): Promise<void> {
    if (stopped) return;
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        await poll();
      } catch (error) {
        logger.warn('Discharge photo live poll failed', {
          callflowEvent: 'discharge_photos.live_poll_failed',
          sessionId: adapter.sessionId,
          errorName: error instanceof Error ? error.name : 'unknown',
        });
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  return {
    start() {
      if (started || stopped) return;
      started = true;
      schedule();
    },

    async stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      const applied = current;
      current = null;
      try {
        if (inFlight) await inFlight;
      } catch {
        // pollNow never rejects; belt and braces.
      }
      if (applied && applied.claimed) {
        try {
          await releaseClaim(applied, await ports());
        } catch {
          // releaseClaim logs; stop() never throws.
        }
      }
    },

    pollNow,

    onRequested() {
      if (stopped) return;
      requestedAt = adapter.now();
      requestSettled = false;
      schedule();
    },

    onResponseComplete(i) {
      const applied = current;
      if (!applied || stopped) return;
      // An escalation reply never counts: the notice is hidden while it runs.
      if (adapter.isEscalationActive()) return;
      if (applied.renderedAt === undefined) return;
      if (typeof i.createdAt !== 'number' || i.createdAt <= applied.renderedAt) return;
      if (!(i.textLength > 0)) return;
      current = null;
      if (applied.claimed) {
        void ports()
          .then((p) => markLiveNoticeSpoken(applied.notice.packetId, adapter.sessionId, p))
          .catch((error) => {
            logger.warn('Live notice spoken mark failed', {
              callflowEvent: 'discharge_photos.live_notice_spoken_failed',
              sessionId: adapter.sessionId,
              packetId: applied.notice.packetId,
              errorName: error instanceof Error ? error.name : 'unknown',
            });
          });
      }
      adapter.setNotice(undefined);
      adapter.applyConfig('discharge_photo_notice_cleared');
    },

    onNoticeRendered(included) {
      const applied = current;
      if (!applied || stopped) return;
      if (included) {
        applied.hidden = false;
        if (applied.renderedAt === undefined) applied.renderedAt = adapter.now();
      } else {
        applied.renderedAt = undefined;
        applied.hidden = true;
      }
    },

    onPlaybackDrained() {
      if (stopped || !current || current.speakRequested || !current.retryOnDrain) return;
      current.retryOnDrain = false;
      current.drainRetried = true;
      speak();
    },
  };
}
