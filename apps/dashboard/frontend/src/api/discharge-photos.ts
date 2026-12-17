/**
 * Patient-sent discharge papers client (FEATURE_DISCHARGE_PHOTOS).
 *
 * Mirrors `apps/api/src/routes/discharge-photos.ts` and the views built in
 * `apps/api/src/lib/discharge-photos/view.ts`. The server resolves org scope;
 * every endpoint except /status 404s with the flag off, which the cards read
 * as "hide". Photos are fetched as bytes with the bearer token in a header and
 * shown through an object URL (auth is bearer-only, so `<img src>` to the API
 * cannot work, and a token never goes in a URL).
 */
import { api, apiFetch } from '../api';
import { getPrimaryApiBaseUrl } from '../lib/runtimeTargets';

export type PacketStatus =
  | 'requested'
  | 'collecting'
  | 'reading'
  | 'ready'
  | 'needs_retake'
  | 'held'
  | 'failed'
  | 'declined'
  | 'expired'
  | 'superseded';

export type ReviewStatus = 'unreviewed' | 'reviewed' | 'corrected' | 'rejected';

export type FactSection =
  | 'medication'
  | 'follow_up'
  | 'warning_sign'
  | 'instruction'
  | 'restriction'
  | 'diagnosis'
  | 'allergy'
  | 'hospital'
  | 'discharge_date';

export type MedDirective = 'start' | 'continue' | 'change' | 'stop' | 'unknown';
export type PageIssue = 'blurry' | 'cut_off' | 'glare' | 'too_dark' | 'too_far' | 'rotated' | 'handwriting';
export type PhotoTone = 'high' | 'watch' | 'stable' | 'neutral';

export interface PacketPageView {
  mediaId: string;
  pageNumber: number | null;
  status: 'reading' | 'read' | 'failed' | 'skipped';
  legibility: 'clear' | 'partly_readable' | 'unreadable' | null;
  issues: PageIssue[];
  failureLabel: string | null;
}

export interface PacketFactView {
  id: string;
  text: string;
  directive: MedDirective | null;
  page: number | null;
  conflictNote: string | null;
  source: 'photo' | 'care_team';
}

export interface PacketSectionView {
  section: FactSection;
  label: string;
  facts: PacketFactView[];
}

export interface PacketView {
  id: string;
  patientId: string;
  status: PacketStatus;
  statusLabel: string;
  tone: PhotoTone;
  createdAt: string;
  updatedAt: string;
  readOn: string | null;
  requestedChannel: 'sms' | 'voice' | null;
  pageCount: number;
  pages: PacketPageView[];
  sections: PacketSectionView[];
  factsFromCorrection: boolean;
  droppedUnverified: number;
  suspiciousDropped: number;
  identity: 'matched' | 'mismatch' | 'unknown' | null;
  identityLabel: string | null;
  conflictsCount: number;
  review: {
    status: ReviewStatus;
    label: string;
    tone: PhotoTone;
    reviewerName: string | null;
    reviewedAt: string | null;
    note: string | null;
  };
  followup: { status: string | null; label: string; lastFollowupAt: string | null };
  pendingQuestion: string | null;
  careTeamItemId: string | null;
}

export interface MediaView {
  id: string;
  patientId: string;
  receivedAt: string;
  routedAt: string | null;
}

export type QueueFilter = 'to_review' | 'all';

export type DischargePhotoQueueRow =
  | { kind: 'packet'; patientId: string; patientName: string; at: string; packet: PacketView }
  | { kind: 'body_photo'; patientId: string; patientName: string; at: string; photo: MediaView };

/** The `discharge_photo:update` dashboard socket payload: ids and a status only. */
export interface DischargePhotoUpdateEvent {
  patientId?: string | null;
  organizationId?: string | null;
  packetId?: string | null;
  status?: string | null;
}

export type ReviewDecision = 'reviewed' | 'corrected' | 'rejected';

export const getDischargePhotosStatus = () => apiFetch<{ enabled: boolean }>('/api/discharge-photos/status');

export const getPatientDischargePhotos = (patientId: string) =>
  apiFetch<{ packets: PacketView[]; bodyPhotos: MediaView[] }>(
    `/api/discharge-photos/patients/${encodeURIComponent(patientId)}`
  );

export const getDischargePhotoQueue = (filter: QueueFilter = 'to_review') =>
  apiFetch<{ filter: QueueFilter; rows: DischargePhotoQueueRow[] }>(
    `/api/discharge-photos/queue?filter=${encodeURIComponent(filter)}`
  );

export const reviewDischargePhotoPacket = (
  packetId: string,
  body: { decision: ReviewDecision; note?: string; lines?: Array<{ section: FactSection; text: string }> }
) =>
  apiFetch<{ packet: PacketView }>(`/api/discharge-photos/packets/${encodeURIComponent(packetId)}/review`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });

/** Thrown for a 415: a photo format the server could not convert (usually HEIC). */
export class PhotoFormatError extends Error {
  readonly status = 415;
  constructor(message: string) {
    super(message);
    this.name = 'PhotoFormatError';
  }
}

export const PHOTO_FORMAT_MESSAGE = "This photo format can't be shown in the browser.";
export const PHOTO_LOAD_FAILED_MESSAGE = "Couldn't load this photo.";

/**
 * The photo bytes for one media row. Same approach as the private
 * `fetchRecordingBytes` in `src/api.ts`: bearer token in a header, never in
 * the URL, and no caching.
 */
export async function fetchDischargePhotoBlob(mediaId: string): Promise<Blob> {
  const token = api.getToken();
  const response = await fetch(
    `${getPrimaryApiBaseUrl()}/api/discharge-photos/media/${encodeURIComponent(mediaId)}/image`,
    { headers: token ? { Authorization: `Bearer ${token}` } : {}, cache: 'no-store' }
  );
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    if (response.status === 415) throw new PhotoFormatError(PHOTO_FORMAT_MESSAGE);
    throw Object.assign(new Error(PHOTO_LOAD_FAILED_MESSAGE), { status: response.status });
  }
  return response.blob();
}
