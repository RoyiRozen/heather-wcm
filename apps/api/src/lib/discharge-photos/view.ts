/**
 * FEATURE_DISCHARGE_PHOTOS: what the dashboard sees of a packet or a body
 * photo (plan 3.12 "View builders"). Pure: no I/O, no clock.
 *
 * Fixed labels only. The view never carries the name or MRN on the paper, a
 * raw extraction error, page text or a media URL; staff open the photo itself
 * through the audited image route by media id.
 */
import type {
  DischargePhotoFacts,
  DischargePhotoPacket,
  FactSection,
  MedDirective,
  MessageMedia,
  PacketStatus,
  PageIssue,
  PageLegibility,
  PhotoFact,
  ReviewStatus,
} from '../../../../../packages/storage/src/schema';

export type PhotoTone = 'high' | 'watch' | 'stable' | 'neutral';

export const PACKET_STATUS_LABELS: Record<PacketStatus, string> = {
  requested: 'Asked for photos',
  collecting: 'Photos arriving',
  reading: 'Reading',
  ready: 'Ready',
  needs_retake: 'Needs a clearer photo',
  held: "Name doesn't match",
  failed: "Couldn't read",
  declined: 'Patient has no papers',
  expired: 'No photos came',
  superseded: 'Replaced by newer papers',
};

export const PACKET_STATUS_TONES: Record<PacketStatus, PhotoTone> = {
  requested: 'watch',
  collecting: 'watch',
  reading: 'watch',
  needs_retake: 'watch',
  ready: 'stable',
  held: 'high',
  failed: 'high',
  declined: 'neutral',
  expired: 'neutral',
  superseded: 'neutral',
};

export const REVIEW_STATUS_LABELS: Record<ReviewStatus, string> = {
  unreviewed: 'Not reviewed',
  reviewed: 'Reviewed',
  corrected: 'Corrected',
  rejected: 'Rejected',
};

export const REVIEW_STATUS_TONES: Record<ReviewStatus, PhotoTone> = {
  unreviewed: 'watch',
  reviewed: 'stable',
  corrected: 'stable',
  rejected: 'neutral',
};

/** Display order of the fact sections. */
export const FACT_SECTION_ORDER: readonly FactSection[] = [
  'medication',
  'follow_up',
  'warning_sign',
  'instruction',
  'diagnosis',
  'allergy',
  'restriction',
  'hospital',
  'discharge_date',
];

export const FACT_SECTION_LABELS: Record<FactSection, string> = {
  medication: 'Medicines',
  follow_up: 'Follow-up visits',
  warning_sign: 'Warning signs',
  instruction: 'Other instructions',
  diagnosis: 'Diagnoses',
  allergy: 'Allergies',
  restriction: 'Limits',
  hospital: 'Hospital',
  discharge_date: 'Discharge date',
};

const PAGE_FAILURE_LABELS: Record<string, string> = {
  not_paperwork: 'No printed words found',
  heic_unsupported: "Photo format can't be read",
  too_large: 'Photo too large',
  unsupported_type: 'File type not supported',
  untrusted_host: "Couldn't fetch the photo",
  attempts_exhausted: "Couldn't read after 3 tries",
  over_limit: 'Over the page limit, not read',
  not_eligible: 'Not read',
};
const PAGE_FAILURE_FALLBACK = "Couldn't read";

const FOLLOWUP_LABELS: Record<string, string> = {
  sent: 'Answer texted',
  deferred_live_call: 'Waiting to tell them on the call',
  delivered_on_call: 'Told them on the call',
  waiting: 'Text waiting for calling hours',
  skipped_late: 'Too late to text',
  blocked: 'Text blocked',
  skipped_opt_out: 'Patient opted out of texts',
  failed: 'Text failed',
  not_needed: 'No new text needed',
};

const IDENTITY_LABELS: Record<'matched' | 'mismatch' | 'unknown', string> = {
  matched: 'Name matches',
  mismatch: "Name on the papers doesn't match this patient",
  unknown: 'No name found on the papers',
};

const ISSUE_ORDER: readonly PageIssue[] = ['blurry', 'cut_off', 'glare', 'too_dark', 'too_far', 'rotated', 'handwriting'];
const LEGIBILITIES: readonly PageLegibility[] = ['clear', 'partly_readable', 'unreadable'];
const DIRECTIVES: readonly MedDirective[] = ['start', 'continue', 'change', 'stop', 'unknown'];
const CONFLICT_VALUE_MAX = 60;

export type PageViewStatus = 'reading' | 'read' | 'failed' | 'skipped';

export interface PacketPageView {
  mediaId: string;
  pageNumber: number | null;
  status: PageViewStatus;
  legibility: PageLegibility | null;
  issues: PageIssue[];
  /** A fixed label for a failed or skipped page; never the stored error. */
  failureLabel: string | null;
}

export interface PacketFactView {
  id: string;
  text: string;
  directive: MedDirective | null;
  page: number | null;
  /** "Differs from the chart (chart says: ...)" or null. */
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
  /** The row's updated_at; the dashboard polls less once this is old. */
  updatedAt: string;
  /** YYYY-MM-DD of facts_built_at (UTC), or null before the first build. */
  readOn: string | null;
  requestedChannel: 'sms' | 'voice' | null;
  pageCount: number;
  pages: PacketPageView[];
  sections: PacketSectionView[];
  /** True when the sections come from the care team's correction. */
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
  /** The patient's own question; staff may see it. */
  pendingQuestion: string | null;
  careTeamItemId: string | null;
}

export interface MediaView {
  id: string;
  patientId: string;
  receivedAt: string;
  routedAt: string | null;
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function pageFailureLabel(code: string | null | undefined): string {
  if (!code) return PAGE_FAILURE_FALLBACK;
  return PAGE_FAILURE_LABELS[code] ?? PAGE_FAILURE_FALLBACK;
}

export function followupLabel(status: string | null | undefined): string {
  if (!status) return '';
  return FOLLOWUP_LABELS[status] ?? '';
}

export function conflictNote(chartValue: string): string {
  const value = chartValue.length > CONFLICT_VALUE_MAX ? chartValue.slice(0, CONFLICT_VALUE_MAX) : chartValue;
  return `Differs from the chart (chart says: ${value})`;
}

function buildPageView(page: MessageMedia): PacketPageView {
  const status: PageViewStatus =
    page.extractionStatus === 'succeeded'
      ? 'read'
      : page.extractionStatus === 'failed'
        ? 'failed'
        : page.extractionStatus === 'skipped'
          ? 'skipped'
          : 'reading';
  const quality = page.readQuality;
  const legibility = quality && LEGIBILITIES.includes(quality.legibility) ? quality.legibility : null;
  const issues = quality && Array.isArray(quality.issues) ? ISSUE_ORDER.filter((i) => quality.issues.includes(i)) : [];
  return {
    mediaId: page.id,
    pageNumber: typeof page.pageNumber === 'number' ? page.pageNumber : null,
    status,
    legibility,
    issues,
    failureLabel: status === 'failed' || status === 'skipped' ? pageFailureLabel(page.extractionError) : null,
  };
}

/** Facts staff see: verified and not suspicious (counts cover the rest). */
function shownFacts(facts: DischargePhotoFacts | null | undefined): PhotoFact[] {
  if (!facts || !Array.isArray(facts.facts)) return [];
  return facts.facts.filter((f) => f && f.verified === true && f.suspicious !== true);
}

function buildSections(facts: DischargePhotoFacts | null | undefined): PacketSectionView[] {
  const shown = shownFacts(facts);
  const sections: PacketSectionView[] = [];
  for (const section of FACT_SECTION_ORDER) {
    const inSection = shown
      .filter((f) => f.section === section)
      .sort((a, b) => (a.page ?? Number.MAX_SAFE_INTEGER) - (b.page ?? Number.MAX_SAFE_INTEGER));
    if (inSection.length === 0) continue;
    sections.push({
      section,
      label: FACT_SECTION_LABELS[section],
      facts: inSection.map((f) => ({
        id: f.id,
        text: f.text,
        directive: section === 'medication' && f.directive && DIRECTIVES.includes(f.directive) ? f.directive : null,
        page: typeof f.page === 'number' ? f.page : null,
        conflictNote: f.conflict && typeof f.conflict.chartValue === 'string' ? conflictNote(f.conflict.chartValue) : null,
        source: f.source === 'care_team' ? 'care_team' : 'photo',
      })),
    });
  }
  return sections;
}

export function buildPacketView(packet: DischargePhotoPacket, pages: MessageMedia[]): PacketView {
  const factsFromCorrection = Boolean(packet.correctedFacts);
  const facts = packet.correctedFacts ?? packet.facts;
  const status = packet.status;
  const reviewStatus = packet.reviewStatus;
  const identity = packet.identityCheck ?? null;
  const builtAt = iso(packet.factsBuiltAt);
  const orderedPages = [...pages].sort(
    (a, b) => (a.pageNumber ?? Number.MAX_SAFE_INTEGER) - (b.pageNumber ?? Number.MAX_SAFE_INTEGER)
  );
  return {
    id: packet.id,
    patientId: packet.patientId,
    status,
    statusLabel: PACKET_STATUS_LABELS[status] ?? status,
    tone: PACKET_STATUS_TONES[status] ?? 'neutral',
    createdAt: iso(packet.createdAt) ?? '',
    updatedAt: iso(packet.updatedAt) ?? iso(packet.createdAt) ?? '',
    readOn: builtAt ? builtAt.slice(0, 10) : null,
    requestedChannel: packet.requestedChannel ?? null,
    pageCount: packet.pageCount,
    pages: orderedPages.map(buildPageView),
    sections: buildSections(facts),
    factsFromCorrection,
    // The counts describe the photo read, so they come from the original facts.
    droppedUnverified: packet.facts?.droppedUnverified ?? 0,
    suspiciousDropped: packet.facts?.suspiciousDropped ?? 0,
    identity,
    identityLabel: identity ? IDENTITY_LABELS[identity] ?? null : null,
    conflictsCount: packet.conflictsCount,
    review: {
      status: reviewStatus,
      label: REVIEW_STATUS_LABELS[reviewStatus] ?? reviewStatus,
      tone: REVIEW_STATUS_TONES[reviewStatus] ?? 'neutral',
      reviewerName: packet.reviewedByName ?? null,
      reviewedAt: iso(packet.reviewedAt),
      note: packet.reviewNote ?? null,
    },
    followup: {
      status: packet.followupStatus ?? null,
      label: followupLabel(packet.followupStatus),
      lastFollowupAt: iso(packet.lastFollowupAt),
    },
    pendingQuestion: packet.pendingQuestion ?? null,
    careTeamItemId: packet.careTeamItemId ?? null,
  };
}

export function buildMediaView(media: MessageMedia): MediaView {
  return {
    id: media.id,
    patientId: media.patientId,
    receivedAt: iso(media.createdAt) ?? '',
    routedAt: iso(media.routedToCareTeamAt),
  };
}
