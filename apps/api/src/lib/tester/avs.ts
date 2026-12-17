/**
 * Tester workflow: read one tester case's After Visit Summary text (the layout
 * all 15 tester PDFs share) into the in-page papers and the facts the chart
 * needs (Dec 2, 2026).
 *
 * Deterministic and pure: the text is what `npm run tester:case-text` stored
 * (pdf-parse + the parser clean-up). Every string it returns is copied from
 * that text: lines are only joined, never reworded (tests pin every word to
 * the PDF, for every case). A line it does not recognise is kept as a
 * paragraph, so nothing printed is dropped.
 */

export type AvsMedicationAction = 'start' | 'continue';

export interface AvsMedication {
  action: AvsMedicationAction;
  /** The label printed after the medicine: "START" or "CONTINUE". */
  actionLabel: string;
  name: string;
  strength: string;
  commonName: string;
  purpose: string;
  /** The directions as printed (joined from the wrapped lines). */
  instructions: string;
}

export type AvsBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'subheading'; text: string }
  | { kind: 'label'; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'bullets'; items: string[] }
  | { kind: 'checklist'; items: string[] }
  | { kind: 'changes'; groups: Array<{ label: string; items: string[] }>; footer: string }
  | { kind: 'place'; title: string; note: string; lines: string[] }
  | { kind: 'facts'; items: Array<{ label: string; value: string }> }
  | { kind: 'medications'; label: string; medications: AvsMedication[] }
  | { kind: 'contacts'; groups: Array<{ label: string; items: string[] }> };

export interface AvsPlace {
  name: string;
  note: string;
  address: string;
  phone: string;
}

export interface AvsDocument {
  pages: AvsBlock[][];
  footer: string;
  instructions: string;
  noNewMedications: boolean;
  attachments: string[];
  pharmacy: AvsPlace | null;
  primaryCare: AvsPlace | null;
  attending: string;
  reasonForVisit: string;
  diagnoses: string[];
  labs: string[];
  imaging: string[];
  medicationsGiven: string[];
  vitals: Array<{ label: string; value: string }>;
  whatsNext: string;
  nextSteps: string[];
  contacts: Array<{ label: string; items: string[] }>;
  safetySteps: string[];
  medications: AvsMedication[];
  careTitle: string;
  careSections: Array<{ title: string; text: string }>;
}

const FOOTER_RE = /^(Fictional patient and clinicians - educational example)(\d+)$/;

const HEADINGS = new Set([
  'Instructions',
  'Your medications',
  'Your medications have changed',
  'Read the attached information',
  "Today's Visit",
  "Today's Visit (continued)",
  "What's Next",
  'You are allergic to the following',
  'NYP Virtual Urgent Care',
  'Your Next Steps',
  'ED Providers for your hospitalization',
  'Additional Contact Information',
  'Discharge Medications Safety Steps',
  'Your Belongings',
  'Your Medication List',
  'Connect',
  'Attached Information',
]);

const LIST_SUBHEADINGS = new Set(['Lab Tests Completed', 'Imaging Tests', 'Medications Given']);
const CARE_SUBHEADINGS = new Set([
  'Your Care Instructions',
  'How can you care for yourself at home?',
  'What should you expect?',
  'When should you call for help?',
  'Follow-up care',
]);
const VITAL_LABELS = new Set(['Blood Pressure', 'Temperature', 'Pulse', 'Respiration', 'Oxygen Saturation']);
const PLACE_RE = /^(Pick up these medications at|Schedule an appointment with) (.+)$/;
const CHANGE_GROUP_RE = /^(START|CONTINUE|STOP|CHANGE) taking:$/;
const CHANGES_FOOTER = 'Review your updated medication list below.';
const NO_NEW = 'No new medications prescribed.';
const ADDRESS_RE = /\bNY \d{5}(-\d{4})?$/;
const PHONE_RE = /^\d{3}-\d{3}-\d{4}$/;
const MED_NAME_RE = /^([a-z][a-z-]*) (\d+(?:\.\d+)? MG .+)$/;
const MED_ACTIONS: Record<string, AvsMedicationAction> = { START: 'start', CONTINUE: 'continue' };
const PROVIDER_ROW_RE = /^(.+?, MD)(?:Yes|No)-([A-Z][a-z]+)(.+)$/;
const PROVIDER_HEADER = 'ProviderED ProvServiceRoleSpecialty';
/** A wrapped line of running text is longer than this; a paragraph's last line is shorter. */
const SHORT_LINE = 95;

function isBoundary(line: string): boolean {
  return (
    HEADINGS.has(line) ||
    LIST_SUBHEADINGS.has(line) ||
    CARE_SUBHEADINGS.has(line) ||
    VITAL_LABELS.has(line) ||
    PLACE_RE.test(line) ||
    / Care Instructions$/.test(line) ||
    /^IMPORTANT - /.test(line) ||
    /^Find a Physician at /.test(line) ||
    line === 'TAKE these medications' ||
    line === 'Diagnoses' ||
    line === 'Reason for Visit' ||
    line === 'Do' ||
    line === 'Read' ||
    line === NO_NEW ||
    CHANGE_GROUP_RE.test(line) ||
    /^You were seen by /.test(line)
  );
}

/** Join wrapped lines: a word broken at a hyphen keeps no space. */
function join(lines: string[]): string {
  return lines.reduce((text, line) => (!text ? line : text.endsWith('-') ? `${text}${line}` : `${text} ${line}`), '');
}

/**
 * Lines of running text → paragraphs. A short line closes a paragraph
 * (wrapped lines run to the page width; the last line of a paragraph is the
 * short one).
 */
function paragraphs(lines: string[]): string[] {
  const out: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    current.push(line);
    if (line.length < SHORT_LINE) {
      out.push(join(current));
      current = [];
    }
  }
  if (current.length) out.push(join(current));
  return out;
}

/** Items of a list: a new item starts at a line that does not start lower case. */
function items(lines: string[], startsItem: (line: string) => boolean = (line) => !/^[a-z]/.test(line)): string[] {
  const out: string[][] = [];
  for (const line of lines) {
    if (!out.length || startsItem(line)) out.push([line]);
    else out[out.length - 1].push(line);
  }
  return out.map(join);
}

function splitPages(rawText: string): { pages: string[][]; footer: string } {
  const pages: string[][] = [[]];
  let footer = '';
  for (const raw of rawText.split('\n')) {
    const line = raw.trim();
    const foot = FOOTER_RE.exec(line);
    if (foot) {
      footer = foot[1];
      pages.push([]);
      continue;
    }
    if (line) pages[pages.length - 1].push(line);
  }
  while (pages.length && pages[pages.length - 1].length === 0) pages.pop();
  return { pages, footer };
}

export function readAvs(rawText: string): AvsDocument {
  const { pages: pageLines, footer } = splitPages(rawText);
  const doc: AvsDocument = {
    pages: [],
    footer,
    instructions: '',
    noNewMedications: false,
    attachments: [],
    pharmacy: null,
    primaryCare: null,
    attending: '',
    reasonForVisit: '',
    diagnoses: [],
    labs: [],
    imaging: [],
    medicationsGiven: [],
    vitals: [],
    whatsNext: '',
    nextSteps: [],
    contacts: [],
    safetySteps: [],
    medications: [],
    careTitle: '',
    careSections: [],
  };

  for (const lines of pageLines) {
    const blocks: AvsBlock[] = [];
    let i = 0;
    /** The lines up to the next recognised line (or the page end). */
    const take = (): string[] => {
      const out: string[] = [];
      while (i < lines.length && !isBoundary(lines[i])) out.push(lines[i++]);
      return out;
    };
    let section = '';
    let vitals: Array<{ label: string; value: string }> | null = null;

    while (i < lines.length) {
      const line = lines[i];

      if (VITAL_LABELS.has(line)) {
        i++;
        const value = lines[i] && !isBoundary(lines[i]) ? lines[i++] : '';
        const item = { label: line, value };
        doc.vitals.push(item);
        if (vitals) vitals.push(item);
        else {
          vitals = [item];
          blocks.push({ kind: 'facts', items: vitals });
        }
        continue;
      }
      vitals = null;

      if (HEADINGS.has(line)) {
        i++;
        section = line;
        blocks.push({ kind: 'heading', text: line });
        if (line === 'Instructions') {
          doc.instructions = join(take());
          blocks.push({ kind: 'paragraph', text: doc.instructions });
        } else if (line === "What's Next") {
          doc.whatsNext = join(take());
          blocks.push({ kind: 'paragraph', text: doc.whatsNext });
        } else if (line === 'Additional Contact Information') {
          const groups: Array<{ label: string; items: string[] }> = [];
          for (const entry of take()) {
            const bullet = /^•\s*(.+)$/.exec(entry);
            const last = groups[groups.length - 1];
            if (bullet && last) last.items.push(bullet[1]);
            else if (PHONE_RE.test(entry) && last && last.items.length === 0) last.items.push(entry);
            else groups.push({ label: entry, items: [] });
          }
          doc.contacts = groups;
          blocks.push({ kind: 'contacts', groups });
        } else if (line === 'ED Providers for your hospitalization') {
          for (const entry of take()) {
            if (entry === PROVIDER_HEADER) continue;
            const row = PROVIDER_ROW_RE.exec(entry);
            if (row) {
              blocks.push({
                kind: 'facts',
                items: [
                  { label: 'Provider', value: row[1] },
                  { label: 'Role', value: row[2] },
                  { label: 'Specialty', value: row[3] },
                ],
              });
            } else blocks.push({ kind: 'paragraph', text: entry });
          }
        } else if (line === 'Your medications' || line === 'Your medications have changed') {
          // Handled line by line below (no-new line, the change groups, the footer).
        } else if (line === 'Read the attached information') {
          for (const entry of take()) {
            blocks.push({ kind: 'paragraph', text: entry });
          }
        } else {
          const text = take();
          for (const paragraph of paragraphs(text)) blocks.push({ kind: 'paragraph', text: paragraph });
          if (line === 'Discharge Medications Safety Steps') doc.safetySteps.push(...paragraphs(text));
        }
        continue;
      }

      if (line === NO_NEW) {
        i++;
        doc.noNewMedications = true;
        blocks.push({ kind: 'paragraph', text: line });
        continue;
      }

      if (CHANGE_GROUP_RE.test(line)) {
        const groups: Array<{ label: string; items: string[] }> = [];
        while (i < lines.length && CHANGE_GROUP_RE.test(lines[i])) {
          const group = { label: lines[i++], items: [] as string[] };
          while (i < lines.length && !CHANGE_GROUP_RE.test(lines[i]) && lines[i] !== CHANGES_FOOTER && !isBoundary(lines[i])) {
            group.items.push(lines[i++]);
          }
          groups.push(group);
        }
        const footerLine = lines[i] === CHANGES_FOOTER ? lines[i++] : '';
        blocks.push({ kind: 'changes', groups, footer: footerLine });
        continue;
      }

      const place = PLACE_RE.exec(line);
      if (place) {
        i++;
        const rest = take();
        const addressAt = rest.findIndex((entry) => ADDRESS_RE.test(entry));
        const note = join(addressAt >= 0 ? rest.slice(0, addressAt) : rest);
        const tail = addressAt >= 0 ? rest.slice(addressAt) : [];
        const entry: AvsPlace = {
          name: place[2],
          note,
          address: tail.find((t) => ADDRESS_RE.test(t)) ?? '',
          phone: tail.find((t) => PHONE_RE.test(t)) ?? '',
        };
        if (place[1].startsWith('Pick up')) doc.pharmacy = entry;
        else doc.primaryCare = entry;
        blocks.push({ kind: 'place', title: line, note, lines: tail });
        continue;
      }

      const seenBy = /^You were seen by (.+)$/.exec(line);
      if (seenBy) {
        i++;
        doc.attending = seenBy[1];
        blocks.push({ kind: 'paragraph', text: line });
        continue;
      }

      if (line === 'Reason for Visit') {
        i++;
        doc.reasonForVisit = join(take());
        blocks.push({ kind: 'facts', items: [{ label: line, value: doc.reasonForVisit }] });
        continue;
      }

      if (line === 'Diagnoses') {
        i++;
        blocks.push({ kind: 'label', text: line });
        doc.diagnoses = items(take(), (entry) => entry.startsWith('•')).map((entry) => entry.replace(/^•\s*/, ''));
        blocks.push({ kind: 'bullets', items: doc.diagnoses });
        continue;
      }

      if (LIST_SUBHEADINGS.has(line)) {
        i++;
        const list = items(take());
        if (line === 'Lab Tests Completed') doc.labs = list;
        else if (line === 'Imaging Tests') doc.imaging = list;
        else doc.medicationsGiven = list;
        blocks.push({ kind: 'subheading', text: line }, { kind: 'bullets', items: list });
        continue;
      }

      if (line === 'Do' || line === 'Read') {
        i++;
        blocks.push({ kind: 'label', text: line });
        const rest = take();
        const checks = rest.filter((entry) => !/^•/.test(entry));
        const bullets = rest.filter((entry) => /^•/.test(entry)).map((entry) => entry.replace(/^•\s*/, ''));
        const list = items(checks, (entry) => entry.startsWith('[ ]')).map((entry) => entry.replace(/^\[ \]\s*/, ''));
        if (line === 'Do') doc.nextSteps = list;
        else doc.attachments = bullets;
        blocks.push({ kind: 'checklist', items: list });
        if (bullets.length) blocks.push({ kind: 'bullets', items: bullets });
        continue;
      }

      if (line === 'TAKE these medications') {
        i++;
        const medications: AvsMedication[] = [];
        while (i < lines.length && MED_NAME_RE.test(lines[i])) {
          const [, name, strength] = MED_NAME_RE.exec(lines[i++]) as RegExpExecArray;
          const known = lines[i]?.match(/^Commonly known as: (.+)$/);
          if (known) i++;
          const purpose = lines[i]?.match(/^For: (.+)$/);
          if (purpose) i++;
          const directions: string[] = [];
          while (i < lines.length && !(lines[i] in MED_ACTIONS) && !isBoundary(lines[i]) && !MED_NAME_RE.test(lines[i])) {
            directions.push(lines[i++]);
          }
          const actionLabel = lines[i] in MED_ACTIONS ? lines[i++] : '';
          if (!actionLabel) throw new Error(`Tester case: medicine ${name} has no START / CONTINUE label`);
          medications.push({
            action: MED_ACTIONS[actionLabel],
            actionLabel,
            name,
            strength,
            commonName: known?.[1] ?? '',
            purpose: purpose?.[1] ?? '',
            instructions: join(directions),
          });
        }
        doc.medications = medications;
        blocks.push({ kind: 'medications', label: line, medications });
        continue;
      }

      if (/ Care Instructions$/.test(line)) {
        i++;
        doc.careTitle = line;
        blocks.push({ kind: 'subheading', text: line });
        continue;
      }

      if (CARE_SUBHEADINGS.has(line)) {
        i++;
        const text = join(take());
        doc.careSections.push({ title: line, text });
        blocks.push({ kind: 'subheading', text: line }, { kind: 'paragraph', text });
        continue;
      }

      if (/^IMPORTANT - /.test(line)) {
        i++;
        blocks.push({ kind: 'subheading', text: line });
        const text = take();
        doc.safetySteps.push(...paragraphs(text));
        for (const paragraph of paragraphs(text)) blocks.push({ kind: 'paragraph', text: paragraph });
        continue;
      }

      // Anything else (e.g. "Find a Physician at NYP: ..."): kept as printed.
      i++;
      const text = [line, ...take()];
      for (const paragraph of paragraphs(text)) blocks.push({ kind: 'paragraph', text: paragraph });
      void section;
    }
    doc.pages.push(blocks);
  }
  return doc;
}
