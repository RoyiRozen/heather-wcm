/**
 * Promote discharge-summary medications into reconciled `medications` rows.
 *
 * Two stores exist and never agreed. The discharge parser writes free-text
 * medication strings into `patients.case_context.medications`; the Medications
 * tab and every call-context path read the `medications` table
 * (patient-context-loader: "Current medications must come only from reconciled
 * active medication rows"). Nothing ever moved data between them, so a patient
 * discharged on furosemide had no diuretic row — the drug was in their chart
 * text, absent from the tab, and absent from what Heather asks about.
 *
 * That read-side rule is correct and stays: a discharge list mixes START and STOP
 * directions, and rendering it raw would show stopped drugs as current. This
 * module does the reconciliation the rule presumes has happened — parsing the
 * strings, honouring STOP, and refusing anything it cannot parse confidently
 * rather than inventing a dose.
 */

/**
 * What the discharge document said to do with a drug (0073 / MED-21).
 * `undefined` means the line carried no directive — which is NOT the same as
 * 'start'. An unmarked drug must never be introduced to the patient as new.
 */
export type DischargeDirective = 'start' | 'continue' | 'change' | 'stop';

/** A discharge line broken into the columns the medications table stores. */
export interface ParsedDischargeMedication {
  medicationName: string;
  dosage?: string;
  frequency?: string;
  /** STOP-marked lines are parsed but must never become active rows. */
  discontinued: boolean;
  /**
   * The directive the line carried, recorded rather than discarded. Heather
   * introduced a years-old medication as "new" on the Aug 7 re-test precisely
   * because this was stripped and thrown away.
   */
  direction?: DischargeDirective;
}

const STOP_MARKERS = /(—|-|–)?\s*\bSTOP(PED)?\b\s*$/i;
/** Directives that are not part of the sig and must not land in `frequency`. */
const NON_SIG_MARKERS = /(—|-|–)?\s*\b(START(ED)?|CONTINUE[D]?|NEW|UNCHANGED|CHANGE[D]?|INCREASE[D]?|DECREASE[D]?|ADJUST(ED)?)\b\s*$/i;

/** Map a stripped marker onto the stored directive. */
function directiveFromMarker(marker: string | undefined): DischargeDirective | undefined {
  if (!marker) return undefined;
  const word = marker.replace(/[—–-]/g, '').trim().toUpperCase();
  if (/^STOP/.test(word)) return 'stop';
  if (/^(START|NEW)/.test(word)) return 'start';
  if (/^(CONTINUE|UNCHANGED)/.test(word)) return 'continue';
  if (/^(CHANGE|INCREASE|DECREASE|ADJUST)/.test(word)) return 'change';
  return undefined;
}

/**
 * A line that opens with a dose form, a route, or a schedule is directions
 * orphaned from its drug — the shape the comma-split bug produced — and must not
 * become a medication named "1 tablet" or "by mouth once daily". No real drug
 * name starts with any of these.
 */
const ORPHAN_DIRECTIONS = new RegExp(
  '^\\s*\\d*\\s*(?:' +
    [
      'tablets?', 'capsules?', 'pills?', 'tabs?', 'caps?', 'puffs?', 'units?',
      'patch(?:es)?', 'injections?', 'ml', 'drops?',
      'by mouth', 'orally', 'po', 'subcutaneous(?:ly)?', 'topically', 'inhaled',
      'take', 'once', 'twice', 'three times', 'four times', 'every',
      'daily', 'nightly', 'weekly', 'at bedtime', 'as needed', 'prn',
    ].join('|') +
    ')\\b',
  'i'
);

/**
 * A line that is entirely a bracketed annotation — the discharge document's
 * explanation of the drug on the line above ("[NEW – blood thinner …]",
 * "[Dose increased for this admission …]"). Never a medication itself.
 */
const NOTE_ONLY = /^[[(][^\])]*[\])]?\s*$/;

/**
 * A trailing prose fragment from a wrapped line — "dangerous with AKI, CKD,
 * and HFrEF.", "replaced by Entresto. Do not take both.", "then return to",
 * "give with food to reduce nausea".
 *
 * Two independent signals, both required to be safe:
 *   1. It begins lower-case. Every real drug line in a discharge summary is
 *      capitalised (or is an all-caps directive already stripped above).
 *   2. It carries no dose. A lower-case line WITH a strength is more likely a
 *      genuine entry typed casually ("furosemide 40 mg daily") and is kept.
 */
const SENTENCE_FRAGMENT = /^[a-z]/;

/**
 * A section placeholder or an instruction addressed to the patient, occupying
 * a line where a drug would go. "None", "None at this time", "No medications
 * are being permanently stopped", "COMPLETE ALL 7 DAYS", "Any prior
 * anticoagulant if you were on one …".
 *
 * These parsed cleanly into medications literally named "None" and "COMPLETE
 * ALL 7 DAYS", which the med walk then read to the patient as prescriptions.
 */
const NOT_A_DRUG = new RegExp(
  '^(?:' +
    [
      'none\\b.*',
      'no (?:medications?|new medications?|changes?|diuretic|other)\\b.*',
      'n/?a\\b.*',
      'complete all\\b.*',
      'continue all\\b.*',
      'any (?:prior|other|previous)\\b.*',
      'no changes?\\b.*',
    ].join('|') +
    ')$',
  'i'
);

/**
 * "40 mg", "24-26 mg", "20 mEq", "0.5 mcg", "12.5mg", "800/160 mg", "0.5%",
 * "2 puffs".
 *
 * The `[-/]` group matters: without it a combination strength splits, leaving
 * "Sulfamethoxazole/Trimethoprim (Bactrim DS) 800/" as a drug name and "160 mg"
 * as its dose. `%` is matched without a trailing \b because it is not a word
 * character.
 */
const DOSE_PATTERN = new RegExp(
  '\\b(\\d+(?:\\.\\d+)?(?:\\s*[-/]\\s*\\d+(?:\\.\\d+)?)*\\s*' +
    '(?:(?:mg|mcg|g|ml|mEq|units?|IU|puffs?|tablets?|capsules?)\\b|%))',
  'i'
);

/** Sig text that follows the dose: route, schedule, duration. */
const FREQUENCY_PATTERN =
  /\b((?:\d+\s+)?(?:tablet|capsule|pill|tab|cap)s?\s+)?(?:by mouth|orally|po|subcutaneous(?:ly)?|topically|inhaled)?[^.]*?\b(once|twice|three times|four times|every|daily|nightly|weekly|at bedtime|as needed|prn|BID|TID|QID|QD|QHS)\b[^.]*/i;

/**
 * List punctuation a document uses to introduce a medication line: bullets,
 * numbering, and markdown emphasis. Stripped from the FRONT of a segment only —
 * a hyphen mid-name ("Sulfamethoxazole-Trimethoprim") is part of the drug.
 *
 * This is not cosmetic. `repositoryDedupeKey` buckets on the first whitespace
 * token, so a leading "•" made every bulleted drug on a discharge list share
 * the key "•" — and `dedupeByNameForPatient` hard-deletes all but one row per
 * bucket. A 12-medication bulleted list survived as ONE medication row, which
 * is why Heather had no medications to walk on the Clinical Studio scenarios
 * whose profiles use "•" (S01, S04, S05, S07–S10).
 */
const LIST_PREFIX = /^[\s,;:—–\-*•·◦‣⁃∙]+|^\s*\(?\d{1,2}[.)]\s+/;

function cleanSegment(value: string): string {
  let out = value.replace(/\s+/g, ' ');
  let previous: string;
  // Strip repeatedly: "• 1. Furosemide" and "**• Furosemide" both occur.
  do {
    previous = out;
    out = out.replace(LIST_PREFIX, '');
  } while (out !== previous);
  // ED pilot program (F7): a wrapped list leaves a dangling conjunction
  // ("Acetaminophen (Tylenol), or"); it is not part of the drug's name.
  do {
    previous = out;
    out = out.replace(/[\s,;:\u2014\u2013-]+$/g, '').replace(/[\s,;:]+(?:or|and)$/i, '');
  } while (out !== previous);
  return out.trim();
}

/**
 * Parse one discharge medication string. Returns undefined when the line has no
 * recognisable drug name — orphaned directions, a bare dose, or empty text.
 */
export function parseDischargeMedication(
  raw: string
): ParsedDischargeMedication | undefined {
  if (!raw?.trim()) return undefined;

  let text = raw.replace(/\s+/g, ' ').trim();

  const discontinued = STOP_MARKERS.test(text);
  // Capture the directive BEFORE stripping it — the marker is the only place
  // the document says whether this drug is new, continuing, or changed.
  const stopMarker = text.match(STOP_MARKERS)?.[0];
  const nonSigMarker = text.match(NON_SIG_MARKERS)?.[0];
  const direction = directiveFromMarker(stopMarker) ?? directiveFromMarker(nonSigMarker);

  text = cleanSegment(text.replace(STOP_MARKERS, '').replace(NON_SIG_MARKERS, ''));
  if (!text) return undefined;

  // Directions with no drug attached — never a medication in its own right.
  if (ORPHAN_DIRECTIONS.test(text)) return undefined;

  // A bracketed annotation on its own line ("[NEW – blood thinner to prevent
  // stroke…]") is the document explaining the drug ABOVE it, not a drug. It
  // used to survive as a medication literally named "[NEW – blood thinner to
  // prevent stroke…]", which Heather then read aloud on the med walk.
  if (NOTE_ONLY.test(text)) return undefined;
  // Same shape without brackets: a trailing sentence fragment left over from a
  // wrapped line ("dangerous with AKI, CKD, and HFrEF.", "then return to",
  // "replaced by Entresto"). Only when the line also carries no strength — a
  // casually typed "furosemide 40 mg daily" is a real entry and is kept.
  if (SENTENCE_FRAGMENT.test(text) && !DOSE_PATTERN.test(text)) return undefined;
  // Section placeholders and patient instructions sitting on a drug line.
  if (NOT_A_DRUG.test(text)) return undefined;

  const doseMatch = text.match(DOSE_PATTERN);
  let medicationName: string;
  let dosage: string | undefined;
  let remainder = '';

  if (doseMatch?.index != null) {
    medicationName = cleanSegment(text.slice(0, doseMatch.index));
    dosage = cleanSegment(doseMatch[1]);
    remainder = text.slice(doseMatch.index + doseMatch[1].length);
  } else {
    // No strength on the line. Split the drug from any trailing directions.
    const freqMatch = text.match(FREQUENCY_PATTERN);
    if (freqMatch?.index != null && freqMatch.index > 0) {
      medicationName = cleanSegment(text.slice(0, freqMatch.index));
      remainder = text.slice(freqMatch.index);
    } else {
      medicationName = text;
    }
  }

  // A dose with no drug in front of it ("40 mg tablet") is not a medication.
  if (!medicationName) return undefined;
  // Guard against a name that is really a leftover fragment.
  if (!/[a-z]{3}/i.test(medicationName)) return undefined;

  const frequency = cleanSegment(
    (remainder.match(FREQUENCY_PATTERN)?.[0] ?? '').replace(/\btablets?\b\s*$/i, '')
  );

  return {
    medicationName,
    dosage: dosage || undefined,
    frequency: frequency || undefined,
    discontinued,
    direction,
  };
}

/** Normalised key for matching the same drug across the two stores. */
export function medicationKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .trim();
}

/**
 * The repository's own dedupe bucket: first word, lowercased
 * (`medicationNameDedupeKey`, kept in sync deliberately rather than imported so
 * this module stays free of storage dependencies for testing).
 *
 * An insert must be blocked when EITHER key matches an existing row. The two
 * normalise differently — "Aspirin 81 mg" and "Aspirin" share a repository key
 * but not a medicationKey — and `dedupeByNameForPatient` runs on every meds
 * fetch, keeps the NEWEST row in a bucket, and hard-deletes the rest. So a row
 * this module inserted that the repository considers a duplicate would silently
 * delete the older, possibly care-manager-corrected row on the next page load.
 */
export function repositoryDedupeKey(name: string): string {
  const normalized = name.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normalized) return '';
  return normalized.split(/\s+/)[0] ?? normalized;
}

export interface ReconciliationPlan {
  /** Parsed, active, not already present in the medications table. */
  toInsert: ParsedDischargeMedication[];
  /** Present in the table and STOP-marked at discharge. */
  toDiscontinue: Array<{ id: string; medicationName: string }>;
  /** Already reconciled — no action. */
  alreadyPresent: string[];
  /**
   * Rows that exist already but whose discharge directive is now known
   * (0073). Directive-only updates: never the name, dose, or active flag, so
   * this can't undo a care manager's hand correction.
   */
  toUpdateDirective: Array<{ id: string; medicationName: string; direction: DischargeDirective }>;
  /** Discharge strings that could not be parsed into a drug. */
  unparseable: string[];
}

/**
 * Diff a discharge medication list against the rows already on file.
 *
 * Deliberately additive: an existing row is never renamed or re-dosed from
 * discharge text, because a care manager may have corrected it by hand since.
 * Only clear-cut cases act — a drug absent from the table gets added, and a drug
 * explicitly STOP-marked at discharge gets flagged for discontinuation.
 */
export function buildReconciliationPlan(params: {
  dischargeMedications: string[];
  existing: Array<{ id: string; medicationName: string; isActive?: boolean | null }>;
}): ReconciliationPlan {
  const existingByKey = new Map(
    params.existing.map((row) => [medicationKey(row.medicationName), row])
  );
  const existingByRepoKey = new Map(
    params.existing.map((row) => [repositoryDedupeKey(row.medicationName), row])
  );
  const findExisting = (name: string) =>
    existingByKey.get(medicationKey(name)) ?? existingByRepoKey.get(repositoryDedupeKey(name));

  const plan: ReconciliationPlan = {
    toInsert: [],
    toDiscontinue: [],
    alreadyPresent: [],
    toUpdateDirective: [],
    unparseable: [],
  };

  const seenInsertKeys = new Set<string>();

  for (const raw of params.dischargeMedications) {
    const parsed = parseDischargeMedication(raw);
    if (!parsed) {
      if (raw?.trim()) plan.unparseable.push(raw.trim());
      continue;
    }

    const key = medicationKey(parsed.medicationName);
    const existing = findExisting(parsed.medicationName);

    if (parsed.discontinued) {
      if (existing && existing.isActive !== false) {
        plan.toDiscontinue.push({ id: existing.id, medicationName: existing.medicationName });
      }
      continue;
    }

    if (existing) {
      plan.alreadyPresent.push(parsed.medicationName);
      // The row already exists, so nothing is inserted — but the directive is
      // new information about it, and this is the ONLY place we learn that a
      // drug the patient already has is "continuing" rather than "new". Record
      // it as a directive-only update; the dose/name are deliberately left
      // alone (a care manager may have corrected them by hand since).
      if (parsed.direction) {
        plan.toUpdateDirective.push({
          id: existing.id,
          medicationName: existing.medicationName,
          direction: parsed.direction,
        });
      }
      continue;
    }
    // The discharge list repeats drugs ("furosemide 40 mg ... — START" and
    // "furosemide 40 mg tablet"); keep the first, richest form. Checked against
    // both keys so a pair the repository would collapse never both get inserted.
    const repoKey = repositoryDedupeKey(parsed.medicationName);
    if (seenInsertKeys.has(key) || seenInsertKeys.has(repoKey)) continue;
    seenInsertKeys.add(key);
    seenInsertKeys.add(repoKey);
    plan.toInsert.push(parsed);
  }

  return plan;
}
