/**
 * The Discharge document card's pure halves (ED session P1-2): when the card
 * shows, how a follow-up and a medicine read, and the change pill colors. No
 * DOM. A missing value reads "Not recorded" (or "<field> not recorded"), never
 * a guess (CLAUDE.md "Patient data").
 */
import type {
  DischargeDocument,
  DischargeDocumentFollowUp,
  DischargeDocumentMedication,
  DischargeMedicationChange,
  DischargePaperFollowUp,
  DischargePaperHelpContact,
  DischargePaperMedication,
  DischargePaperPharmacy,
} from '../../api';

export const NOT_RECORDED = 'Not recorded';
/** The server's word for a medicine line with no strength (discharge-document-view.ts). */
export const DOSE_NOT_RECORDED = 'Dose not recorded';

/** Only a patient with a document on file gets the card. */
export function shouldShowDischargeDocument(doc: DischargeDocument | null | undefined): doc is DischargeDocument {
  return Boolean(doc?.hasDocument);
}

export const CHANGE_LABEL: Record<DischargeMedicationChange, string> = {
  start: 'New',
  continue: 'Continue',
  change: 'Changed',
  stop: 'Stop',
};

/**
 * Warm brand palette (CLAUDE.md): deepened Sky for new, sage for continue, sand
 * for changed, deepened Coral for stop. Pale tints are fills only.
 */
export const CHANGE_TONE: Record<DischargeMedicationChange, { color: string; bg: string }> = {
  start: { color: '#4E7BA6', bg: '#E6F1FB' },
  continue: { color: '#4E8C73', bg: '#E5F0EA' },
  change: { color: '#B57A43', bg: '#F8EADB' },
  stop: { color: '#D2553F', bg: '#FBE7E0' },
};

export function medicationDirections(med: DischargeDocumentMedication): string {
  return med.directions?.trim() || 'Directions not recorded';
}

export interface FollowUpLines {
  /** Who / what the visit is with. */
  title: string;
  /** When, where and the phone, as recorded; "Date not recorded" when there is no date. */
  detail: string | null;
}

/** One follow-up as a title line and a detail line, from recorded fields only. */
export function formatFollowUp(followUp: DischargeDocumentFollowUp): FollowUpLines {
  if (followUp.text?.trim()) return { title: followUp.text.trim(), detail: null };

  const title = [followUp.specialty, followUp.provider].filter(Boolean).join(' · ') || 'Follow-up visit';
  const when = [followUp.date, followUp.time].filter(Boolean).join(' ') || 'Date not recorded';
  const detail = [when, followUp.location, followUp.phone].filter(Boolean).join(' · ');
  return { title, detail };
}

/** "Uploaded Sep 28, 2026", or null when the upload time is unknown. */
export function formatUploadedAt(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return `Uploaded ${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`;
}

/** Heading for the collapsed original-text section. */
export function originalTextLabel(doc: DischargeDocument): string {
  return doc.rawTextSource === 'entered_instructions' ? 'Discharge instructions as entered' : 'Original text';
}

// ---------------------------------------------------------------------------
// Paper facts (paper facts PLAN 3.12.5): what a checked read of the papers kept,
// shown read-only so the care team sees what Heather knows. Every value is shown
// as stored, never reformatted; a phone is shown only when the paper facts hold
// it; a section with nothing in it is not rendered (never "Not recorded").
// ---------------------------------------------------------------------------

/** Lower case, accents off, anything that is not a letter or digit becomes a space. */
export function foldName(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function unique(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((v): v is string => Boolean(v)))];
}

/** A list row's names: as written, without a bracketed part, and the bracketed part ("furosemide (LASIX)"). */
function listNameKeys(name: string): string[] {
  const bracketed = [...name.matchAll(/[([]([^)\]]+)[)\]]/g)].map((m) => foldName(m[1]));
  return unique([foldName(name), foldName(name.replace(/[([][^)\]]*[)\]]/g, ' ')), ...bracketed]);
}

/** A paper medicine's names: its printed name and every other name the papers give it. */
function paperNameKeys(med: DischargePaperMedication): string[] {
  return unique([foldName(med.name), ...med.commonNames.map(foldName)]);
}

/**
 * The one extra line under a medicine, from the parts that exist:
 * "Also called Entresto · Signed by Rohan K Mehta · Last given 1 tablet on
 * September 14, 2026 9:03 AM". Null when the papers give none of them.
 */
export function paperFactsMedicineLine(med: DischargePaperMedication): string | null {
  const parts: string[] = [];
  if (med.commonNames.length > 0) parts.push(`Also called ${med.commonNames.join(', ')}`);
  if (med.signedBy) parts.push(`Signed by ${med.signedBy}`);
  const dose = med.lastGiven?.dose;
  const at = med.lastGiven?.at;
  if (dose && at) parts.push(`Last given ${dose} on ${at}`);
  else if (dose) parts.push(`Last given ${dose}`);
  else if (at) parts.push(`Last given on ${at}`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export interface MedicineRow {
  med: DischargeDocumentMedication;
  /** The paper-facts line under the directions, or null. */
  detail: string | null;
  /** True for a medicine only the papers list (added at the end of the list). */
  fromPapers: boolean;
}

function paperOnlyMedication(med: DischargePaperMedication): DischargeDocumentMedication {
  return {
    name: med.name,
    dose: med.strength ?? DOSE_NOT_RECORDED,
    directions: med.instructions ?? null,
    change: med.action === 'unknown' ? null : med.action,
  };
}

/**
 * The Medicines list: today's rows in today's order, each with the line from the
 * paper medicine of the same name (folded; the papers' other names count, so a
 * typed "Entresto" matches "sacubitril-valsartan"), then every paper medicine
 * that matched no row, with its own pill. Each paper medicine is used once.
 */
export function medicineRows(doc: DischargeDocument): MedicineRow[] {
  const paper = doc.paperFacts?.medications ?? [];
  const used = new Set<number>();
  const rows: MedicineRow[] = doc.parsed.medications.map((med) => {
    const keys = listNameKeys(med.name);
    const index = paper.findIndex((p, i) => !used.has(i) && paperNameKeys(p).some((k) => keys.includes(k)));
    if (index < 0) return { med, detail: null, fromPapers: false };
    used.add(index);
    return { med, detail: paperFactsMedicineLine(paper[index]), fromPapers: false };
  });
  paper.forEach((p, i) => {
    if (!used.has(i)) rows.push({ med: paperOnlyMedication(p), detail: paperFactsMedicineLine(p), fromPapers: true });
  });
  return rows;
}

export type PaperFollowUpKind = DischargePaperFollowUp['kind'];

export const FOLLOW_UP_KIND_LABEL: Record<PaperFollowUpKind, string> = {
  visit: 'Visit',
  referral: 'Referral',
};

/**
 * Neutral Sky and Lavender tints (not statuses); text in the deepened shade, at
 * least 4.5:1 (the test computes it). Referral is the palette's lavender 800 on
 * lavender 100 (tailwind.config.js).
 */
export const FOLLOW_UP_KIND_TONE: Record<PaperFollowUpKind, { color: string; bg: string }> = {
  visit: { color: '#33526f', bg: '#EAF6FF' },
  referral: { color: '#4a4971', bg: '#ededf6' },
};

export interface FollowUpRow {
  lines: FollowUpLines;
  /** Visit or Referral, from the matching paper follow-up; null when none matched. */
  kind: PaperFollowUpKind | null;
}

/** 10 US digits (a leading 1 dropped), or null. */
function phoneDigits(value: string | null | undefined): string | null {
  if (!value) return null;
  let digits = value.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  return digits.length === 10 ? digits : null;
}

const TITLE_LEAD = /^(?:referral to|refer to|follow up visit with|follow up with|visit with)\s+/;

function paperFollowUpKeys(followUp: DischargePaperFollowUp): string[] {
  const title = followUp.title ? foldName(followUp.title) : '';
  return unique([
    followUp.provider && foldName(followUp.provider),
    followUp.department && foldName(followUp.department),
    followUp.place && foldName(followUp.place),
    title,
    title.replace(TITLE_LEAD, ''),
  ]);
}

/** Whether a paper follow-up is the same visit as a row: same phone, or a name, specialty or place in common. */
function followUpMatches(row: DischargeDocumentFollowUp, paper: DischargePaperFollowUp): 'phone' | 'name' | null {
  const paperPhone = phoneDigits(paper.phone);
  const keys = paperFollowUpKeys(paper);
  if (row.text?.trim()) {
    const text = ` ${foldName(row.text)} `;
    if (paperPhone && (row.text.replace(/\D/g, '').includes(paperPhone))) return 'phone';
    return keys.some((k) => text.includes(` ${k} `)) ? 'name' : null;
  }
  if (paperPhone && phoneDigits(row.phone) === paperPhone) return 'phone';
  const rowKeys = unique([row.provider, row.specialty, row.location].map((v) => (v ? foldName(v) : null)));
  return rowKeys.some((k) => keys.includes(k)) ? 'name' : null;
}

/** True when `part` already reads inside `title` (folded, whole words). */
function inTitle(part: string, title: string | undefined): boolean {
  if (!title) return false;
  return ` ${foldName(title)} `.includes(` ${foldName(part)} `);
}

/**
 * One paper follow-up as a title line and a detail line, values as stored:
 * the printed title (else department and provider, else the place), then the
 * date and time (or the printed window), the provider and department when the
 * title does not already say them, the place, and the paper phone. Only the
 * parts that exist; no "not recorded" filler.
 */
export function paperFollowUpLines(followUp: DischargePaperFollowUp): FollowUpLines {
  const title =
    followUp.title ||
    [followUp.department, followUp.provider].filter(Boolean).join(' · ') ||
    followUp.place ||
    'Follow-up visit';
  const when = [followUp.date, followUp.time].filter(Boolean).join(' ') || followUp.window || null;
  const who = followUp.title
    ? [followUp.provider, followUp.department].filter(
        (part): part is string => typeof part === 'string' && part.length > 0 && !inTitle(part, followUp.title)
      )
    : [];
  const place = followUp.place && followUp.place !== title ? followUp.place : null;
  const detail = [when, ...who, place, followUp.phone].filter(Boolean).join(' · ');
  return { title, detail: detail || null };
}

/**
 * The Follow-up list.
 * - The stored parse has follow-ups: today's list, each row with a Visit or
 *   Referral pill when exactly one paper follow-up is the same visit (a phone
 *   match first, then names), and that paper follow-up's phone when the row has
 *   none. An unclear match (two candidates) adds nothing, so a row never gets
 *   another office's number.
 * - The parse has none but the paper facts hold some: the paper follow-ups, in
 *   page order, each with its pill (so the section never says "Not recorded"
 *   while Heather knows the visits).
 */
export function followUpRows(doc: DischargeDocument): FollowUpRow[] {
  const paper = doc.paperFacts?.followUps ?? [];
  if (doc.parsed.followUps.length === 0) {
    return paper.map((p) => ({ lines: paperFollowUpLines(p), kind: p.kind }));
  }
  const used = new Set<number>();
  return doc.parsed.followUps.map((followUp) => {
    const candidates = paper
      .map((p, i) => ({ i, how: used.has(i) ? null : followUpMatches(followUp, p) }))
      .filter((c) => c.how !== null);
    const byPhone = candidates.filter((c) => c.how === 'phone');
    const pick = byPhone.length === 1 ? byPhone[0] : byPhone.length === 0 && candidates.length === 1 ? candidates[0] : null;
    if (!pick) return { lines: formatFollowUp(followUp), kind: null };
    used.add(pick.i);
    const match = paper[pick.i];
    if (followUp.text?.trim()) {
      // A one-line row "has a phone" when its text already holds any phone-like number.
      const lines = formatFollowUp(followUp);
      const textHasPhone = /\d{3}\D?\d{4}/.test(followUp.text);
      return {
        lines: { title: lines.title, detail: !textHasPhone && match.phone ? match.phone : lines.detail },
        kind: match.kind,
      };
    }
    const phone = followUp.phone ?? match.phone ?? null;
    return { lines: formatFollowUp({ ...followUp, phone }), kind: match.kind };
  });
}

/** Adds a period unless the value already ends with one (or ! or ?). */
function sentence(value: string): string {
  return /[.!?]$/.test(value) ? value : `${value}.`;
}

/** "{name}, {address}. Phone {phone}. Medicines sent there: {list}." from the parts that exist. */
export function pharmacyLine(pharmacy: DischargePaperPharmacy): string {
  const parts = [sentence(pharmacy.address ? `${pharmacy.name}, ${pharmacy.address}` : pharmacy.name)];
  if (pharmacy.phone) parts.push(sentence(`Phone ${pharmacy.phone}`));
  if (pharmacy.medications.length > 0) parts.push(sentence(`Medicines sent there: ${pharmacy.medications.join(', ')}`));
  return parts.join(' ');
}

export interface PaperFactsSectionItem {
  primary: string;
  /** A phone number as stored, shown after the primary text; null when the item is one line. */
  phone: string | null;
}

export interface PaperFactsSection {
  key: 'pickUp' | 'help' | 'other';
  label: string;
  items: PaperFactsSectionItem[];
}

export const PAPER_FACTS_SECTION_LABEL: Record<PaperFactsSection['key'], string> = {
  pickUp: 'Pick up medicines',
  help: 'Where to get help',
  other: 'Other contacts',
};

/**
 * The new sections at the end of the card's right column, each only when it has
 * something to show: pharmacies, help numbers, other named contacts.
 */
export function paperFactsSections(doc: DischargeDocument): PaperFactsSection[] {
  const facts = doc.paperFacts;
  if (!facts) return [];
  const sections: PaperFactsSection[] = [
    {
      key: 'pickUp',
      label: PAPER_FACTS_SECTION_LABEL.pickUp,
      items: facts.pharmacies.map((p) => ({ primary: pharmacyLine(p), phone: null })),
    },
    {
      key: 'help',
      label: PAPER_FACTS_SECTION_LABEL.help,
      items: facts.helpContacts.map((c) => ({ primary: c.label, phone: c.phone })),
    },
    {
      key: 'other',
      label: PAPER_FACTS_SECTION_LABEL.other,
      items: facts.otherContacts.map((c) => ({ primary: c.place ? `${c.name}, ${c.place}` : c.name, phone: c.phone })),
    },
  ];
  return sections.filter((s) => s.items.length > 0);
}

// ---------------------------------------------------------------------------
// Referrals: one contact directory — who to reach and the right number — drawn
// from the discharge document. Referrals and follow-up visits (the specialist,
// physician or PCP to contact), the facility help lines (e.g. the ED or the
// questions number), and any other named contact. Each row carries its phone
// when the papers gave one. With paper facts off, the parsed follow-ups that
// name a contact stand in. The number is never invented — only what the papers
// printed is shown.
// ---------------------------------------------------------------------------

export interface ReferralContact {
  /** Who to reach: a provider, a place, or a facility line. */
  name: string;
  /** A short tag — "Referral", "Follow-up", or the help line's purpose; null if none. */
  role: string | null;
  /** The number as printed, or null when the papers gave none. */
  phone: string | null;
  /** When / reason / place, with the phone kept out (it has its own column); null when none. */
  detail: string | null;
}

const HELP_PURPOSE_LABEL: Record<DischargePaperHelpContact['purpose'], string> = {
  questions: 'Questions or results',
  hospital_main: 'Hospital',
  patient_services: 'Patient services',
  care_coordination: 'Care coordination',
  other: 'Contact',
};

/** A paper follow-up's who/when/reason as name + detail, with the phone kept out. */
function followUpContactParts(f: DischargePaperFollowUp): { name: string; detail: string | null } {
  const name =
    f.title || [f.department, f.provider].filter(Boolean).join(' · ') || f.place || 'Follow-up visit';
  const when = [f.date, f.time].filter(Boolean).join(' ') || f.window || null;
  const place = f.place && f.place !== name ? f.place : null;
  const detail = [when, f.reason, place].filter(Boolean).join(' · ') || null;
  return { name, detail };
}

/**
 * The Referrals directory. Referrals come first, then the other follow-up
 * visits, then the facility help lines, then other named contacts. De-duplicated
 * by number when there is one, else by name, so the same office is never listed
 * twice. With paper facts off, the parsed follow-ups that name a contact are the
 * directory.
 */
export function referralContacts(doc: DischargeDocument): ReferralContact[] {
  const facts = doc.paperFacts;
  const rows: ReferralContact[] = [];

  if (facts) {
    const ordered = [...facts.followUps].sort((a, b) =>
      a.kind === b.kind ? 0 : a.kind === 'referral' ? -1 : 1
    );
    for (const f of ordered) {
      const { name, detail } = followUpContactParts(f);
      rows.push({ name, role: FOLLOW_UP_KIND_LABEL[f.kind], phone: f.phone ?? null, detail });
    }
    for (const c of facts.helpContacts) {
      rows.push({ name: c.label, role: HELP_PURPOSE_LABEL[c.purpose], phone: c.phone, detail: null });
    }
    for (const c of facts.otherContacts) {
      rows.push({ name: c.place ? `${c.name}, ${c.place}` : c.name, role: 'Contact', phone: c.phone, detail: null });
    }
  } else {
    for (const f of doc.parsed.followUps) {
      const name = [f.specialty, f.provider].filter(Boolean).join(' · ') || f.text?.trim() || null;
      // A bare one-line note with no number and no provider is not a contact.
      if (!name || (!f.phone && !f.specialty && !f.provider)) continue;
      const when = [f.date, f.time].filter(Boolean).join(' ') || null;
      const detail = [when, f.location].filter(Boolean).join(' · ') || null;
      rows.push({ name, role: 'Follow-up', phone: f.phone ?? null, detail });
    }
  }

  const seenPhone = new Set<string>();
  const seenName = new Set<string>();
  const out: ReferralContact[] = [];
  for (const row of rows) {
    const pk = phoneDigits(row.phone);
    const nk = row.name.toLowerCase();
    if (pk && seenPhone.has(pk)) continue; // same number already listed
    if (!pk && seenName.has(nk)) continue; // same name, no number, already listed
    if (pk) seenPhone.add(pk);
    seenName.add(nk);
    out.push(row);
  }
  return out;
}
