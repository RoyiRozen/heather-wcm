/**
 * Patient-sent discharge papers (FEATURE_DISCHARGE_PHOTOS): the pure halves of
 * the profile card and the review page. Labels, tones, grouping, correction
 * checks, when to poll, and which socket events matter. No DOM.
 *
 * Colors follow the brand rules in CLAUDE.md: High = deepened Coral on peach,
 * Watch = sand, Stable = sage; terminal states are neutral. No em dashes in
 * any copy here.
 */
import type {
  DischargePhotoUpdateEvent,
  FactSection,
  MedDirective,
  PacketStatus,
  PacketView,
  PhotoTone,
  ReviewStatus,
} from '../../api/discharge-photos';

export const CARD_TITLE = 'Discharge papers from the patient';
export const CARD_SUBTITLE = 'Photos the patient texted to Heather. Read by Heather, not from the hospital record.';
export const PAGE_TITLE = 'Patient-sent papers';
export const QUEUE_EMPTY = 'No patient-sent papers to review.';
export const BODY_PHOTO_ROW = "Photo of the patient's body. Heather did not look at it.";

export const STATUS_LABEL: Record<PacketStatus, string> = {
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

export const STATUS_TONE: Record<PacketStatus, PhotoTone> = {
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

export const REVIEW_LABEL: Record<ReviewStatus, string> = {
  unreviewed: 'Not reviewed',
  reviewed: 'Reviewed',
  corrected: 'Corrected',
  rejected: 'Rejected',
};

export const REVIEW_TONE: Record<ReviewStatus, PhotoTone> = {
  unreviewed: 'watch',
  reviewed: 'stable',
  corrected: 'stable',
  rejected: 'neutral',
};

export const TONE_COLORS: Record<PhotoTone, { color: string; bg: string }> = {
  high: { color: '#D2553F', bg: '#FBE7E0' },
  watch: { color: '#B57A43', bg: '#F8EADB' },
  stable: { color: '#4E8C73', bg: '#E5F0EA' },
  neutral: { color: '#5F6670', bg: '#EEF0F3' },
};

export const SECTION_ORDER: readonly FactSection[] = [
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

export const SECTION_LABEL: Record<FactSection, string> = {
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

/** Directive pills; `unknown` shows no pill. */
export const DIRECTIVE_LABEL: Partial<Record<MedDirective, string>> = {
  start: 'New',
  continue: 'Keep taking',
  change: 'Changed',
  stop: 'Stop',
};

export const DIRECTIVE_TONE: Partial<Record<MedDirective, { color: string; bg: string }>> = {
  start: { color: '#4E7BA6', bg: '#E6F1FB' },
  continue: { color: '#4E8C73', bg: '#E5F0EA' },
  change: { color: '#B57A43', bg: '#F8EADB' },
  stop: { color: '#D2553F', bg: '#FBE7E0' },
};

export const IDENTITY_LABEL = {
  matched: 'Name matches',
  mismatch: "Name on the papers doesn't match this patient",
  unknown: 'No name found on the papers',
} as const;

export function conflictText(chartValue: string): string {
  return `Differs from the chart (chart says: ${chartValue})`;
}

export function leftOutText(n: number): string {
  return `${n} line(s) left out because they could not be found on the page.`;
}

export function ignoredText(n: number): string {
  return `${n} line(s) ignored because they read like instructions to a computer.`;
}

export function questionText(question: string): string {
  return `The patient asked: ${question}`;
}

/** Group any facts by section, in display order; empty sections are dropped. */
export function groupFactsBySection<T extends { section: FactSection }>(
  facts: T[]
): Array<{ section: FactSection; label: string; facts: T[] }> {
  const groups: Array<{ section: FactSection; label: string; facts: T[] }> = [];
  for (const section of SECTION_ORDER) {
    const inSection = facts.filter((f) => f.section === section);
    if (inSection.length > 0) groups.push({ section, label: SECTION_LABEL[section], facts: inSection });
  }
  return groups;
}

export const CORRECTION_MAX_LINES = 80;
export const CORRECTION_LINE_MAX_CHARS = 300;
export const REVIEW_NOTE_MAX_CHARS = 500;

export type CorrectionLine = { section: FactSection; text: string };

/** One textarea per section, one fact per line; blank lines are dropped. */
export function correctionLinesFromDrafts(drafts: Partial<Record<FactSection, string>>): CorrectionLine[] {
  const lines: CorrectionLine[] = [];
  for (const section of SECTION_ORDER) {
    const raw = drafts[section];
    if (!raw) continue;
    for (const line of raw.split(/\r?\n/)) {
      const text = line.trim();
      if (text) lines.push({ section, text });
    }
  }
  return lines;
}

/**
 * The note a medicine line carries in a correction draft, so its directive
 * survives the round trip (the server's factsFromCorrectionLines reads these
 * exact English suffixes back). `unknown` has none.
 */
export const CORRECTION_DIRECTIVE_SUFFIX: Partial<Record<MedDirective, string>> = {
  start: '(new)',
  continue: '(keep taking)',
  change: '(changed)',
  stop: '(stop taking)',
};

function draftLine(fact: { section: FactSection; text: string; directive: MedDirective | null }): string {
  const suffix = fact.section === 'medication' && fact.directive ? CORRECTION_DIRECTIVE_SUFFIX[fact.directive] : undefined;
  if (!suffix) return fact.text;
  // Never add the note twice.
  if (fact.text.trim().toLowerCase().endsWith(suffix)) return fact.text;
  return `${fact.text} ${suffix}`;
}

/**
 * The drafts a correction starts from: the facts on screen, one per line, a
 * medicine with its directive note. A fact that differs from the chart is NOT
 * prefilled (see `chartConflictsFromPacket`): the reviewer retypes it on
 * purpose or it is dropped.
 */
export function draftsFromPacket(packet: Pick<PacketView, 'sections'>): Partial<Record<FactSection, string>> {
  const drafts: Partial<Record<FactSection, string>> = {};
  for (const group of packet.sections) {
    const lines = group.facts.filter((f) => !f.conflictNote).map((f) => draftLine({ ...f, section: group.section }));
    if (lines.length > 0) drafts[group.section] = lines.join('\n');
  }
  return drafts;
}

/** The facts left out of the drafts because they differ from the chart, by section, for read-only display. */
export function chartConflictsFromPacket(
  packet: Pick<PacketView, 'sections'>
): Partial<Record<FactSection, Array<{ id: string; text: string; note: string }>>> {
  const out: Partial<Record<FactSection, Array<{ id: string; text: string; note: string }>>> = {};
  for (const group of packet.sections) {
    const conflicts = group.facts
      .filter((f) => !!f.conflictNote)
      .map((f) => ({ id: f.id, text: f.text, note: f.conflictNote as string }));
    if (conflicts.length > 0) out[group.section] = conflicts;
  }
  return out;
}

/**
 * The same limits as the server's factsFromCorrectionLines: 1 to 80 lines,
 * each with a known section and 1 to 300 characters after trimming.
 */
export function validateCorrection(lines: CorrectionLine[]): { ok: true } | { ok: false; error: string } {
  if (!Array.isArray(lines) || lines.length === 0) return { ok: false, error: 'Add at least one line.' };
  if (lines.length > CORRECTION_MAX_LINES) {
    return { ok: false, error: `Keep it to ${CORRECTION_MAX_LINES} lines or fewer.` };
  }
  for (const line of lines) {
    if (!line || !SECTION_ORDER.includes(line.section)) return { ok: false, error: 'Every line needs a section.' };
    const text = typeof line.text === 'string' ? line.text.trim() : '';
    if (!text) return { ok: false, error: 'Remove the empty lines.' };
    if (text.length > CORRECTION_LINE_MAX_CHARS) {
      return { ok: false, error: `Each line can be at most ${CORRECTION_LINE_MAX_CHARS} characters.` };
    }
  }
  return { ok: true };
}

const POLL_ACTIVE_MS = 5_000;
const POLL_IDLE_MS = 60_000;
const POLL_STOP_AFTER_MS = 30 * 60_000;

/**
 * How long until the card checks back, or null to stop. 5 s while any packet
 * is collecting or reading; 60 s otherwise; stop 30 minutes after the newest
 * change. The socket carries live updates; polling covers a dropped socket
 * (its fallback mode does not replay custom events).
 */
export function nextPhotoPollDelayMs(
  packets: Array<Pick<PacketView, 'status' | 'createdAt' | 'updatedAt'>>,
  nowMs: number
): number | null {
  if (packets.some((p) => p.status === 'collecting' || p.status === 'reading')) return POLL_ACTIVE_MS;
  let newest = Number.NEGATIVE_INFINITY;
  for (const p of packets) {
    for (const stamp of [p.updatedAt, p.createdAt]) {
      const ms = Date.parse(stamp);
      if (Number.isFinite(ms) && ms > newest) newest = ms;
    }
  }
  if (!Number.isFinite(newest) || nowMs - newest > POLL_STOP_AFTER_MS) return null;
  return POLL_IDLE_MS;
}

/** True when a `discharge_photo:update` event is for this patient and a refetch is needed. */
export function applyPhotoEvent(patientId: string, event: DischargePhotoUpdateEvent | null | undefined): boolean {
  return Boolean(event && typeof event.patientId === 'string' && event.patientId === patientId);
}

/** "Oct 14, 2:05 PM" in the viewer's locale; '' for a bad date. */
export function formatPhotoTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
