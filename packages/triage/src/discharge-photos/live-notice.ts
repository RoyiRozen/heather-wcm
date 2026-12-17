/**
 * FEATURE_DISCHARGE_PHOTOS: which live-call notice a packet change deserves
 * (plan 3.8 step 6, 3.11 "Live notices"). Pure: no I/O, no clock.
 *
 * - Only the NEWEST packet is looked at.
 * - A notice is due when that packet's status or version changed since what
 *   the watcher last acted on (`lastSeen`) and the new status has a kind:
 *   collecting -> page_received, and ready / needs_retake / held / failed ->
 *   their own kinds. Terminal states, `requested` and `reading` give nothing.
 * - `page_received` fires at most once per packet: only when the watcher has
 *   never acted on the packet, or last saw it `requested` (the photo the call
 *   asked for has just arrived). A stale-build reset (reading -> collecting),
 *   a second page, or more pages after a build never repeat it.
 * - A packet whose care-team review is `rejected` never produces a notice.
 *
 * The text comes from buildLiveNoticeText (prompt-blocks.ts) only.
 */
import { pickRetakeIssue } from './copy';
import { buildLiveNoticeText } from './prompt-blocks';
import type { DischargePhotoPacket, LiveNotice, LiveNoticeKind, PacketStatus, PhotoTopic } from './types';
import { PHOTO_TOPICS } from './types';

/** What the watcher last acted on, per packet id. */
export type LiveNoticeLastSeen = Map<string, { status: PacketStatus; version: number }>;

const KIND_BY_STATUS: Partial<Record<PacketStatus, LiveNoticeKind>> = {
  collecting: 'page_received',
  ready: 'ready',
  needs_retake: 'needs_retake',
  held: 'held',
  failed: 'failed',
};

/** Kinds that need a claim (claimLiveNotice) before they are applied. */
export function noticeNeedsClaim(kind: LiveNoticeKind): boolean {
  return kind !== 'page_received';
}

function time(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(t) ? 0 : t;
}

/** The newest packet by createdAt (input order breaks ties: earlier index wins). */
export function newestPacket(packets: DischargePhotoPacket[] | null | undefined): DischargePhotoPacket | null {
  if (!Array.isArray(packets) || packets.length === 0) return null;
  let best = packets[0];
  for (const p of packets) {
    if (time(p.createdAt) > time(best.createdAt)) best = p;
  }
  return best;
}

function asTopic(value: string | null | undefined): PhotoTopic | null {
  return value && (PHOTO_TOPICS as readonly string[]).includes(value) ? (value as PhotoTopic) : null;
}

function lastOutcomeOf(packet: DischargePhotoPacket): 'heic' | 'not_paperwork' | null {
  const outcome = packet.lastBuildOutcome;
  return outcome === 'heic' || outcome === 'not_paperwork' ? outcome : null;
}

export function deriveLiveNotice(packets: DischargePhotoPacket[], lastSeen: LiveNoticeLastSeen): LiveNotice | null {
  const packet = newestPacket(packets);
  if (!packet) return null;
  if (packet.reviewStatus === 'rejected') return null;

  const kind = KIND_BY_STATUS[packet.status];
  if (!kind) return null;

  const seen = lastSeen.get(packet.id);
  if (seen && seen.status === packet.status && seen.version === packet.version) return null;

  if (kind === 'page_received') {
    // Once per packet: never seen, or the request this call opened just got its photo.
    if (seen && seen.status !== 'requested') return null;
  }

  const waiting = packet.questionAnsweredAt === null || packet.questionAnsweredAt === undefined;
  const text = buildLiveNoticeText(kind, {
    pages: packet.pageCount,
    topic: waiting ? asTopic(packet.questionTopic) : null,
    question: waiting ? packet.pendingQuestion : null,
    issue: pickRetakeIssue(packet.qualityIssues) ?? (Array.isArray(packet.qualityIssues) ? packet.qualityIssues[0] ?? null : null),
    lastOutcome: lastOutcomeOf(packet),
  });
  if (!text) return null;
  return { packetId: packet.id, kind, text, statusVersion: packet.version };
}

/**
 * The watcher's first look at a call's packets: everything already there is
 * "seen" (the standing block covers it), EXCEPT the newest packet when it is
 * still being collected or read, or was built and deferred to a live call
 * (`followup_status = 'deferred_live_call'`, not yet spoken). Those stay
 * unseen so the first derive can still announce them on this call.
 */
export function seedLiveNoticeLastSeen(packets: DischargePhotoPacket[]): LiveNoticeLastSeen {
  const seen: LiveNoticeLastSeen = new Map();
  const newest = newestPacket(packets);
  for (const p of Array.isArray(packets) ? packets : []) {
    if (p === newest) {
      const inProgress = p.status === 'collecting' || p.status === 'reading';
      const deferredToCall = p.followupStatus === 'deferred_live_call' && !p.liveNoticeSpokenAt;
      if (inProgress || deferredToCall) continue;
    }
    seen.set(p.id, { status: p.status, version: p.version });
  }
  return seen;
}
