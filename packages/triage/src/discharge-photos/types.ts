/**
 * FEATURE_DISCHARGE_PHOTOS: the shared types, constants and ports of the
 * discharge-photo loop (plan sections 3.0, 3.4, 3.9 and 3.14).
 *
 * Pure: no I/O, nothing runs on import. The persisted JSON shapes live next to
 * the table in packages/storage/src/schema.ts and are re-exported here, so
 * there is one definition of each.
 *
 * Every function with side effects takes an optional last argument
 * `ports?: Partial<DischargePhotoPorts>`; tests and the simulation pass
 * createMemoryPorts() and never touch a database, Twilio or a model.
 */
import type { DischargeSummaryParsed } from '../../../../apps/api/src/lib/discharge-parser';
import type { DischargePhotoRepository } from '../../../storage/src/repositories/discharge-photo-repository';
import type { MessageMediaRepository } from '../../../storage/src/repositories/message-media-repository';
import type {
  DischargePhotoFacts,
  DischargePhotoPacket,
  NewDischargePhotoPacket,
  PageIssue,
  PageLegibility,
  PacketStatus,
  Patient,
} from '../../../storage/src/schema';
import { MAX_PHOTO_BYTES } from '../patient-photo-policy';

export type {
  DischargePhotoFacts,
  DischargePhotoPacket,
  DischargePhotoReadQuality,
  FactSection,
  MedDirective,
  NewDischargePhotoPacket,
  PacketEvent,
  PacketEventCode,
  PacketStatus,
  PageIssue,
  PageLegibility,
  PhotoFact,
  ReviewStatus,
} from '../../../storage/src/schema';
export { PACKET_STATUSES, REVIEW_STATUSES } from '../../../storage/src/schema';
export type { DischargeSummaryParsed };

// ============================================================================
// Numbers in one place (plan 3.14)
// ============================================================================

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const PAGES_PER_PACKET = 10;
export const PAGES_PER_PATIENT_24H = 20;
export const PACKETS_PER_PATIENT_24H = 3;
export { MAX_PHOTO_BYTES };
export const PAGE_TEXT_CAP_CHARS = 8000;
export const EXTRACTION_INPUT_CAP_CHARS = 12000;
export const READ_ATTEMPTS = 3;
export const READ_CLAIM_STALE_MS = 2 * MINUTE;
export const LIVE_NOTICE_CLAIM_STALE_MS = 2 * MINUTE;
export const BUILD_STALE_MS = 3 * MINUTE;
export const DEFAULT_SETTLE_MS = 45 * SECOND;
export const DEFAULT_SETTLE_LIVE_MS = 20 * SECOND;
export const REQUEST_OPEN_MS = 24 * HOUR;
export const YES_ANSWER_WINDOW_MS = 30 * MINUTE;
export const DECLINE_COOLDOWN_MS = 7 * DAY;
export const NEEDS_RETAKE_EXPIRY_MS = 72 * HOUR;
export const DEFAULT_USABLE_DAYS = 30;
export const ACK_THROTTLE_MS = 2 * MINUTE;
/** A follow-up within this long after the last page counts as a reply. */
export const REPLY_WINDOW_MS = 15 * MINUTE;
/** A late follow-up gives up this long after the last page. */
export const LATE_FOLLOWUP_GIVE_UP_MS = 24 * HOUR;
export const PACKET_ATTACH_WINDOW_MS = 6 * HOUR;
export const UNCLASSIFIED_ANSWER_WINDOW_MS = 30 * MINUTE;
export const ACTIVE_CALL_MAX_AGE_MINUTES = 45;
export const LIVE_POLL_REQUEST_MS = 2 * SECOND;
export const LIVE_POLL_IDLE_MS = 6 * SECOND;
export const LIVE_POLL_REQUEST_MAX_MS = 10 * MINUTE;
export const WATCHER_KICK_AFTER_MS = 5 * SECOND;
export const SPEAK_GRACE_MS = 1500;
export const STALLED_NUDGE_QUIET_MS = 3 * MINUTE;
export const PASS_BUDGET_MS = 45 * SECOND;
export const VERCEL_PASS_BUDGET_MS = 20 * SECOND;
export const VERCEL_PASS_MAX_PAGES = 2;
export const DEFAULT_PASS_INTERVAL_MS = 15 * SECOND;
export const FETCH_TIMEOUT_MS = 15 * SECOND;
export const PAGE_READ_TIMEOUT_MS = 30 * SECOND;
export const EXTRACTION_TIMEOUT_MS = 45 * SECOND;
export const COMPOSER_TIMEOUT_MS = 20 * SECOND;
export const REQUEST_TEXT_TIMEOUT_MS = 3 * SECOND;
export const VOICE_TOOL_BUDGET_MS = 6 * SECOND;
export const TOOL_RESULT_MAX_ENTRIES = 8;
export const TOOL_RESULT_ENTRY_MAX_CHARS = 200;
export const TOOL_RESULT_TOTAL_MAX_CHARS = 1500;
export const FOLLOWUP_MAX_ITEMS = 4;
export const FOLLOWUP_ITEM_MAX_CHARS = 160;
export const FOLLOWUP_MAX_CHARS = 480;
export const CORRECTION_MAX_LINES = 80;
export const CORRECTION_LINE_MAX_CHARS = 300;
export const CAPTION_QUESTION_MAX_CHARS = 300;
export const NOTICE_QUESTION_MAX_CHARS = 200;
/** Patient-facing copy is at most this long, except FOLLOWUP_ANSWER (FOLLOWUP_MAX_CHARS). */
export const PATIENT_TEXT_MAX_CHARS = 320;

// ============================================================================
// Enums
// ============================================================================

export const PHOTO_TOPICS = ['medications', 'follow_up', 'warning_signs', 'activity', 'diet', 'wound_care', 'other'] as const;
export type PhotoTopic = (typeof PHOTO_TOPICS)[number];

export const PAGE_ISSUES: readonly PageIssue[] = ['blurry', 'cut_off', 'glare', 'too_dark', 'too_far', 'rotated', 'handwriting'];

export type PhotoLanguage = 'en' | 'es';
export type PhotoChannel = 'sms' | 'voice';

export type IdentityCheck = 'matched' | 'mismatch' | 'unknown';

export type PhotoState =
  | 'none'
  | 'requested'
  | 'reading'
  | 'ready'
  | 'needs_retake'
  | 'held'
  | 'failed'
  | 'declined'
  | 'stale';

export const FOLLOWUP_STATUSES = [
  'sent',
  'blocked',
  'skipped_opt_out',
  'failed',
  'deferred_live_call',
  'delivered_on_call',
  'waiting',
  'skipped_late',
  'not_needed',
] as const;
export type FollowupStatus = (typeof FOLLOWUP_STATUSES)[number];

export type CareTeamReason =
  | 'body_photo'
  | 'name_mismatch'
  | 'mrn_differs'
  | 'unreadable'
  | 'chart_conflict'
  | 'suspicious_text'
  | 'not_paperwork';

/** The `last_build_outcome` values that change the words Heather uses. */
export type LastOutcomeReason = 'heic' | 'not_paperwork';

/** Fixed error codes stored on a page (never a raw message). */
export type PageErrorCode =
  | 'not_paperwork'
  | 'heic_unsupported'
  | 'too_large'
  | 'unsupported_type'
  | 'untrusted_host'
  | 'attempts_exhausted'
  | 'over_limit'
  | 'not_eligible'
  | 'fetch_failed'
  | 'read_failed';

// ============================================================================
// Page reads, facts, builds
// ============================================================================

/** What the vision reader returns for one page. */
export interface PageRead {
  isPaperwork: boolean;
  legibility: PageLegibility;
  issues: PageIssue[];
  pageLabel: string | null;
  /** Faithful transcription, at most PAGE_TEXT_CAP_CHARS. '' when not paperwork. */
  text: string;
  /** The model that read it, when known. */
  model?: string;
}

/** What the chart says, for conflict and identity checks (plan 3.6 step 6). */
export interface ChartSnapshot {
  medications: Array<{ name: string; dosage: string | null; directive: string | null }>;
  followUps: Array<{ provider?: string; date?: string }>;
  dischargeDate: string | null;
  mrn: string | null;
}

export interface BuildFactsResult {
  facts: DischargePhotoFacts;
  identityCheck: IdentityCheck;
  identityNote: 'mrn_differs' | null;
  conflictsCount: number;
  suspiciousDropped: number;
  /** Facts that are verified, not suspicious and have no conflict. */
  usableCount: number;
  suggested: 'ready' | 'needs_retake' | 'held';
}

export interface BuildOutcome {
  status: 'ready' | 'needs_retake' | 'held' | 'failed';
  facts: DischargePhotoFacts | null;
  identityCheck: IdentityCheck | null;
  conflictsCount: number;
  qualityIssues: PageIssue[];
  reason?: LastOutcomeReason | null;
}

export type TransitionResult =
  | { ok: true; packet: DischargePhotoPacket }
  | { ok: false; reason: 'stale' | 'not_found' | 'illegal_transition' | 'error' | 'not_eligible' };

// ============================================================================
// Prompt + live call
// ============================================================================

export interface PromptSummary {
  /** YYYY-MM-DD in the patient's time zone. */
  readOn: string;
  pages: number;
  checkedByCareTeam: boolean;
  counts: { medicines: number; followUps: number; warningSigns: number; otherInstructions: number };
  hasConflicts: boolean;
}

export type LiveNoticeKind = 'page_received' | 'ready' | 'needs_retake' | 'held' | 'failed';

export interface LiveNotice {
  packetId: string;
  kind: LiveNoticeKind;
  text: string;
  /** The packet `version` the notice was derived from (claims are tied to it). */
  statusVersion: number;
}

/** What the live-call watcher needs from one realtime session. */
export interface LiveSessionAdapter {
  sessionId: string;
  getPatientId(): string | null;
  isActive(): boolean;
  isIdentityVerified(): boolean;
  isLaneOn(): boolean;
  isEscalationActive(): boolean;
  getBlock(): string | undefined;
  setBlock(text: string | undefined): void;
  setNotice(n: LiveNotice | undefined): void;
  applyConfig(trigger: string): void;
  trySpeak(): 'requested' | 'busy' | 'stood_down';
  now(): number;
}

export interface DischargePhotoContext {
  promptBlock: string;
  state: PhotoState;
  summary: PromptSummary | null;
  sentTexts: Array<{ at: string; text: string }>;
}

// ============================================================================
// Ports: every side effect behind one object
// ============================================================================

export type PacketPorts = Pick<
  DischargePhotoRepository,
  | 'findById'
  | 'listForPatient'
  | 'listRecentForPatient'
  | 'listBuildable'
  | 'listStaleBuilds'
  | 'listExpirable'
  | 'listDeferredFollowups'
  | 'listReviewQueue'
  | 'countRecentForPatient'
  | 'recordImageView'
  | 'insertPacket'
  | 'updatePacketCas'
  | 'claimAckCas'
  | 'claimFollowupCas'
  | 'releaseFollowupClaim'
  | 'setFollowupResultCas'
  | 'claimLiveNoticeCas'
  | 'markLiveNoticeSpokenCas'
  | 'releaseLiveNoticeCas'
  | 'setCareTeamItemId'
>;

export type MediaPorts = Pick<
  MessageMediaRepository,
  | 'record'
  | 'setExtraction'
  | 'findById'
  | 'findByTwilioSid'
  | 'attachToPacket'
  | 'claimPageForReading'
  | 'listPendingPages'
  | 'listPendingPagesForPatient'
  | 'failExhaustedPages'
  | 'setPageRead'
  | 'reclassify'
  | 'listPagesForPacket'
  | 'latestUnclassifiedForPatient'
  | 'listBodyPhotosForPatient'
  | 'listBodyPhotosForOrgs'
>;

export type ChatFeature = 'discharge_photo_read' | 'discharge_photo_followup';

export interface DischargePhotoPorts {
  now(): Date;
  packets: PacketPorts;
  media: MediaPorts;
  sessions: { findActiveForPatient(patientId: string): Promise<{ id: string } | null> };
  patients: { findById(id: string): Promise<Patient | null> };
  /** The org's slug, or null when unknown. May throw; callers fail closed. */
  orgSlug(organizationId: string): Promise<string | null>;
  timeZone(patientId: string): Promise<string>;
  outreachHold(): Promise<boolean>;
  /** true = allowed. `safetyPath` uses the 300 ms fail-open variant. */
  demoGuard(i: { patientId: string; organizationId: string | null; to: string; safetyPath: boolean }): Promise<boolean>;
  sms: { send(i: { to: string; body: string; retry: boolean; timeoutMs?: number }): Promise<'sent' | 'failed' | 'timeout'> };
  messages: {
    createOutbound(i: { patientId: string; content: string; at: Date }): Promise<void>;
    /** The newest outbound SMS row since `since`. */
    latestOutbound(patientId: string, since: Date): Promise<{ content: string; at: Date } | null>;
  };
  pendingItems: {
    openDescriptions(patientId: string): Promise<string[]>;
    create(i: { patientId: string; description: string }): Promise<{ id: string }>;
  };
  notifications: {
    create(i: { title: string; body: string; link: string; payload: Record<string, unknown> }): Promise<void>;
  };
  /**
   * OpenAIClient drops temperature for gpt-5 models and defaults it to 0.7 for
   * others, so always pass it.
   */
  chat(i: {
    feature: ChatFeature;
    model?: string;
    messages: unknown[];
    maxTokens: number;
    temperature?: number;
    jsonObject?: boolean;
    patientId?: string;
    timeoutMs: number;
  }): Promise<{ text: string; model: string }>;
  extract(rawText: string): Promise<{ parsed: DischargeSummaryParsed; llm: { patientName?: string; mrn?: string } | null }>;
  fetchMedia(url: string): Promise<{ buffer: Buffer; contentType: string; byteSize: number; sha256: string }>;
  prepareImage(i: { buffer: Buffer; contentType: string }): Promise<{ buffer: Buffer; contentType: string }>;
  readPage(image: { buffer: Buffer; contentType: string }, opts?: { patientId?: string; model?: string }): Promise<PageRead>;
  chart(patientId: string): Promise<ChartSnapshot>;
  emit(e: DischargePhotoUpdateEvent): void;
  /** In-process fast path to a live call; returns how many sessions it reached. */
  liveDelivery(patientId: string): number;
  /** Real: kickDischargePhotoWork, after an unref()'d delay when given. Memory: records the call. */
  kick(patientId: string, delayMs?: number): void;
}

// ============================================================================
// Worker + events
// ============================================================================

export interface DischargePhotoPassSummary {
  pagesRead: number;
  pagesFailed: number;
  built: { ready: number; needs_retake: number; held: number; failed: number };
  followupsSent: number;
  followupsDeferred: number;
  liveDeliveries: number;
  expired: number;
  staleReset: number;
  durationMs: number;
}

export type DischargePhotoPassResult =
  | DischargePhotoPassSummary
  | { disabled: true }
  | { skipped: 'in_flight' };

export interface DischargePhotoUpdateEvent {
  type: 'discharge_photo:update';
  patientId: string;
  organizationId: string | null;
  packetId: string | null;
  status: PacketStatus | 'body_photo';
}

// ============================================================================
// Tool results (plan 3.9)
// ============================================================================

export type ToolSection = 'medications' | 'follow_up' | 'warning_signs' | 'instructions' | 'overview';

export type GetDischargePhotoFactsResult =
  | {
      status: 'ok';
      source: 'patient_sent_paperwork';
      checkedByCareTeam: boolean;
      readOn: string;
      pages: number;
      section: string;
      entries: Array<{ id: string; text: string; page?: number }>;
      differsFromRecord: Array<{ id: string; about: string }>;
      more: boolean;
      instruction: string;
    }
  | { status: 'reading' | 'requested' | 'declined' | 'none'; instruction: string }
  | { status: 'unusable'; reason: 'needs_retake' | 'held' | 'failed' | 'rejected' | 'stale'; instruction: string }
  | { status: 'error'; error: 'identity_not_verified' | 'not_available'; message: string };

export type RequestDischargePhotoResult =
  | { status: 'requested' | 'texted' | 'texted_pending' | 'text_failed' | 'declined' | 'later' | 'declined_recently'; say: string }
  | { status: 'error'; error: 'identity_not_verified' | 'not_available'; message: string };

/** Persisted packet rows have these exact keys; tests build them with this. */
export type PacketRow = DischargePhotoPacket;
export type NewPacketRow = NewDischargePhotoPacket;
