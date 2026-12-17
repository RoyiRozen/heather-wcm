/**
 * FEATURE_DISCHARGE_PHOTOS: every port of DischargePhotoPorts, in memory, for
 * tests and the simulation (plan 3.0). NEVER imported by production code.
 *
 * - A fixed clock (`now()` returns a new Date each call) with `advance(ms)`.
 * - Deterministic ids: pkt-0001, med-0001, item-0001, pat-0001, aud-0001.
 * - The packet and media fakes apply the same compare-and-set conditions as
 *   the real repositories' SQL (plan section 4, Agent A brief). Reads return
 *   copies (structuredClone), so callers can never mutate a table row.
 * - Claim and bookkeeping writes never change `version` or `updated_at`.
 * - Everything sent, emitted, created or asked of a model is recorded
 *   (`notified` holds the notifications, since `notifications` is the port).
 *
 * Repositories are type-only imports here; nothing touches a database, Twilio
 * or a model.
 */
import { createHash } from 'node:crypto';
import type {
  FollowupResultPatch,
  ImageViewAuditInput,
  PacketPatch,
  ReviewQueueFilter,
} from '../../../storage/src/repositories/discharge-photo-repository';
import type {
  DischargePhotoReadQuality,
  MessageMedia,
  MessageMediaExtractionStatus,
  MessageMediaKind,
  NewMessageMedia,
  Patient,
} from '../../../storage/src/schema';
import type {
  ChartSnapshot,
  DischargePhotoPacket,
  DischargePhotoPorts,
  DischargePhotoUpdateEvent,
  DischargeSummaryParsed,
  MediaPorts,
  NewDischargePhotoPacket,
  PacketEvent,
  PacketPorts,
  PageRead,
} from './types';

const HOUR_MS = 60 * 60 * 1000;
/** Mirrors FOLLOWUP_STATUSES_THAT_END_LIVE_NOTICE in the repository (type-only import there). */
const FOLLOWUP_STATUSES_THAT_END_LIVE_NOTICE = ['sent', 'skipped_opt_out', 'blocked', 'skipped_late'] as const;
const DEFAULT_START = '2026-10-14T14:00:00.000Z';
const DEFAULT_TIME_ZONE = 'America/New_York';

/** JPEG magic bytes + a fixed tail, so a sniffer reads it as a JPEG. */
export const MEMORY_MEDIA_BYTES: Buffer = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x4d, 0x45, 0x4d, 0x4f, 0x52, 0x59, 0xff, 0xd9,
]);

type ChatInput = Parameters<DischargePhotoPorts['chat']>[0];
type ChatResult = Awaited<ReturnType<DischargePhotoPorts['chat']>>;
type ExtractResult = Awaited<ReturnType<DischargePhotoPorts['extract']>>;
type FetchResult = Awaited<ReturnType<DischargePhotoPorts['fetchMedia']>>;
type SmsInput = Parameters<DischargePhotoPorts['sms']['send']>[0];
type SmsResult = Awaited<ReturnType<DischargePhotoPorts['sms']['send']>>;
type DemoGuardInput = Parameters<DischargePhotoPorts['demoGuard']>[0];
type ReadPageImage = Parameters<DischargePhotoPorts['readPage']>[0];
type ReadPageOpts = Parameters<DischargePhotoPorts['readPage']>[1];
type ImageInput = { buffer: Buffer; contentType: string };

export interface MemoryPendingItem {
  id: string;
  patientId: string;
  description: string;
  open: boolean;
  createdAt: Date;
}

export interface MemoryMessage {
  patientId: string;
  content: string;
  at: Date;
  direction: 'inbound' | 'outbound';
}

export interface MemoryAudit extends ImageViewAuditInput {
  id: string;
  viewedAt: Date;
}

export interface MemoryPortsSeed {
  now?: Date | string;
}

export type MemoryPorts = DischargePhotoPorts & {
  /** The clock in ms (read-only view); use advance() to move it. */
  readonly clockMs: number;
  advance(ms: number): void;
  setNow(at: Date | string): void;

  tables: {
    readonly packets: DischargePhotoPacket[];
    readonly media: MessageMedia[];
    readonly audits: MemoryAudit[];
    readonly patients: Map<string, Patient>;
    readonly messages: MemoryMessage[];
  };
  sent: Array<{ input: SmsInput; result: SmsResult }>;
  outbound: Array<{ patientId: string; content: string; at: Date }>;
  items: MemoryPendingItem[];
  /** Every notifications.create input (`notifications` is the port itself). */
  notified: Array<{ title: string; body: string; link: string; payload: Record<string, unknown> }>;
  emitted: DischargePhotoUpdateEvent[];
  kicks: Array<{ patientId: string; delayMs: number | undefined }>;
  chatCalls: ChatInput[];
  extractCalls: string[];
  readPageCalls: Array<{ image: ReadPageImage; opts: ReadPageOpts }>;
  fetchCalls: string[];
  liveDeliveries: Array<{ patientId: string; result: number }>;
  demoGuardCalls: DemoGuardInput[];

  addPatient(patient?: Partial<Patient>): Patient;
  setOrgSlug(orgId: string, slug: string | null): void;
  setOrgSlugError(orgId: string, on?: boolean): void;
  setTimeZone(patientId: string, tz: string): void;
  setChart(patientId: string, chart: ChartSnapshot): void;
  /**
   * The patient's live call. `lane` (default true) mirrors
   * streaming_sessions.discharge_photos_lane: findActiveForPatient only
   * returns a call whose discharge-photo lane is on.
   */
  setActiveSession(patientId: string, sessionId: string | null, opts?: { lane?: boolean }): void;
  setOutreachHold(on: boolean): void;
  setDemoGuard(guard: boolean | ((i: DemoGuardInput) => boolean | Promise<boolean>)): void;
  setSmsResult(result: SmsResult | ((i: SmsInput) => SmsResult | Promise<SmsResult>)): void;
  scriptChat(fn: (i: ChatInput) => ChatResult | Promise<ChatResult>): void;
  scriptExtract(fn: (rawText: string) => ExtractResult | Promise<ExtractResult>): void;
  scriptReadPage(fn: (image: ReadPageImage, opts: ReadPageOpts) => PageRead | Promise<PageRead>): void;
  setFetchMedia(fn: (url: string) => FetchResult | Promise<FetchResult>): void;
  setPrepareImage(fn: (i: ImageInput) => ImageInput | Promise<ImageInput>): void;
  setLiveDelivery(fn: (patientId: string) => number): void;
  addMessage(m: { patientId: string; content: string; at?: Date; direction?: 'inbound' | 'outbound' }): void;
  closeItem(itemId: string): void;
};

function emptyChart(): ChartSnapshot {
  return { medications: [], followUps: [], dischargeDate: null, mrn: null };
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function pad(n: number): string {
  return String(n).padStart(4, '0');
}

function clone<T>(v: T): T {
  return structuredClone(v);
}

function time(d: Date | null | undefined): number | null {
  return d ? d.getTime() : null;
}

/** Assign only the keys whose value is not undefined (what drizzle's .set() does). */
function assignDefined<T extends object>(target: T, patch: Partial<T>): void {
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) (target as Record<string, unknown>)[k] = v;
  }
}

export function createMemoryPorts(seed: MemoryPortsSeed = {}): MemoryPorts {
  let clock = seed.now ? new Date(seed.now).getTime() : Date.parse(DEFAULT_START);
  const now = (): Date => new Date(clock);

  const counters = { pkt: 0, med: 0, item: 0, pat: 0, aud: 0 };
  const nextId = (kind: keyof typeof counters, prefix: string): string => {
    counters[kind] += 1;
    return `${prefix}-${pad(counters[kind])}`;
  };

  // ------------------------------------------------------------------ tables
  const packetRows: DischargePhotoPacket[] = [];
  const mediaRows: MessageMedia[] = [];
  const audits: MemoryAudit[] = [];
  const patients = new Map<string, Patient>();
  const messages: MemoryMessage[] = [];

  // ----------------------------------------------------------- script state
  const orgSlugs = new Map<string, string | null>();
  const orgSlugErrors = new Set<string>();
  const timeZones = new Map<string, string>();
  const charts = new Map<string, ChartSnapshot>();
  const activeSessions = new Map<string, { id: string; lane: boolean }>();
  let outreachHold = false;
  let demoGuard: boolean | ((i: DemoGuardInput) => boolean | Promise<boolean>) = true;
  let smsResult: SmsResult | ((i: SmsInput) => SmsResult | Promise<SmsResult>) = 'sent';
  let chatFn: ((i: ChatInput) => ChatResult | Promise<ChatResult>) | null = null;
  let extractFn: ((rawText: string) => ExtractResult | Promise<ExtractResult>) | null = null;
  let readPageFn: ((image: ReadPageImage, opts: ReadPageOpts) => PageRead | Promise<PageRead>) | null = null;
  let fetchFn: (url: string) => FetchResult | Promise<FetchResult> = () => ({
    buffer: Buffer.from(MEMORY_MEDIA_BYTES),
    contentType: 'image/jpeg',
    byteSize: MEMORY_MEDIA_BYTES.length,
    sha256: sha256(MEMORY_MEDIA_BYTES),
  });
  let prepareFn: (i: ImageInput) => ImageInput | Promise<ImageInput> = (i) => i;
  let liveDeliveryFn: (patientId: string) => number = () => 0;

  // --------------------------------------------------------------- records
  const sent: MemoryPorts['sent'] = [];
  const outbound: MemoryPorts['outbound'] = [];
  const items: MemoryPendingItem[] = [];
  const notified: MemoryPorts['notified'] = [];
  const emitted: DischargePhotoUpdateEvent[] = [];
  const kicks: MemoryPorts['kicks'] = [];
  const chatCalls: ChatInput[] = [];
  const extractCalls: string[] = [];
  const readPageCalls: MemoryPorts['readPageCalls'] = [];
  const fetchCalls: string[] = [];
  const liveDeliveries: MemoryPorts['liveDeliveries'] = [];
  const demoGuardCalls: DemoGuardInput[] = [];

  // ------------------------------------------------------------- helpers
  const packetRow = (id: string): DischargePhotoPacket | undefined => packetRows.find((p) => p.id === id);
  const mediaRow = (id: string): MessageMedia | undefined => mediaRows.find((m) => m.id === id);
  const appendEvent = (p: DischargePhotoPacket, event: PacketEvent | undefined): void => {
    if (event) p.events = [...p.events, clone(event)];
  };
  /** Newest first by createdAt, ties broken by later insertion first. */
  const newestFirst = (rows: DischargePhotoPacket[]): DischargePhotoPacket[] =>
    rows
      .map((p) => ({ p, i: packetRows.indexOf(p) }))
      .sort((a, b) => b.p.createdAt.getTime() - a.p.createdAt.getTime() || b.i - a.i)
      .map(({ p }) => clone(p));
  const mediaOldestFirst = (rows: MessageMedia[]): MessageMedia[] =>
    rows
      .map((m) => ({ m, i: mediaRows.indexOf(m) }))
      .sort((a, b) => a.m.createdAt.getTime() - b.m.createdAt.getTime() || a.i - b.i)
      .map(({ m }) => m);
  const mediaNewestFirst = (rows: MessageMedia[]): MessageMedia[] => mediaOldestFirst(rows).reverse();
  /** claimPageForReading / listPendingPages WHERE clause. */
  const isClaimablePage = (m: MessageMedia, nowAt: Date, staleMs: number): boolean =>
    m.extractionStatus === 'pending' &&
    m.packetId !== null &&
    m.kind === 'discharge_document' &&
    m.readAttempts < 3 &&
    (m.readClaimedAt === null || m.readClaimedAt.getTime() < nowAt.getTime() - staleMs);

  // ============================================================ packets
  const insertPacketImpl = async (row: NewDischargePhotoPacket, event?: PacketEvent): Promise<DischargePhotoPacket> => {
    const at = now();
    const full: DischargePhotoPacket = {
      id: row.id ?? nextId('pkt', 'pkt'),
      patientId: row.patientId,
      organizationId: row.organizationId ?? null,
      status: row.status ?? 'requested',
      version: row.version ?? 0,
      requestedAt: row.requestedAt ?? null,
      requestedChannel: row.requestedChannel ?? null,
      requestedSessionId: row.requestedSessionId ?? null,
      requestedTranscriptId: row.requestedTranscriptId ?? null,
      pendingQuestion: row.pendingQuestion ?? null,
      questionTopic: row.questionTopic ?? null,
      questionAnsweredAt: row.questionAnsweredAt ?? null,
      firstPageAt: row.firstPageAt ?? null,
      lastPageAt: row.lastPageAt ?? null,
      pageCount: row.pageCount ?? 0,
      buildCount: row.buildCount ?? 0,
      buildStartedAt: row.buildStartedAt ?? null,
      lastBuildOutcome: row.lastBuildOutcome ?? null,
      facts: row.facts ?? null,
      factsBuiltAt: row.factsBuiltAt ?? null,
      identityCheck: row.identityCheck ?? null,
      conflictsCount: row.conflictsCount ?? 0,
      qualityIssues: row.qualityIssues ?? [],
      lastAckAt: row.lastAckAt ?? null,
      followupClaimedAt: row.followupClaimedAt ?? null,
      followupStatus: row.followupStatus ?? null,
      followupFactCount: row.followupFactCount ?? null,
      lastFollowupText: row.lastFollowupText ?? null,
      lastFollowupAt: row.lastFollowupAt ?? null,
      liveNoticeSessionId: row.liveNoticeSessionId ?? null,
      liveNoticeClaimedAt: row.liveNoticeClaimedAt ?? null,
      liveNoticeSpokenAt: row.liveNoticeSpokenAt ?? null,
      careTeamItemId: row.careTeamItemId ?? null,
      reviewStatus: row.reviewStatus ?? 'unreviewed',
      reviewedByUserId: row.reviewedByUserId ?? null,
      reviewedByName: row.reviewedByName ?? null,
      reviewedAt: row.reviewedAt ?? null,
      reviewNote: row.reviewNote ?? null,
      correctedFacts: row.correctedFacts ?? null,
      events: [...(row.events ?? [])],
      createdAt: row.createdAt ?? at,
      updatedAt: row.updatedAt ?? at,
    };
    const stored = clone(full);
    appendEvent(stored, event);
    packetRows.push(stored);
    return clone(stored);
  };

  const packets: PacketPorts = {
    async findById(id) {
      const p = packetRow(id);
      return p ? clone(p) : null;
    },
    async listForPatient(patientId, opts) {
      return newestFirst(packetRows.filter((p) => p.patientId === patientId)).slice(0, opts.limit);
    },
    async listRecentForPatient(patientId, since) {
      return newestFirst(packetRows.filter((p) => p.patientId === patientId && p.createdAt.getTime() >= since.getTime()));
    },
    async listBuildable(opts) {
      const cutoff = opts.now.getTime() - opts.minSettleMs;
      const rows = packetRows.filter(
        (p) =>
          p.status === 'collecting' &&
          p.lastPageAt !== null &&
          p.lastPageAt.getTime() <= cutoff &&
          !mediaRows.some((m) => m.packetId === p.id && m.extractionStatus === 'pending')
      );
      return rows
        .slice()
        .sort((a, b) => (time(a.lastPageAt) ?? 0) - (time(b.lastPageAt) ?? 0))
        .slice(0, opts.limit)
        .map(clone);
    },
    async listStaleBuilds(nowAt, staleMs) {
      const cutoff = nowAt.getTime() - staleMs;
      return packetRows
        .filter((p) => p.status === 'reading' && p.buildStartedAt !== null && p.buildStartedAt.getTime() < cutoff)
        .map(clone);
    },
    async listExpirable(nowAt) {
      const n = nowAt.getTime();
      return packetRows
        .filter(
          (p) =>
            (p.status === 'requested' && p.requestedAt !== null && p.requestedAt.getTime() < n - 24 * HOUR_MS) ||
            (p.status === 'needs_retake' && p.lastPageAt !== null && p.lastPageAt.getTime() < n - 72 * HOUR_MS)
        )
        .map(clone);
    },
    async listDeferredFollowups(_nowAt, limit) {
      return packetRows
        .filter(
          (p) =>
            (p.status === 'ready' || p.status === 'needs_retake' || p.status === 'held' || p.status === 'failed') &&
            (p.followupStatus === 'deferred_live_call' || p.followupStatus === 'waiting') &&
            p.followupClaimedAt === null &&
            p.liveNoticeSpokenAt === null
        )
        .slice()
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, limit)
        .map(clone);
    },
    async listReviewQueue(opts: { orgIds: string[] | null; since: Date; limit: number; filter: ReviewQueueFilter }) {
      const rows = packetRows.filter((p) => {
        if (opts.orgIds !== null && (p.organizationId === null || !opts.orgIds.includes(p.organizationId))) return false;
        if (p.createdAt.getTime() < opts.since.getTime()) return false;
        if (opts.filter === 'to_review') {
          return p.reviewStatus === 'unreviewed' && (p.status === 'ready' || p.status === 'held' || p.status === 'failed');
        }
        return true;
      });
      return newestFirst(rows).slice(0, opts.limit);
    },
    async countRecentForPatient(patientId, since) {
      const recent = packetRows.filter((p) => p.patientId === patientId && p.createdAt.getTime() >= since.getTime());
      const ids = new Set(recent.map((p) => p.id));
      const pages = mediaRows.filter((m) => m.packetId !== null && ids.has(m.packetId)).length;
      return { packets: recent.length, pages };
    },
    async recordImageView(input) {
      audits.push({ ...input, id: nextId('aud', 'aud'), viewedAt: now() });
    },

    // ------------------------------------------------- writes
    insertPacket: insertPacketImpl,
    async updatePacketCas(id: string, expectedVersion: number, patch: PacketPatch, event?: PacketEvent) {
      const p = packetRow(id);
      if (!p || p.version !== expectedVersion) return null;
      assignDefined(p, clone(patch) as Partial<DischargePhotoPacket>);
      p.version += 1;
      p.updatedAt = now();
      appendEvent(p, event);
      return clone(p);
    },
    async claimAckCas(id, at, throttleMs, event) {
      const p = packetRow(id);
      if (!p) return false;
      if (p.lastAckAt !== null && !(p.lastAckAt.getTime() < at.getTime() - throttleMs)) return false;
      p.lastAckAt = new Date(at.getTime());
      appendEvent(p, event);
      return true;
    },
    async claimFollowupCas(id, version, at, opts) {
      const p = packetRow(id);
      if (!p || p.version !== version || p.followupClaimedAt !== null) return false;
      if (opts?.requireNoLiveClaim) {
        if (p.liveNoticeSpokenAt !== null) return false;
        const abandoned =
          opts.liveClaimAbandonedBefore !== undefined &&
          p.liveNoticeClaimedAt !== null &&
          p.liveNoticeClaimedAt.getTime() < opts.liveClaimAbandonedBefore.getTime();
        if (p.liveNoticeClaimedAt !== null && !abandoned) return false;
      }
      p.followupClaimedAt = new Date(at.getTime());
      return true;
    },
    async releaseFollowupClaim(id, version) {
      const p = packetRow(id);
      if (!p || p.version !== version) return false;
      p.followupClaimedAt = null;
      return true;
    },
    async setFollowupResultCas(id: string, version: number, patch: FollowupResultPatch, event?: PacketEvent) {
      const p = packetRow(id);
      if (!p || p.version !== version) return false;
      const allowed: FollowupResultPatch = {
        followupStatus: patch.followupStatus,
        lastFollowupText: patch.lastFollowupText,
        lastFollowupAt: patch.lastFollowupAt,
        followupFactCount: patch.followupFactCount,
        questionAnsweredAt: patch.questionAnsweredAt,
      };
      assignDefined(p, clone(allowed) as Partial<DischargePhotoPacket>);
      appendEvent(p, event);
      return true;
    },
    async claimLiveNoticeCas(id, sessionId, version, at, staleMs, event) {
      const p = packetRow(id);
      if (!p || p.version !== version || p.liveNoticeSpokenAt !== null) return false;
      // Mirrors the repository: no notice once a text is claimed or went out.
      if (p.followupClaimedAt !== null) return false;
      if (p.followupStatus !== null && (FOLLOWUP_STATUSES_THAT_END_LIVE_NOTICE as readonly string[]).includes(p.followupStatus)) {
        return false;
      }
      const free =
        p.liveNoticeSessionId === null ||
        p.liveNoticeSessionId === sessionId ||
        (p.liveNoticeClaimedAt !== null && p.liveNoticeClaimedAt.getTime() < at.getTime() - staleMs);
      if (!free) return false;
      p.liveNoticeSessionId = sessionId;
      p.liveNoticeClaimedAt = new Date(at.getTime());
      appendEvent(p, event);
      return true;
    },
    async markLiveNoticeSpokenCas(id, sessionId, at, event, factCount) {
      const p = packetRow(id);
      if (!p || p.liveNoticeSessionId !== sessionId || p.liveNoticeSpokenAt !== null) return false;
      p.liveNoticeSpokenAt = new Date(at.getTime());
      p.followupStatus = 'delivered_on_call';
      if (typeof factCount === 'number') p.followupFactCount = factCount;
      appendEvent(p, event);
      return true;
    },
    async releaseLiveNoticeCas(id, sessionId, event) {
      const p = packetRow(id);
      if (!p || p.liveNoticeSessionId !== sessionId || p.liveNoticeSpokenAt !== null) return false;
      p.liveNoticeSessionId = null;
      p.liveNoticeClaimedAt = null;
      appendEvent(p, event);
      return true;
    },
    async setCareTeamItemId(id, itemId, event) {
      const p = packetRow(id);
      if (!p) return;
      p.careTeamItemId = itemId;
      appendEvent(p, event);
    },
  };

  // ============================================================== media
  const media: MediaPorts = {
    async record(input: NewMessageMedia) {
      const existing = mediaRows.find((m) => m.messageId === input.messageId && m.mediaIndex === input.mediaIndex);
      if (existing) {
        existing.kind = input.kind ?? 'unclassified';
        existing.contentType = input.contentType;
        existing.twilioMediaUrl = input.twilioMediaUrl;
        return clone(existing);
      }
      const row: MessageMedia = {
        id: nextId('med', 'med'),
        messageId: input.messageId,
        patientId: input.patientId,
        mediaIndex: input.mediaIndex,
        twilioMediaUrl: input.twilioMediaUrl,
        contentType: input.contentType,
        twilioMessageSid: null,
        kind: 'unclassified',
        extractedText: null,
        extractionStatus: 'pending',
        extractionError: null,
        extractionModel: null,
        routedToCareTeamAt: null,
        storedLocator: null,
        createdAt: now(),
        packetId: null,
        pageNumber: null,
        readAttempts: 0,
        readClaimedAt: null,
        readQuality: null,
        byteSize: null,
        contentSha256: null,
      };
      assignDefined(row, clone(input) as Partial<MessageMedia>);
      mediaRows.push(row);
      return clone(row);
    },
    async setExtraction(id, result) {
      const m = mediaRow(id);
      if (!m) return;
      m.extractionStatus = result.extractionStatus;
      m.extractedText = result.extractedText ?? null;
      m.extractionError = result.extractionError ?? null;
      m.extractionModel = result.extractionModel ?? null;
    },
    async findById(id) {
      const m = mediaRow(id);
      return m ? clone(m) : null;
    },
    async findByTwilioSid(sid) {
      return mediaOldestFirst(mediaRows.filter((m) => m.twilioMessageSid === sid)).map(clone);
    },
    async attachToPacket(id, packetId, pageNumber, opts) {
      const m = mediaRow(id);
      if (!m) return;
      m.packetId = packetId;
      m.pageNumber = pageNumber;
      if (opts.overLimit) {
        m.extractionStatus = 'skipped';
        m.extractionError = 'over_limit';
      }
    },
    async claimPageForReading(id, nowAt, staleMs) {
      const m = mediaRow(id);
      if (!m || !isClaimablePage(m, nowAt, staleMs)) return false;
      m.readClaimedAt = new Date(nowAt.getTime());
      m.readAttempts += 1;
      return true;
    },
    async listPendingPages(opts) {
      return mediaOldestFirst(
        mediaRows.filter(
          (m) =>
            isClaimablePage(m, opts.now, opts.staleMs) &&
            (opts.onlyPatientId ? m.patientId === opts.onlyPatientId : true)
        )
      )
        .slice(0, opts.limit)
        .map(clone);
    },
    async listPendingPagesForPatient(patientId) {
      return mediaOldestFirst(
        mediaRows.filter((m) => m.patientId === patientId && m.packetId !== null && m.extractionStatus === 'pending')
      ).map((m) => ({
        id: m.id,
        createdAt: new Date(m.createdAt.getTime()),
        readClaimedAt: m.readClaimedAt ? new Date(m.readClaimedAt.getTime()) : null,
      }));
    },
    async failExhaustedPages(nowAt, staleMs) {
      let count = 0;
      for (const m of mediaRows) {
        if (
          m.extractionStatus === 'pending' &&
          m.packetId !== null &&
          m.readAttempts >= 3 &&
          m.readClaimedAt !== null &&
          m.readClaimedAt.getTime() < nowAt.getTime() - staleMs
        ) {
          m.extractionStatus = 'failed';
          m.extractionError = 'attempts_exhausted';
          count += 1;
        }
      }
      return count;
    },
    async setPageRead(
      id: string,
      result: {
        extractionStatus: MessageMediaExtractionStatus;
        extractedText?: string | null;
        extractionError?: string | null;
        extractionModel?: string | null;
        readQuality?: DischargePhotoReadQuality | null;
        byteSize?: number | null;
        contentSha256?: string | null;
      }
    ) {
      const m = mediaRow(id);
      if (!m) return;
      m.extractionStatus = result.extractionStatus;
      if (result.extractedText !== undefined) {
        // Text only ever lands on a discharge_document row.
        m.extractedText = m.kind === 'discharge_document' ? result.extractedText : null;
      }
      if (result.extractionError !== undefined) m.extractionError = result.extractionError;
      if (result.extractionModel !== undefined) m.extractionModel = result.extractionModel;
      if (result.readQuality !== undefined) m.readQuality = clone(result.readQuality);
      if (result.byteSize !== undefined) m.byteSize = result.byteSize;
      if (result.contentSha256 !== undefined) m.contentSha256 = result.contentSha256;
      m.readClaimedAt = null;
    },
    async reclassify(id: string, from: MessageMediaKind, to: MessageMediaKind) {
      const m = mediaRow(id);
      if (!m || m.kind !== from) return false;
      m.kind = to;
      if (to === 'discharge_document') {
        m.extractionStatus = 'pending';
        m.extractionError = null;
      }
      if (to === 'wound_or_site') m.routedToCareTeamAt = now();
      return true;
    },
    async listPagesForPacket(packetId) {
      return mediaOldestFirst(mediaRows.filter((m) => m.packetId === packetId))
        .map((m, i) => ({ m, i }))
        .sort((a, b) => (a.m.pageNumber ?? Number.MAX_SAFE_INTEGER) - (b.m.pageNumber ?? Number.MAX_SAFE_INTEGER) || a.i - b.i)
        .map(({ m }) => clone(m));
    },
    async latestUnclassifiedForPatient(patientId, since) {
      const rows = mediaNewestFirst(
        mediaRows.filter(
          (m) => m.patientId === patientId && m.kind === 'unclassified' && m.createdAt.getTime() >= since.getTime()
        )
      );
      return rows[0] ? clone(rows[0]) : null;
    },
    async listBodyPhotosForPatient(patientId, since) {
      return mediaNewestFirst(
        mediaRows.filter(
          (m) => m.patientId === patientId && m.kind === 'wound_or_site' && m.createdAt.getTime() >= since.getTime()
        )
      ).map(clone);
    },
    async listBodyPhotosForOrgs(opts) {
      return mediaNewestFirst(
        mediaRows.filter((m) => {
          if (m.kind !== 'wound_or_site' || m.createdAt.getTime() < opts.since.getTime()) return false;
          if (opts.orgIds === null) return true;
          const org = patients.get(m.patientId)?.organizationId ?? null;
          return org !== null && opts.orgIds.includes(org);
        })
      )
        .slice(0, opts.limit)
        .map(clone);
    },
  };

  // ============================================================ the object
  const ports: MemoryPorts = {
    get clockMs() {
      return clock;
    },
    now,
    advance(ms: number) {
      clock += ms;
    },
    setNow(at: Date | string) {
      clock = new Date(at).getTime();
    },

    packets,
    media,
    sessions: {
      async findActiveForPatient(patientId) {
        // Same rule as the SQL: only a call with the discharge-photo lane on.
        const session = activeSessions.get(patientId);
        return session && session.lane ? { id: session.id } : null;
      },
    },
    patients: {
      async findById(id) {
        const p = patients.get(id);
        return p ? clone(p) : null;
      },
    },
    async orgSlug(organizationId) {
      if (orgSlugErrors.has(organizationId)) throw new Error('org lookup failed');
      return orgSlugs.get(organizationId) ?? null;
    },
    async timeZone(patientId) {
      return timeZones.get(patientId) ?? DEFAULT_TIME_ZONE;
    },
    async outreachHold() {
      return outreachHold;
    },
    async demoGuard(i) {
      demoGuardCalls.push(clone(i));
      return typeof demoGuard === 'function' ? demoGuard(i) : demoGuard;
    },
    sms: {
      async send(i) {
        const result = typeof smsResult === 'function' ? await smsResult(i) : smsResult;
        sent.push({ input: clone(i), result });
        return result;
      },
    },
    messages: {
      async createOutbound(i) {
        const at = new Date(i.at.getTime());
        outbound.push({ patientId: i.patientId, content: i.content, at });
        messages.push({ patientId: i.patientId, content: i.content, at, direction: 'outbound' });
      },
      async latestOutbound(patientId, since) {
        let best: MemoryMessage | null = null;
        for (const m of messages) {
          if (m.patientId !== patientId || m.direction !== 'outbound') continue;
          if (m.at.getTime() < since.getTime()) continue;
          if (!best || m.at.getTime() >= best.at.getTime()) best = m;
        }
        return best ? { content: best.content, at: new Date(best.at.getTime()) } : null;
      },
    },
    pendingItems: {
      async openDescriptions(patientId) {
        return items.filter((it) => it.patientId === patientId && it.open).map((it) => it.description);
      },
      async create(i) {
        const item: MemoryPendingItem = {
          id: nextId('item', 'item'),
          patientId: i.patientId,
          description: i.description,
          open: true,
          createdAt: now(),
        };
        items.push(item);
        return { id: item.id };
      },
    },
    notifications: {
      async create(i) {
        notified.push(clone(i));
      },
    },
    async chat(i) {
      chatCalls.push(i);
      if (!chatFn) throw new Error('no chat scripted');
      return chatFn(i);
    },
    async extract(rawText) {
      extractCalls.push(rawText);
      if (!extractFn) throw new Error('no extract scripted');
      return extractFn(rawText);
    },
    async fetchMedia(url) {
      fetchCalls.push(url);
      return fetchFn(url);
    },
    async prepareImage(i) {
      return prepareFn(i);
    },
    async readPage(image, opts) {
      readPageCalls.push({ image, opts });
      if (!readPageFn) throw new Error('no readPage scripted');
      return readPageFn(image, opts);
    },
    async chart(patientId) {
      const c = charts.get(patientId);
      return c ? clone(c) : emptyChart();
    },
    emit(e) {
      emitted.push(clone(e));
    },
    liveDelivery(patientId) {
      const result = liveDeliveryFn(patientId);
      liveDeliveries.push({ patientId, result });
      return result;
    },
    kick(patientId, delayMs) {
      kicks.push({ patientId, delayMs });
    },

    tables: { packets: packetRows, media: mediaRows, audits, patients, messages },
    sent,
    outbound,
    items,
    notified,
    emitted,
    kicks,
    chatCalls,
    extractCalls,
    readPageCalls,
    fetchCalls,
    liveDeliveries,
    demoGuardCalls,

    addPatient(patient: Partial<Patient> = {}) {
      const at = now();
      const full: Patient = {
        id: patient.id ?? nextId('pat', 'pat'),
        phone: '+15555550100',
        phoneVerifiedAt: null,
        email: null,
        language: 'en',
        caseContext: null,
        consentedAt: at,
        createdAt: at,
        dischargeDate: null,
        baselineWeightLbs: null,
        baselineWeightAsOf: null,
        baselineWeightSource: null,
        riskScore: null,
        mrn: null,
        coordinatorPhone: null,
        firstName: 'Test',
        lastName: 'Patient',
        updatedAt: at,
        diseasePhase: 'unknown',
        diseasePhaseSince: null,
        careStage: 'unknown',
        careStageSince: null,
        onboardingStatus: 'not_started',
        trustLevel: 50,
        lastReconciliationDate: null,
        reconciliationNotes: null,
        status: null,
        lastStatusUpdate: null,
        payer: null,
        payerConfirmedAt: null,
        payerConfirmedSource: null,
        payerPlanLabel: null,
        primaryDiagnosis: null,
        conditionRoute: 'general',
        edDiagnosis: null,
        optOutAt: null,
        optOutChannel: null,
        organizationId: null,
      };
      assignDefined(full, patient);
      patients.set(full.id, full);
      return clone(full);
    },
    setOrgSlug(orgId, slug) {
      orgSlugs.set(orgId, slug);
      orgSlugErrors.delete(orgId);
    },
    setOrgSlugError(orgId, on = true) {
      if (on) orgSlugErrors.add(orgId);
      else orgSlugErrors.delete(orgId);
    },
    setTimeZone(patientId, tz) {
      timeZones.set(patientId, tz);
    },
    setChart(patientId, chart) {
      charts.set(patientId, clone(chart));
    },
    setActiveSession(patientId, sessionId, opts) {
      if (sessionId) activeSessions.set(patientId, { id: sessionId, lane: opts?.lane ?? true });
      else activeSessions.delete(patientId);
    },
    setOutreachHold(on) {
      outreachHold = on;
    },
    setDemoGuard(guard) {
      demoGuard = guard;
    },
    setSmsResult(result) {
      smsResult = result;
    },
    scriptChat(fn) {
      chatFn = fn;
    },
    scriptExtract(fn) {
      extractFn = fn;
    },
    scriptReadPage(fn) {
      readPageFn = fn;
    },
    setFetchMedia(fn) {
      fetchFn = fn;
    },
    setPrepareImage(fn) {
      prepareFn = fn;
    },
    setLiveDelivery(fn) {
      liveDeliveryFn = fn;
    },
    addMessage(m) {
      messages.push({
        patientId: m.patientId,
        content: m.content,
        at: m.at ? new Date(m.at.getTime()) : now(),
        direction: m.direction ?? 'outbound',
      });
    },
    closeItem(itemId) {
      const it = items.find((x) => x.id === itemId);
      if (it) it.open = false;
    },
  };
  return ports;
}

/** A minimal parsed discharge summary for scripted `extract` results. */
export function emptyParsedDischargeSummary(rawText: string, at: Date): DischargeSummaryParsed {
  return { rawText, extractedAt: at.toISOString() };
}
