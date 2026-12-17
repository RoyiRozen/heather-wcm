/**
 * FEATURE_DISCHARGE_PHOTOS: the ONE writer of discharge_photo_packets
 * (plan 3.4). Nothing else may call the repository's write methods; the grep
 * test in scripts/__tests__/demo-dial-guard-coverage.test.ts enforces it.
 *
 * Every status write is compare-and-set on `version` against the edge tables
 * in packet-rules.ts. No function here ever throws: a lost race returns
 * `{ ok: false, reason: 'stale' }` (or false), any other failure
 * `{ ok: false, reason: 'error' }`, false, 0 or nothing. Ports default lazily
 * to the real repositories (apps/api is imported inside a function, never at
 * module load).
 *
 * Logs carry ids, statuses and fixed codes only; never a caption, question,
 * fact, name or phone number.
 */
import { createLogger } from '../../../common/src/logger';
import {
  canReview,
  canTransition,
  choosePacketForPage,
  factsFromCorrectionLines,
  isTerminalStatus,
  pageLimitsExceeded,
  photoFactId,
  splitDirectiveSuffix,
  usableFacts,
} from './packet-rules';
import {
  ACK_THROTTLE_MS,
  BUILD_STALE_MS,
  CAPTION_QUESTION_MAX_CHARS,
  LIVE_NOTICE_CLAIM_STALE_MS,
  NEEDS_RETAKE_EXPIRY_MS,
  PACKET_ATTACH_WINDOW_MS,
  REQUEST_OPEN_MS,
  type BuildOutcome,
  type DischargePhotoFacts,
  type DischargePhotoPacket,
  type DischargePhotoPorts,
  type FollowupStatus,
  type PacketEvent,
  type PacketEventCode,
  type PacketStatus,
  type PhotoTopic,
  type TransitionResult,
} from './types';

const logger = createLogger('discharge-photos-state');

const DAY_MS = 24 * 60 * 60 * 1000;
/** How many packets the state functions look back over (newest first). */
const PACKET_LOOKBACK = 20;
/** Compare-and-set retries for writes that re-read and try again on a lost race. */
const CAS_ATTEMPTS = 3;
/**
 * attachPhotoPage retries more: several MMS webhooks of one multi-page text
 * arrive at the same instant and all bump the same packet. No jitter: every
 * retry re-reads first, so a loser always sees the winner's version.
 */
const ATTACH_CAS_ATTEMPTS = 8;
/** Racing first pages: packets created this close together converge on the oldest. */
const RACING_PACKET_WINDOW_MS = 60 * 1000;
const REVIEWER_NAME_MAX_CHARS = 150;
const REVIEW_NOTE_MAX_CHARS = 2000;

export type AttachPhotoPageResult =
  | { ok: true; packet: DischargePhotoPacket; pageNumber: number; overLimit: boolean }
  | { ok: false; reason: string };

export type ReviewPacketResult =
  | { ok: true; packet: DischargePhotoPacket }
  | {
      ok: false;
      error: 'not_found' | 'illegal_transition' | 'reason_required' | 'invalid_correction' | 'conflict';
      from?: string;
    };

// ============================================================================
// Ports + small helpers
// ============================================================================

type StatePorts = Pick<DischargePhotoPorts, 'now' | 'packets' | 'media'>;

/**
 * The ports this module needs. A partial that already holds `now`, `packets`
 * and `media` is used as-is; otherwise the missing ports are completed from
 * the real ones, loaded lazily so triage never imports apps/api at load time.
 */
async function getPorts(partial?: Partial<DischargePhotoPorts>): Promise<StatePorts> {
  if (partial?.now && partial.packets && partial.media) {
    return { now: partial.now, packets: partial.packets, media: partial.media };
  }
  const { resolveDischargePhotoPorts } = await import('../../../../apps/api/src/lib/discharge-photos/ports');
  return resolveDischargePhotoPorts(partial);
}

function event(at: Date, code: PacketEventCode, by: string, from?: string, to?: string): PacketEvent {
  const e: PacketEvent = { at: at.toISOString(), code, by };
  if (from !== undefined) e.from = from;
  if (to !== undefined) e.to = to;
  return e;
}

function ms(d: Date | string | null | undefined): number | null {
  if (d === null || d === undefined) return null;
  const v = d instanceof Date ? d.getTime() : Date.parse(d);
  return Number.isFinite(v) ? v : null;
}

function capText(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

/** A caption becomes the packet's question only when it asks one (plan 3.7 step 4). */
function captionQuestion(caption: string | null | undefined): string | null {
  if (typeof caption !== 'string' || !caption.includes('?')) return null;
  return capText(caption, CAPTION_QUESTION_MAX_CHARS);
}

function logFailure(name: string, err: unknown, ids: Record<string, string | number | null | undefined>): void {
  logger.warn('Discharge photo state write failed', {
    callflowEvent: 'discharge_photos.state_error',
    op: name,
    ...ids,
    // A fixed class name only: a driver message can echo parameter values.
    errorType: err instanceof Error ? err.name : typeof err,
  });
}

function logTransition(packet: DischargePhotoPacket, from: PacketStatus | null, code: PacketEventCode): void {
  logger.info('Discharge photo packet changed', {
    callflowEvent: 'discharge_photos.transition',
    packetId: packet.id,
    patientId: packet.patientId,
    from,
    to: packet.status,
    code,
    version: packet.version,
  });
}

/** Is the newest packet still open for a new request to reuse (plan section 4, Agent A brief)? */
function isOpenForRequest(p: DischargePhotoPacket, nowMs: number): boolean {
  if (p.reviewStatus === 'rejected') return false;
  const lastActivity = ms(p.lastPageAt) ?? ms(p.requestedAt) ?? ms(p.createdAt) ?? 0;
  switch (p.status) {
    case 'requested':
      return nowMs - (ms(p.requestedAt) ?? ms(p.createdAt) ?? 0) <= REQUEST_OPEN_MS;
    case 'collecting':
    case 'reading':
      return nowMs - lastActivity <= REQUEST_OPEN_MS;
    case 'needs_retake':
      return nowMs - (ms(p.lastPageAt) ?? ms(p.createdAt) ?? 0) <= NEEDS_RETAKE_EXPIRY_MS;
    case 'ready':
      return nowMs - lastActivity <= PACKET_ATTACH_WINDOW_MS;
    default:
      return false;
  }
}

// ============================================================================
// Requests and declines
// ============================================================================

export async function openPhotoRequest(
  i: {
    patientId: string;
    organizationId: string | null;
    channel: 'sms' | 'voice';
    sessionId?: string | null;
    transcriptId?: string | null;
    question?: string | null;
    topic?: PhotoTopic | null;
  },
  partial?: Partial<DischargePhotoPorts>
): Promise<TransitionResult> {
  try {
    const ports = await getPorts(partial);
    const question = capText(i.question, CAPTION_QUESTION_MAX_CHARS);
    const topic = i.topic ?? null;
    const by = i.channel === 'voice' && i.sessionId ? i.sessionId : 'system';

    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const now = ports.now();
      const [newest] = await ports.packets.listForPatient(i.patientId, { limit: 1 });

      if (newest && isOpenForRequest(newest, now.getTime())) {
        const patch: Partial<DischargePhotoPacket> = {};
        if (question && !newest.pendingQuestion) patch.pendingQuestion = question;
        if (topic && !newest.questionTopic) patch.questionTopic = topic;
        const refresh = newest.status === 'requested';
        if (refresh) {
          patch.requestedAt = now;
          patch.requestedChannel = i.channel;
          patch.requestedSessionId = i.sessionId ?? null;
          patch.requestedTranscriptId = i.transcriptId ?? null;
        }
        if (Object.keys(patch).length === 0) return { ok: true, packet: newest };
        const updated = await ports.packets.updatePacketCas(
          newest.id,
          newest.version,
          patch,
          refresh ? event(now, 'requested', by, 'requested', 'requested') : undefined
        );
        if (updated) {
          logTransition(updated, newest.status, 'requested');
          return { ok: true, packet: updated };
        }
        continue; // lost a race: re-read and decide again
      }

      const inserted = await ports.packets.insertPacket(
        {
          patientId: i.patientId,
          organizationId: i.organizationId,
          status: 'requested',
          requestedAt: now,
          requestedChannel: i.channel,
          requestedSessionId: i.sessionId ?? null,
          requestedTranscriptId: i.transcriptId ?? null,
          pendingQuestion: question,
          questionTopic: topic,
          createdAt: now,
          updatedAt: now,
        },
        event(now, 'requested', by, undefined, 'requested')
      );
      logTransition(inserted, null, 'requested');
      return { ok: true, packet: inserted };
    }
    return { ok: false, reason: 'stale' };
  } catch (err) {
    logFailure('openPhotoRequest', err, { patientId: i.patientId });
    return { ok: false, reason: 'error' };
  }
}

/** Packet statuses that already hold pages the patient sent; a decline never covers them. */
const HAS_PAGES_IN_HAND: ReadonlySet<PacketStatus> = new Set<PacketStatus>(['collecting', 'reading', 'ready', 'held']);

/**
 * The patient said they have no papers. An open `requested` packet becomes
 * `declined`; with no open request a `declined` packet is inserted (that row
 * is the 7-day cooldown). A packet that already holds pages is never covered
 * by a decline: `illegal_transition`.
 */
export async function recordPhotoDecline(
  i: { patientId: string; organizationId: string | null; reason: 'no_papers' },
  partial?: Partial<DischargePhotoPorts>
): Promise<TransitionResult> {
  try {
    const ports = await getPorts(partial);
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const now = ports.now();
      const [newest] = await ports.packets.listForPatient(i.patientId, { limit: 1 });
      if (newest && newest.status === 'requested') {
        const updated = await ports.packets.updatePacketCas(
          newest.id,
          newest.version,
          { status: 'declined' },
          event(now, 'declined', 'patient', 'requested', 'declined')
        );
        if (updated) {
          logTransition(updated, 'requested', 'declined');
          return { ok: true, packet: updated };
        }
        continue;
      }
      if (newest && HAS_PAGES_IN_HAND.has(newest.status) && newest.reviewStatus !== 'rejected') {
        return { ok: false, reason: 'illegal_transition' };
      }
      const inserted = await ports.packets.insertPacket(
        {
          patientId: i.patientId,
          organizationId: i.organizationId,
          status: 'declined',
          createdAt: now,
          updatedAt: now,
        },
        event(now, 'declined', 'patient', undefined, 'declined')
      );
      logTransition(inserted, null, 'declined');
      return { ok: true, packet: inserted };
    }
    return { ok: false, reason: 'stale' };
  } catch (err) {
    logFailure('recordPhotoDecline', err, { patientId: i.patientId });
    return { ok: false, reason: 'error' };
  }
}

// ============================================================================
// Pages
// ============================================================================

async function nextLoosePageNumber(ports: StatePorts, packet: DischargePhotoPacket): Promise<number> {
  const pages = await ports.media.listPagesForPacket(packet.id);
  const highest = pages.reduce((max, p) => Math.max(max, p.pageNumber ?? 0), packet.pageCount);
  return highest + 1;
}

/**
 * Link one document photo to a packet (plan 3.4, section 4 Agent A brief).
 *
 * - Chooses the packet with `choosePacketForPage`; a new packet starts `collecting`.
 * - A page over a limit (`pageLimitsExceeded`) is linked with `overLimit`, so
 *   its media row is `skipped` / `over_limit` and never read. It changes
 *   nothing on the packet (no version bump, so a build or a follow-up claim in
 *   flight is not disturbed); when the page would have needed a new packet it
 *   is linked to the patient's newest packet instead, so the 24 h packet limit
 *   holds.
 * - Otherwise one compare-and-set bumps page_count, stamps the page times,
 *   moves requested / ready / needs_retake / failed / reading to `collecting`,
 *   and saves a question-shaped caption as `pending_question` when there is none.
 * - Concurrent first pages: several webhooks of one multi-page text can each
 *   insert a new packet. After an insert the patient's packets are re-listed;
 *   when an OLDER `collecting` / `requested` packet created within the last
 *   60 s exists (createdAt, then id), this page goes to the oldest one through
 *   the normal compare-and-set and the packet just inserted becomes
 *   `superseded` (only while nobody else has touched it). Every racer applies
 *   the same rule, so they converge on the oldest packet.
 * - Idempotent: a media row already linked returns its packet and page number.
 */
export async function attachPhotoPage(
  i: { patientId: string; organizationId: string | null; mediaId: string; caption?: string | null },
  partial?: Partial<DischargePhotoPorts>
): Promise<AttachPhotoPageResult> {
  try {
    const ports = await getPorts(partial);
    const question = captionQuestion(i.caption);

    for (let attempt = 0; attempt < ATTACH_CAS_ATTEMPTS; attempt += 1) {
      const now = ports.now();
      const media = await ports.media.findById(i.mediaId);
      if (!media || media.patientId !== i.patientId) return { ok: false, reason: 'not_found' };

      if (media.packetId) {
        const linked = await ports.packets.findById(media.packetId);
        if (!linked) return { ok: false, reason: 'not_found' };
        return {
          ok: true,
          packet: linked,
          pageNumber: media.pageNumber ?? linked.pageCount,
          overLimit: media.extractionError === 'over_limit',
        };
      }

      const packets = await ports.packets.listForPatient(i.patientId, { limit: PACKET_LOOKBACK });
      const choice = choosePacketForPage(packets, now);
      const target = choice.action === 'attach' ? choice.packet : null;
      const recent = await ports.packets.countRecentForPatient(i.patientId, new Date(now.getTime() - DAY_MS));

      if (pageLimitsExceeded(target, recent)) {
        const holder = target ?? packets[0] ?? null;
        if (!holder) {
          // Cannot happen (a limit needs earlier packets), but never create a packet over a limit.
          return { ok: false, reason: 'over_limit' };
        }
        const pageNumber = await nextLoosePageNumber(ports, holder);
        await ports.media.attachToPacket(i.mediaId, holder.id, pageNumber, { overLimit: true });
        logger.info('Discharge photo page over limit', {
          callflowEvent: 'discharge_photos.page_over_limit',
          packetId: holder.id,
          patientId: i.patientId,
          mediaId: i.mediaId,
        });
        return { ok: true, packet: holder, pageNumber, overLimit: true };
      }

      if (!target) {
        const inserted = await ports.packets.insertPacket(
          {
            patientId: i.patientId,
            organizationId: i.organizationId,
            status: 'collecting',
            firstPageAt: now,
            lastPageAt: now,
            pageCount: 1,
            pendingQuestion: question,
            createdAt: now,
            updatedAt: now,
          },
          event(now, 'page_attached', 'patient', undefined, 'collecting')
        );
        logTransition(inserted, null, 'page_attached');

        const converged = await convergeOnOlderPacket(ports, i, inserted, question);
        if (converged === 'retry') continue; // ours is superseded; choose again
        if (converged) return converged;

        await ports.media.attachToPacket(i.mediaId, inserted.id, 1, { overLimit: false });
        return { ok: true, packet: inserted, pageNumber: 1, overLimit: false };
      }

      const attached = await attachToExisting(ports, i.mediaId, target, question, now);
      if (attached) return attached;
      // another page or the worker moved it: re-read
    }
    return { ok: false, reason: 'stale' };
  } catch (err) {
    logFailure('attachPhotoPage', err, { patientId: i.patientId, mediaId: i.mediaId });
    return { ok: false, reason: 'error' };
  }
}

/**
 * One compare-and-set that adds the page to an existing packet. Null on a lost
 * race (the caller re-reads); `illegal_transition` when the packet cannot take
 * a page any more.
 */
async function attachToExisting(
  ports: StatePorts,
  mediaId: string,
  target: DischargePhotoPacket,
  question: string | null,
  now: Date
): Promise<AttachPhotoPageResult | null> {
  const from = target.status;
  const to: PacketStatus = 'collecting';
  if (from !== 'collecting' && !canTransition(from, to)) return { ok: false, reason: 'illegal_transition' };
  const pageNumber = target.pageCount + 1;
  const patch: Partial<DischargePhotoPacket> = {
    status: to,
    pageCount: pageNumber,
    lastPageAt: now,
    firstPageAt: target.firstPageAt ?? now,
  };
  if (question && !target.pendingQuestion) patch.pendingQuestion = question;
  const updated = await ports.packets.updatePacketCas(
    target.id,
    target.version,
    patch,
    event(now, 'page_attached', 'patient', from, to)
  );
  if (!updated) return null;
  await ports.media.attachToPacket(mediaId, updated.id, pageNumber, { overLimit: false });
  logTransition(updated, from, 'page_attached');
  return { ok: true, packet: updated, pageNumber, overLimit: false };
}

const RACING_STATUSES: ReadonlySet<PacketStatus> = new Set<PacketStatus>(['collecting', 'requested']);

/** a is older than b: createdAt first, then id. */
function isOlder(a: DischargePhotoPacket, b: DischargePhotoPacket): boolean {
  const am = ms(a.createdAt) ?? 0;
  const bm = ms(b.createdAt) ?? 0;
  if (am !== bm) return am < bm;
  return a.id < b.id;
}

/**
 * After inserting a packet for a first page: if an older racing packet exists,
 * supersede the one just inserted and attach the page to the oldest racer.
 * Null means "keep the inserted packet" (no older racer, or somebody already
 * attached a page to ours, so it is no longer ours alone to supersede);
 * 'retry' means ours is superseded but the oldest moved on, so choose again.
 */
async function convergeOnOlderPacket(
  ports: StatePorts,
  i: { patientId: string; mediaId: string },
  inserted: DischargePhotoPacket,
  question: string | null
): Promise<AttachPhotoPageResult | 'retry' | null> {
  const nowMs = ports.now().getTime();
  const relisted = await ports.packets.listForPatient(i.patientId, { limit: PACKET_LOOKBACK });
  let oldest: DischargePhotoPacket | null = null;
  for (const p of relisted) {
    if (p.id === inserted.id || !RACING_STATUSES.has(p.status)) continue;
    if (p.reviewStatus === 'rejected') continue;
    if (nowMs - (ms(p.createdAt) ?? 0) > RACING_PACKET_WINDOW_MS) continue;
    if (!isOlder(p, inserted)) continue;
    if (!oldest || isOlder(p, oldest)) oldest = p;
  }
  if (!oldest) return null;

  // Supersede ours only while it is still exactly as inserted (no page of a
  // third racer landed on it); otherwise keep it and attach our page there.
  const at = ports.now();
  const superseded = await ports.packets.updatePacketCas(
    inserted.id,
    inserted.version,
    { status: 'superseded', pageCount: 0 },
    event(at, 'superseded', 'system', inserted.status, 'superseded')
  );
  if (!superseded) return null;
  logTransition(superseded, inserted.status, 'superseded');

  let target: DischargePhotoPacket | null = oldest;
  for (let attempt = 0; attempt < ATTACH_CAS_ATTEMPTS && target; attempt += 1) {
    const attached = await attachToExisting(ports, i.mediaId, target, question, ports.now());
    if (attached && attached.ok) {
      logger.info('Discharge photo racing page converged', {
        callflowEvent: 'discharge_photos.page_converged',
        packetId: attached.packet.id,
        supersededPacketId: inserted.id,
        patientId: i.patientId,
        mediaId: i.mediaId,
      });
      return attached;
    }
    if (attached && !attached.ok) break; // the oldest can no longer take a page
    target = await ports.packets.findById(target.id);
  }
  // The oldest moved on: fall back to the normal choice (the caller's loop).
  return 'retry';
}

// ============================================================================
// Builds
// ============================================================================

async function transition(
  ports: StatePorts,
  packetId: string,
  expectedVersion: number | null,
  to: PacketStatus,
  code: PacketEventCode,
  by: string,
  extra: Partial<DischargePhotoPacket> = {}
): Promise<TransitionResult> {
  const packet = await ports.packets.findById(packetId);
  if (!packet) return { ok: false, reason: 'not_found' };
  const version = expectedVersion ?? packet.version;
  if (packet.version !== version) return { ok: false, reason: 'stale' };
  if (!canTransition(packet.status, to)) return { ok: false, reason: 'illegal_transition' };
  const now = ports.now();
  const updated = await ports.packets.updatePacketCas(
    packet.id,
    version,
    { ...extra, status: to },
    event(now, code, by, packet.status, to)
  );
  if (!updated) return { ok: false, reason: 'stale' };
  logTransition(updated, packet.status, code);
  return { ok: true, packet: updated };
}

/**
 * `collecting` -> `reading`. The same update stamps build_started_at and clears
 * the follow-up and live-notice claims, so every rebuild gets a fresh
 * follow-up and a fresh notice.
 */
export async function beginPacketBuild(
  packetId: string,
  expectedVersion: number,
  partial?: Partial<DischargePhotoPorts>
): Promise<TransitionResult> {
  try {
    const ports = await getPorts(partial);
    return await transition(ports, packetId, expectedVersion, 'reading', 'build_started', 'worker', {
      buildStartedAt: ports.now(),
      followupClaimedAt: null,
      followupStatus: null,
      liveNoticeSessionId: null,
      liveNoticeClaimedAt: null,
      liveNoticeSpokenAt: null,
    });
  } catch (err) {
    logFailure('beginPacketBuild', err, { packetId });
    return { ok: false, reason: 'error' };
  }
}

const BUILT_CODE: Record<BuildOutcome['status'], PacketEventCode> = {
  ready: 'built_ready',
  needs_retake: 'built_needs_retake',
  held: 'built_held',
  failed: 'built_failed',
};

/**
 * `reading` -> the outcome's status, with the facts and bookkeeping. When the
 * packet becomes `ready`, every older non-terminal packet of the patient is
 * superseded, each by its own compare-and-set (a lost race there is skipped).
 */
export async function finishPacketBuild(
  packetId: string,
  expectedVersion: number,
  outcome: BuildOutcome,
  partial?: Partial<DischargePhotoPorts>
): Promise<TransitionResult> {
  try {
    const ports = await getPorts(partial);
    const now = ports.now();
    const current = await ports.packets.findById(packetId);
    const result = await transition(ports, packetId, expectedVersion, outcome.status, BUILT_CODE[outcome.status], 'worker', {
      facts: outcome.facts ?? null,
      factsBuiltAt: now,
      identityCheck: outcome.identityCheck ?? null,
      conflictsCount: Math.max(0, Math.trunc(outcome.conflictsCount || 0)),
      qualityIssues: [...(outcome.qualityIssues ?? [])],
      lastBuildOutcome: outcome.reason ?? outcome.status,
      buildCount: (current?.buildCount ?? 0) + 1,
    });
    if (result.ok && result.packet.status === 'ready') {
      await supersedeOlder(ports, result.packet);
    }
    return result;
  } catch (err) {
    logFailure('finishPacketBuild', err, { packetId });
    return { ok: false, reason: 'error' };
  }
}

async function supersedeOlder(ports: StatePorts, ready: DischargePhotoPacket): Promise<void> {
  const packets = await ports.packets.listForPatient(ready.patientId, { limit: PACKET_LOOKBACK });
  const readyCreated = ms(ready.createdAt) ?? 0;
  for (const p of packets) {
    if (p.id === ready.id) continue;
    if ((ms(p.createdAt) ?? 0) > readyCreated) continue; // newer than the ready packet
    if (isTerminalStatus(p.status) || !canTransition(p.status, 'superseded')) continue;
    try {
      const updated = await ports.packets.updatePacketCas(
        p.id,
        p.version,
        { status: 'superseded' },
        event(ports.now(), 'superseded', 'worker', p.status, 'superseded')
      );
      if (updated) logTransition(updated, p.status, 'superseded');
    } catch (err) {
      logFailure('supersede', err, { packetId: p.id });
    }
  }
}

/** `reading` packets whose build started more than 3 minutes ago go back to `collecting`. */
export async function resetStaleBuilds(partial?: Partial<DischargePhotoPorts>): Promise<number> {
  try {
    const ports = await getPorts(partial);
    const stale = await ports.packets.listStaleBuilds(ports.now(), BUILD_STALE_MS);
    let reset = 0;
    for (const p of stale) {
      const r = await transition(ports, p.id, p.version, 'collecting', 'build_stale_reset', 'worker');
      if (r.ok) reset += 1;
    }
    return reset;
  } catch (err) {
    logFailure('resetStaleBuilds', err, {});
    return 0;
  }
}

/** `requested` older than 24 h and `needs_retake` older than 72 h become `expired`. */
export async function expireStalePackets(partial?: Partial<DischargePhotoPorts>): Promise<number> {
  try {
    const ports = await getPorts(partial);
    const due = await ports.packets.listExpirable(ports.now());
    let expired = 0;
    for (const p of due) {
      const r = await transition(ports, p.id, p.version, 'expired', 'expired', 'worker');
      if (r.ok) expired += 1;
    }
    return expired;
  } catch (err) {
    logFailure('expireStalePackets', err, {});
    return 0;
  }
}

// ============================================================================
// Claims and bookkeeping (never change `version`)
// ============================================================================

/** At most one acknowledgement text per packet every 2 minutes. */
export async function claimAck(packetId: string, partial?: Partial<DischargePhotoPorts>): Promise<boolean> {
  try {
    const ports = await getPorts(partial);
    const now = ports.now();
    return await ports.packets.claimAckCas(packetId, now, ACK_THROTTLE_MS, event(now, 'ack_sent', 'system'));
  } catch (err) {
    logFailure('claimAck', err, { packetId });
    return false;
  }
}

/**
 * `opts.requireNoLiveClaim`: the worker's deferred / fallback text claims only
 * while no call has claimed or spoken the notice. `liveClaimAbandonedBefore`
 * lets a claim older than that (left by a crashed process) stop blocking.
 */
export async function claimFollowup(
  packetId: string,
  statusVersion: number,
  partial?: Partial<DischargePhotoPorts>,
  opts?: { requireNoLiveClaim?: boolean; liveClaimAbandonedBefore?: Date }
): Promise<boolean> {
  try {
    const ports = await getPorts(partial);
    if (opts?.requireNoLiveClaim) {
      return await ports.packets.claimFollowupCas(packetId, statusVersion, ports.now(), {
        requireNoLiveClaim: true,
        liveClaimAbandonedBefore: opts.liveClaimAbandonedBefore,
      });
    }
    return await ports.packets.claimFollowupCas(packetId, statusVersion, ports.now());
  } catch (err) {
    logFailure('claimFollowup', err, { packetId, statusVersion });
    return false;
  }
}

const FOLLOWUP_CODE: Record<FollowupStatus, PacketEventCode> = {
  sent: 'followup_sent',
  waiting: 'followup_waiting',
  deferred_live_call: 'followup_deferred_live_call',
  not_needed: 'followup_not_needed',
  skipped_late: 'followup_skipped',
  skipped_opt_out: 'followup_skipped',
  blocked: 'followup_skipped',
  failed: 'followup_skipped',
  // Only markLiveNoticeSpoken sets this in practice; recorded as the spoken notice.
  delivered_on_call: 'live_notice_spoken',
};

/**
 * Record what happened to the follow-up of the build at `statusVersion`.
 * False when the packet has moved on to another version.
 */
export async function setFollowupResult(
  packetId: string,
  statusVersion: number,
  r: { status: FollowupStatus; text?: string; factCount?: number; answeredQuestion?: boolean },
  partial?: Partial<DischargePhotoPorts>
): Promise<boolean> {
  try {
    const ports = await getPorts(partial);
    const now = ports.now();
    const patch: Parameters<StatePorts['packets']['setFollowupResultCas']>[2] = { followupStatus: r.status };
    if (r.status === 'sent') {
      patch.lastFollowupText = r.text ?? null;
      patch.lastFollowupAt = now;
      if (typeof r.factCount === 'number') patch.followupFactCount = r.factCount;
      if (r.answeredQuestion) patch.questionAnsweredAt = now;
    }
    const ok = await ports.packets.setFollowupResultCas(
      packetId,
      statusVersion,
      patch,
      event(now, FOLLOWUP_CODE[r.status], 'worker', undefined, r.status)
    );
    logger.info('Discharge photo follow-up recorded', {
      callflowEvent: 'discharge_photos.followup_result',
      packetId,
      statusVersion,
      followupStatus: r.status,
      applied: ok,
    });
    return ok;
  } catch (err) {
    logFailure('setFollowupResult', err, { packetId, statusVersion });
    return false;
  }
}

export async function releaseFollowup(
  packetId: string,
  statusVersion: number,
  partial?: Partial<DischargePhotoPorts>
): Promise<void> {
  try {
    const ports = await getPorts(partial);
    await ports.packets.releaseFollowupClaim(packetId, statusVersion);
  } catch (err) {
    logFailure('releaseFollowup', err, { packetId, statusVersion });
  }
}

export async function claimLiveNotice(
  packetId: string,
  sessionId: string,
  statusVersion: number,
  partial?: Partial<DischargePhotoPorts>
): Promise<boolean> {
  try {
    const ports = await getPorts(partial);
    const now = ports.now();
    return await ports.packets.claimLiveNoticeCas(
      packetId,
      sessionId,
      statusVersion,
      now,
      LIVE_NOTICE_CLAIM_STALE_MS,
      event(now, 'live_notice_claimed', sessionId)
    );
  } catch (err) {
    logFailure('claimLiveNotice', err, { packetId, sessionId, statusVersion });
    return false;
  }
}

/**
 * Also sets followup_status = 'delivered_on_call', so the same news is not
 * texted later. The event carries the packet status the notice was spoken
 * for (`from`), and a notice spoken for a `ready` packet records the usable
 * fact count as followup_fact_count: a rebuild after more pages compares
 * against what the call already delivered (plan 3.5 step 4.4).
 */
export async function markLiveNoticeSpoken(
  packetId: string,
  sessionId: string,
  partial?: Partial<DischargePhotoPorts>
): Promise<void> {
  try {
    const ports = await getPorts(partial);
    const now = ports.now();
    const packet = await ports.packets.findById(packetId);
    const from = packet?.status;
    const factCount = packet && packet.status === 'ready' ? usableFacts(packet).length : undefined;
    await ports.packets.markLiveNoticeSpokenCas(
      packetId,
      sessionId,
      now,
      event(now, 'live_notice_spoken', sessionId, from, 'delivered_on_call'),
      factCount
    );
  } catch (err) {
    logFailure('markLiveNoticeSpoken', err, { packetId, sessionId });
  }
}

export async function releaseLiveNotice(
  packetId: string,
  sessionId: string,
  partial?: Partial<DischargePhotoPorts>
): Promise<void> {
  try {
    const ports = await getPorts(partial);
    await ports.packets.releaseLiveNoticeCas(packetId, sessionId, event(ports.now(), 'live_notice_released', sessionId));
  } catch (err) {
    logFailure('releaseLiveNotice', err, { packetId, sessionId });
  }
}

export async function setCareTeamItem(
  packetId: string,
  itemId: string,
  partial?: Partial<DischargePhotoPorts>
): Promise<void> {
  try {
    const ports = await getPorts(partial);
    await ports.packets.setCareTeamItemId(packetId, itemId, event(ports.now(), 'care_team_item', 'system'));
  } catch (err) {
    logFailure('setCareTeamItem', err, { packetId });
  }
}

// ============================================================================
// Care-team review
// ============================================================================

/**
 * Validate and normalize care-team corrected facts through
 * `factsFromCorrectionLines`: 1 to 80 entries, a known section and 1 to 300
 * characters each; every entry verified, not suspicious, no conflict, source
 * care_team. A medication's directive comes from its text suffix ("(new)",
 * "(keep taking)", "(changed)", "(stop taking)"); an explicit directive other
 * than 'unknown' on the input entry wins over it.
 */
function normalizeCorrection(
  input: DischargePhotoFacts | null | undefined,
  now: Date
): { ok: true; facts: DischargePhotoFacts } | { ok: false } {
  if (!input || typeof input !== 'object' || !Array.isArray(input.facts)) return { ok: false };
  const lines = input.facts.map((f) => ({ section: f?.section, text: f?.text })) as Array<{
    section: DischargePhotoFacts['facts'][number]['section'];
    text: string;
  }>;
  const built = factsFromCorrectionLines(lines, now);
  if (!built.ok) return { ok: false };
  const directives = new Map<string, NonNullable<DischargePhotoFacts['facts'][number]['directive']>>();
  for (const f of input.facts) {
    if (f?.section === 'medication' && f.directive && f.directive !== 'unknown' && typeof f.text === 'string') {
      directives.set(photoFactId(f.section, splitDirectiveSuffix(f.text).text), f.directive);
    }
  }
  const facts = built.facts.facts.map((f) => {
    const directive = directives.get(f.id);
    return directive ? { ...f, directive } : f;
  });
  return {
    ok: true,
    facts: {
      ...built.facts,
      language: input.language === 'en' || input.language === 'es' ? input.language : built.facts.language,
      facts,
    },
  };
}

export async function reviewPacket(
  i: {
    packetId: string;
    decision: 'reviewed' | 'corrected' | 'rejected';
    reviewer: { userId: string | null; name: string };
    note?: string | null;
    correctedFacts?: DischargePhotoFacts | null;
  },
  partial?: Partial<DischargePhotoPorts>
): Promise<ReviewPacketResult> {
  try {
    const ports = await getPorts(partial);
    const now = ports.now();
    const packet = await ports.packets.findById(i.packetId);
    if (!packet) return { ok: false, error: 'not_found' };
    if (!canReview(packet.reviewStatus, i.decision)) {
      return { ok: false, error: 'illegal_transition', from: packet.reviewStatus };
    }
    const note = capText(i.note, REVIEW_NOTE_MAX_CHARS);
    if (i.decision === 'rejected' && !note) return { ok: false, error: 'reason_required' };

    const patch: Partial<DischargePhotoPacket> = {
      reviewStatus: i.decision,
      reviewedByUserId: i.reviewer.userId,
      reviewedByName: capText(i.reviewer.name, REVIEWER_NAME_MAX_CHARS) ?? 'Care team',
      reviewedAt: now,
      reviewNote: note,
    };
    if (i.decision === 'corrected') {
      const normalized = normalizeCorrection(i.correctedFacts, now);
      if (!normalized.ok) return { ok: false, error: 'invalid_correction' };
      patch.correctedFacts = normalized.facts;
    }

    // A review can also release the packet to `ready` (plan 3.4 review rules).
    let statusCode: PacketEventCode | null = null;
    if (packet.status === 'held' && (i.decision === 'reviewed' || i.decision === 'corrected')) {
      statusCode = 'identity_override';
    } else if (i.decision === 'corrected' && (packet.status === 'needs_retake' || packet.status === 'failed')) {
      statusCode = 'corrected_by_care_team';
    }
    if (statusCode && canTransition(packet.status, 'ready')) patch.status = 'ready';
    else statusCode = null;

    const reviewed = await ports.packets.updatePacketCas(
      packet.id,
      packet.version,
      patch,
      event(now, i.decision, 'care_team', packet.reviewStatus, i.decision)
    );
    if (!reviewed) return { ok: false, error: 'conflict' };
    logTransition(reviewed, packet.status, i.decision);

    if (!statusCode) return { ok: true, packet: reviewed };
    // The status release is its own event (a second compare-and-set on the new
    // version). When the patient's question is still waiting, the release also
    // queues the answer: followup_status 'waiting' with no claim and no spoken
    // notice, so the worker's deferred step sends it under the outreach-hold
    // and send-window rules (or a live call speaks it).
    const questionWaiting = !!(packet.pendingQuestion || packet.questionTopic) && !packet.questionAnsweredAt;
    const releasePatch: Partial<DischargePhotoPacket> = questionWaiting
      ? {
          followupStatus: 'waiting',
          followupClaimedAt: null,
          liveNoticeSessionId: null,
          liveNoticeClaimedAt: null,
          liveNoticeSpokenAt: null,
        }
      : {};
    const released = await ports.packets.updatePacketCas(
      reviewed.id,
      reviewed.version,
      releasePatch,
      event(now, statusCode, 'care_team', packet.status, 'ready')
    );
    if (released) {
      logTransition(released, packet.status, statusCode);
      return { ok: true, packet: released };
    }
    return { ok: true, packet: reviewed };
  } catch (err) {
    logFailure('reviewPacket', err, { packetId: i.packetId });
    return { ok: false, error: 'conflict' };
  }
}
