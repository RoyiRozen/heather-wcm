/**
 * FEATURE_DISCHARGE_PHOTOS: the packet rules (plan 3.4 "Packet rules").
 *
 * Pure: no I/O, no clock (every rule takes `now`), nothing runs on import.
 * The state module, the worker, the SMS/voice context and the eval all decide
 * through these functions, so one rule never has two spellings.
 */
import { createHash } from 'node:crypto';
import { DIRECTIVE_SUFFIX } from './copy';
import { usableDays } from './eligibility';
import { TOOL_SECTION_TO_FACT_SECTIONS } from './tool-schemas';
import {
  CORRECTION_LINE_MAX_CHARS,
  CORRECTION_MAX_LINES,
  DECLINE_COOLDOWN_MS,
  NEEDS_RETAKE_EXPIRY_MS,
  PACKET_ATTACH_WINDOW_MS,
  PACKETS_PER_PATIENT_24H,
  PAGES_PER_PACKET,
  PAGES_PER_PATIENT_24H,
  REQUEST_OPEN_MS,
  type BuildFactsResult,
  type ChartSnapshot,
  type DischargePhotoFacts,
  type DischargePhotoPacket,
  type FactSection,
  type LastOutcomeReason,
  type MedDirective,
  type PacketStatus,
  type PhotoFact,
  type PhotoState,
  type PromptSummary,
  type ReviewStatus,
  type ToolSection,
} from './types';

const DAY_MS = 24 * 60 * 60 * 1000;

// ============================================================================
// Edges
// ============================================================================

export const STATUS_EDGES: Readonly<Record<PacketStatus, readonly PacketStatus[]>> = {
  requested: ['collecting', 'declined', 'expired', 'superseded'],
  collecting: ['reading', 'failed', 'superseded'],
  reading: ['ready', 'needs_retake', 'held', 'failed', 'collecting', 'superseded'],
  ready: ['collecting', 'superseded'],
  needs_retake: ['collecting', 'ready', 'expired', 'superseded'],
  held: ['ready', 'superseded'],
  failed: ['collecting', 'ready', 'superseded'],
  declined: [],
  expired: [],
  superseded: [],
};

export const REVIEW_EDGES: Readonly<Record<ReviewStatus, readonly ReviewStatus[]>> = {
  unreviewed: ['reviewed', 'corrected', 'rejected'],
  reviewed: ['corrected', 'rejected'],
  corrected: ['corrected', 'rejected'],
  rejected: [],
};

export function canTransition(from: PacketStatus, to: PacketStatus): boolean {
  return (STATUS_EDGES[from] ?? []).includes(to);
}

export function canReview(from: ReviewStatus, to: ReviewStatus): boolean {
  return (REVIEW_EDGES[from] ?? []).includes(to);
}

export function isTerminalStatus(s: PacketStatus): boolean {
  return s === 'declined' || s === 'expired' || s === 'superseded';
}

// ============================================================================
// Small helpers
// ============================================================================

function ms(d: Date | string | null | undefined): number | null {
  if (d === null || d === undefined) return null;
  const t = d instanceof Date ? d.getTime() : Date.parse(d);
  return Number.isFinite(t) ? t : null;
}

/** last_page_at ?? requested_at ?? created_at */
function lastActivityMs(p: Pick<DischargePhotoPacket, 'lastPageAt' | 'requestedAt' | 'createdAt'>): number {
  return ms(p.lastPageAt) ?? ms(p.requestedAt) ?? ms(p.createdAt) ?? 0;
}

// ============================================================================
// Attaching pages
// ============================================================================

const ATTACHABLE: ReadonlySet<PacketStatus> = new Set<PacketStatus>([
  'requested',
  'collecting',
  'reading',
  'ready',
  'needs_retake',
  'failed',
]);

/**
 * Attach to the newest packet in an attachable status whose last activity
 * (last_page_at ?? requested_at ?? created_at) is within 6 hours; otherwise a
 * new `collecting` packet is created. `packets` is newest first.
 */
export function choosePacketForPage(
  packets: DischargePhotoPacket[],
  now: Date
): { action: 'attach'; packet: DischargePhotoPacket } | { action: 'create' } {
  const nowMs = now.getTime();
  for (const p of packets) {
    if (!ATTACHABLE.has(p.status)) continue;
    if (nowMs - lastActivityMs(p) <= PACKET_ATTACH_WINDOW_MS) return { action: 'attach', packet: p };
  }
  return { action: 'create' };
}

/**
 * True when one more page would break a limit. `packet` null means a new packet
 * will be created for it, so the per-patient packet limit applies.
 * `recent` is the patient's rolling 24 h count.
 */
export function pageLimitsExceeded(
  packet: Pick<DischargePhotoPacket, 'pageCount'> | null,
  recent: { packets: number; pages: number }
): boolean {
  if (recent.pages + 1 > PAGES_PER_PATIENT_24H) return true;
  if (packet === null) return recent.packets + 1 > PACKETS_PER_PATIENT_24H;
  return packet.pageCount + 1 > PAGES_PER_PACKET;
}

// ============================================================================
// Usable facts
// ============================================================================

/** When the facts were made: facts_built_at, else the review time (a correction with no build). */
function factsDateMs(packet: Pick<DischargePhotoPacket, 'factsBuiltAt' | 'reviewedAt'>): number | null {
  return ms(packet.factsBuiltAt) ?? ms(packet.reviewedAt);
}

/**
 * True when the facts are older than usableDays(), or the chart has a discharge
 * date later than the facts. A packet with no facts date is never stale.
 */
export function isStale(
  packet: Pick<DischargePhotoPacket, 'factsBuiltAt' | 'reviewedAt'>,
  chart: Pick<ChartSnapshot, 'dischargeDate'>,
  now: Date,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const built = factsDateMs(packet);
  if (built === null) return false;
  if (now.getTime() - built > usableDays(env) * DAY_MS) return true;
  const discharge = ms(chart.dischargeDate);
  return discharge !== null && discharge > built;
}

export function isUsable(
  packet: DischargePhotoPacket,
  chart: Pick<ChartSnapshot, 'dischargeDate'>,
  now: Date,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (packet.status !== 'ready') return false;
  if (packet.reviewStatus === 'rejected') return false;
  const reviewed = packet.reviewStatus === 'reviewed' || packet.reviewStatus === 'corrected';
  if (packet.identityCheck === 'mismatch' && !reviewed) return false;
  return !isStale(packet, chart, now, env);
}

/** `(corrected_facts ?? facts).facts`, keeping only verified, not suspicious, no conflict. */
export function usableFacts(packet: Pick<DischargePhotoPacket, 'facts' | 'correctedFacts'>): PhotoFact[] {
  const doc = packet.correctedFacts ?? packet.facts;
  const facts = doc?.facts ?? [];
  return facts.filter((f) => f.verified === true && !f.suspicious && !f.conflict);
}

/** The facts for one tool section (`overview` = hospital + discharge_date). */
export function sectionFacts(facts: PhotoFact[], toolSection: ToolSection): PhotoFact[] {
  const sections = TOOL_SECTION_TO_FACT_SECTIONS[toolSection] ?? [];
  return facts.filter((f) => sections.includes(f.section));
}

// ============================================================================
// Photo state
// ============================================================================

/** Expired in effect even if the sweep has not run yet. */
function isEffectivelyExpired(p: DischargePhotoPacket, nowMs: number): boolean {
  if (p.status === 'requested') {
    const at = ms(p.requestedAt) ?? ms(p.createdAt) ?? 0;
    return nowMs - at > REQUEST_OPEN_MS;
  }
  if (p.status === 'needs_retake') {
    const at = ms(p.lastPageAt) ?? ms(p.createdAt) ?? 0;
    return nowMs - at > NEEDS_RETAKE_EXPIRY_MS;
  }
  return false;
}

function declineAtMs(p: DischargePhotoPacket): number {
  return Math.max(ms(p.createdAt) ?? 0, ms(p.updatedAt) ?? 0);
}

/**
 * The patient's photo state and the packet that decided it. `packets` is newest
 * first. Rejected reviews, expired and superseded packets are skipped; the first
 * remaining packet decides (a decline only within the 7-day cooldown).
 */
export function resolvePhotoState(
  packets: DischargePhotoPacket[],
  chart: Pick<ChartSnapshot, 'dischargeDate'>,
  now: Date,
  env: NodeJS.ProcessEnv = process.env
): { state: PhotoState; packet: DischargePhotoPacket | null } {
  const nowMs = now.getTime();
  for (const p of packets) {
    if (p.reviewStatus === 'rejected') continue;
    if (p.status === 'expired' || p.status === 'superseded') continue;
    if (isEffectivelyExpired(p, nowMs)) continue;
    switch (p.status) {
      case 'requested':
        return { state: 'requested', packet: p };
      case 'collecting':
      case 'reading':
        return { state: 'reading', packet: p };
      case 'ready':
        if (isUsable(p, chart, now, env)) return { state: 'ready', packet: p };
        if (isStale(p, chart, now, env)) return { state: 'stale', packet: p };
        return { state: 'held', packet: p };
      case 'needs_retake':
      case 'held':
      case 'failed':
        return { state: p.status, packet: p };
      case 'declined':
        if (nowMs - declineAtMs(p) <= DECLINE_COOLDOWN_MS) return { state: 'declined', packet: p };
        continue;
      default:
        continue;
    }
  }
  return { state: 'none', packet: null };
}

export function latestPhotoState(
  packets: DischargePhotoPacket[],
  chart: Pick<ChartSnapshot, 'dischargeDate'>,
  now: Date,
  env: NodeJS.ProcessEnv = process.env
): PhotoState {
  return resolvePhotoState(packets, chart, now, env).state;
}

/** The newest packet whose facts may be used. `packets` is newest first. */
export function newestUsablePacket(
  packets: DischargePhotoPacket[],
  chart: Pick<ChartSnapshot, 'dischargeDate'>,
  now: Date,
  env: NodeJS.ProcessEnv = process.env
): DischargePhotoPacket | null {
  return packets.find((p) => isUsable(p, chart, now, env)) ?? null;
}

/** A decline in the last 7 days with no packet requested or created after it. */
export function hasRecentDecline(packets: DischargePhotoPacket[], now: Date): boolean {
  const nowMs = now.getTime();
  let newestDecline: DischargePhotoPacket | null = null;
  for (const p of packets) {
    if (p.status !== 'declined') continue;
    if (!newestDecline || declineAtMs(p) > declineAtMs(newestDecline)) newestDecline = p;
  }
  if (!newestDecline) return false;
  const declinedAt = declineAtMs(newestDecline);
  if (nowMs - declinedAt > DECLINE_COOLDOWN_MS) return false;
  return !packets.some((p) => {
    if (p === newestDecline || p.id === newestDecline!.id) return false;
    const startedAt = Math.max(ms(p.createdAt) ?? 0, ms(p.requestedAt) ?? 0);
    return startedAt > declinedAt;
  });
}

export function canOfferPhotoRequest(state: PhotoState): boolean {
  return state === 'none' || state === 'stale';
}

/** A `requested` or `collecting` packet within 24 h, or a `needs_retake` packet within 72 h. */
export function hasOpenRequest(packets: DischargePhotoPacket[], now: Date): boolean {
  const nowMs = now.getTime();
  return packets.some((p) => {
    if (p.status === 'requested' || p.status === 'collecting') {
      return nowMs - lastActivityMs(p) <= REQUEST_OPEN_MS;
    }
    if (p.status === 'needs_retake') {
      const at = ms(p.lastPageAt) ?? ms(p.createdAt) ?? 0;
      return nowMs - at <= NEEDS_RETAKE_EXPIRY_MS;
    }
    return false;
  });
}

// ============================================================================
// Build outcome (plan 3.5 step 3)
// ============================================================================

export interface BuildPageSummary {
  status: 'succeeded' | 'failed' | 'skipped';
  error: string | null;
  hasText: boolean;
}

/**
 * The outcome of one build. `lastBuildOutcome` is the packet's
 * `last_build_outcome` before this build; only a plain 'needs_retake' counts
 * toward the second-retake rule ('heic' and 'not_paperwork' never do).
 */
export function decideBuildOutcome(i: {
  pages: BuildPageSummary[];
  facts: BuildFactsResult | null;
  lastBuildOutcome: string | null | undefined;
}): { status: 'ready' | 'needs_retake' | 'held' | 'failed'; reason: LastOutcomeReason | null } {
  const secondRetake = i.lastBuildOutcome === 'needs_retake';
  const retakeOrFail = (): { status: 'needs_retake' | 'failed'; reason: null } =>
    secondRetake ? { status: 'failed', reason: null } : { status: 'needs_retake', reason: null };

  const anyText = i.pages.some((p) => p.hasText);
  if (!anyText) {
    const failed = i.pages.filter((p) => p.status === 'failed');
    if (failed.length > 0 && failed.every((p) => p.error === 'not_paperwork')) {
      return { status: 'failed', reason: 'not_paperwork' };
    }
    if (failed.length > 0 && failed.every((p) => p.error === 'heic_unsupported')) {
      return { status: 'needs_retake', reason: 'heic' };
    }
    return retakeOrFail();
  }
  // Text but no facts result (should not happen): nothing usable.
  if (!i.facts) return retakeOrFail();
  if (i.facts.identityCheck === 'mismatch') return { status: 'held', reason: null };
  if (i.facts.usableCount <= 0) return retakeOrFail();
  return { status: 'ready', reason: null };
}

// ============================================================================
// Prompt summary
// ============================================================================

function ymdInZone(d: Date, timeZone: string): string {
  const fmt = (tz: string) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  try {
    return fmt(timeZone);
  } catch {
    return fmt('UTC');
  }
}

export function summarizeForPrompt(packet: DischargePhotoPacket, timeZone: string): PromptSummary {
  const facts = usableFacts(packet);
  const count = (...sections: FactSection[]) => facts.filter((f) => sections.includes(f.section)).length;
  const readOnMs =
    ms(packet.factsBuiltAt) ?? ms(packet.correctedFacts?.builtAt) ?? ms(packet.reviewedAt) ?? ms(packet.updatedAt) ?? 0;
  const allFacts = (packet.correctedFacts ?? packet.facts)?.facts ?? [];
  return {
    readOn: ymdInZone(new Date(readOnMs), timeZone),
    pages: packet.pageCount,
    checkedByCareTeam: packet.reviewStatus === 'reviewed' || packet.reviewStatus === 'corrected',
    counts: {
      medicines: count('medication'),
      followUps: count('follow_up'),
      warningSigns: count('warning_sign'),
      otherInstructions: count('instruction', 'restriction', 'diagnosis', 'allergy'),
    },
    hasConflicts: packet.conflictsCount > 0 || allFacts.some((f) => !!f.conflict),
  };
}

// ============================================================================
// Care-team corrections
// ============================================================================

export const FACT_SECTIONS: readonly FactSection[] = [
  'medication',
  'follow_up',
  'warning_sign',
  'instruction',
  'restriction',
  'diagnosis',
  'allergy',
  'hospital',
  'discharge_date',
];

/** Lowercase, collapse whitespace, trim. */
export function normalizeFactText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** sha1(section + normalized text), first 10 hex characters. */
export function photoFactId(section: FactSection, text: string): string {
  return createHash('sha1').update(section + normalizeFactText(text)).digest('hex').slice(0, 10);
}

/** The English directive suffixes the answer text uses (copy.ts DIRECTIVE_SUFFIX), longest first. */
const CORRECTION_DIRECTIVE_SUFFIXES: ReadonlyArray<{ suffix: string; directive: MedDirective }> = (
  Object.entries(DIRECTIVE_SUFFIX.en) as Array<[MedDirective, string]>
)
  .filter(([, suffix]) => suffix !== '')
  .map(([directive, suffix]) => ({ suffix: suffix.toLowerCase(), directive }))
  .sort((a, b) => b.suffix.length - a.suffix.length);

/**
 * A medication correction line may end with the same English suffix the answer
 * text uses: `(new)`, `(keep taking)`, `(changed)`, `(stop taking)` (any case).
 * The suffix sets the directive and is stripped; no suffix means 'unknown'.
 */
export function splitDirectiveSuffix(text: string): { text: string; directive: MedDirective } {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  for (const { suffix, directive } of CORRECTION_DIRECTIVE_SUFFIXES) {
    if (lower.endsWith(suffix)) {
      return { text: trimmed.slice(0, trimmed.length - suffix.length).trim(), directive };
    }
  }
  return { text: trimmed, directive: 'unknown' };
}

/**
 * Build `corrected_facts` from care-team lines: 1 to 80 entries, every entry a
 * known section and non-empty text of at most 300 characters (after trim and,
 * for a medication, after its directive suffix is stripped). Duplicate lines
 * (same id) are kept once. A medication line's trailing directive suffix sets
 * `directive` (see splitDirectiveSuffix); without one it is 'unknown'.
 */
export function factsFromCorrectionLines(
  lines: Array<{ section: FactSection; text: string }>,
  now: Date
): { ok: true; facts: DischargePhotoFacts } | { ok: false; error: 'invalid_correction' } {
  const bad = { ok: false as const, error: 'invalid_correction' as const };
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > CORRECTION_MAX_LINES) return bad;
  const facts: PhotoFact[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (!line || typeof line !== 'object') return bad;
    if (!FACT_SECTIONS.includes(line.section)) return bad;
    if (typeof line.text !== 'string') return bad;
    const split = line.section === 'medication' ? splitDirectiveSuffix(line.text) : null;
    const text = split ? split.text : line.text.trim();
    if (text.length === 0 || text.length > CORRECTION_LINE_MAX_CHARS) return bad;
    const id = photoFactId(line.section, text);
    if (seen.has(id)) continue;
    seen.add(id);
    const fact: PhotoFact = { id, section: line.section, text, verified: true, suspicious: false, source: 'care_team' };
    if (split) fact.directive = split.directive;
    facts.push(fact);
  }
  return {
    ok: true,
    facts: {
      version: 1,
      builtAt: now.toISOString(),
      language: 'other',
      pageCount: 0,
      truncated: false,
      facts,
      droppedUnverified: 0,
      suspiciousDropped: 0,
      nameOnPaper: null,
      mrnOnPaper: null,
    },
  };
}
