/**
 * The grounded-answer policy for ED patient questions (Wave 1.3).
 *
 * Heather may say a clinical sentence only if it comes from a retrieved entry,
 * and every entry carries a source id that is stored on the turn. Lookup order:
 *   (1) this patient's own discharge instructions,
 *   (2) the ED knowledge bank for this patient's condition(s),
 *   (3) Brock's medication reference,
 *   (4) cross-cutting guidance (universal medication / follow-up advice).
 *
 * Before any "is this normal?" answer, the same text is checked against the
 * condition's red flags; a hit returns `red_flag_first` and no reassurance.
 * Drug interactions are answered only when the exact pair is in Brock's
 * structured list. Medication changes are never advised. Anything else
 * unanswered is a CONTENT GAP: Heather sends the question to their own doctor
 * (she relays nothing and promises no callback), does not guess, and the
 * caller logs the gap.
 *
 * Pure: no I/O, deterministic, so every branch is unit-tested.
 */
import { findMedications, findMedicationsForConditions, normalizeMedName } from './index';
import { contentTokens, overlapScore, stem } from './text-match';
import { matchPaperWarning, paperWarningInstruction } from './paper-warnings';
import {
  KnowledgeBankTierClassifier,
  kbQuestionText,
  presentingTokensFor,
  redConceptsFor,
  tierInstruction,
  type RiskFactorKey,
  type TierMatch,
} from './tier-classifier';
import type { EdKbConditionId, EdMedicationReference, EdTier, KbCondition, KbGlobal, KbMedication, KbText } from './types';
import { foldText, hasPhrase } from '../../../../../packages/triage/src/enrollment-scan/text-match';
import { speakableCase } from '../../../../../packages/triage/src/paper-facts/render';
import { resolveForConversation } from '../../../../../packages/triage/src/where-to-go/resolve';
import { isEdSafetyOpsEnabled, isEdWhereToGoEnabled } from '../../../../../packages/triage/src/ed-pilot/settings';
import type { WhereToGoConversation, WhereToGoResult } from '../../../../../packages/triage/src/where-to-go/types';

export interface DischargeEntry {
  id: string;
  text: string;
}

export interface GroundedEntry {
  sourceId: string;
  text: string;
  /** Where it came from, in lookup order. */
  layer: 'discharge_instructions' | 'knowledge_bank' | 'medication_reference' | 'cross_cutting';
}

export type GroundedOutcome =
  | 'answered'
  | 'red_flag_first'
  | 'interaction_answered'
  | 'interaction_deferred'
  | 'medication_change_deferred'
  | 'content_gap';

export interface GroundedAnswer {
  outcome: GroundedOutcome;
  /** Speak ONLY from these. Empty for deferrals. */
  entries: GroundedEntry[];
  /** For the tool result: exactly what Heather should do next. */
  instruction: string;
  /** Tier the red-flag check found, when it fired. */
  redFlagTier?: EdTier;
  redFlagMatches?: TierMatch[];
  /** Assessment questions to ask first (red_flag_first). */
  assessmentQuestions?: string[];
  /** Layers searched without a usable hit (stored on a content gap). */
  attemptedSources: GroundedEntry['layer'][];
  conditions: EdKbConditionId[];
}

export interface GroundedAnswerInput {
  question: string;
  conditions: KbCondition[];
  global: KbGlobal;
  medications: EdMedicationReference | null;
  /** The patient's own discharge instructions, one entry per sentence/line. */
  discharge: DischargeEntry[];
  /**
   * ED pilot program (6.6.8, F4): the patient's own "go back to the emergency
   * department" lines (paper-warnings.ts). A question that hits one is a
   * warning-sign question: red_flag_first with the papers' action.
   */
  paperWarnings?: DischargeEntry[];
  /** Medication names on the patient's discharge list (to un-ED_ONLY a drug they were prescribed). */
  dischargeMedicationNames?: string[];
  riskFactors?: RiskFactorKey[];
  /**
   * Heather already asked this condition's assessment questions this turn and
   * the patient denied each one. Skips the red-flag step (a chest-pain patient
   * asking "how long does chest-wall pain last?" would otherwise loop forever).
   * Stored on the answer row so reviewers can audit every use.
   */
  redFlagsCleared?: boolean;
  /**
   * Hybrid search (./semantic.ts): cosine similarity of the question to an
   * entry's text, or undefined when that text is not embedded. An entry is a
   * candidate when the keyword match passes OR this is ≥ `semanticMin`.
   * Absent = keyword matching alone (the index is cold, off, or failed).
   * NEVER used for the red-flag check, which stays deterministic.
   */
  semanticScore?: (text: string) => number | undefined;
  semanticMin?: number;
  /**
   * Paper facts (PLAN 3.8): every medicine line on the patient's own discharge
   * papers. When a "should I stop ..." question names exactly one of them and
   * the papers say to STOP it, the deferral says what the papers say instead of
   * "keep taking it as prescribed"; when it names more than one line, Heather
   * reads each line as printed (paperMedicineDeferral). Absent = today's
   * deferral, byte for byte.
   */
  paperMedicines?: PaperMedicineRef[];
  /**
   * ED pilot program (6.6.8, F4, S4; with WS-B's ED_WHERE_TO_GO): this
   * conversation's where-to-go inputs, set by the handler only when the switch
   * is on. A YELLOW symptom question that matches the patient's table or their
   * own paper warning list says that row's line instead of "call their doctor's
   * office today". Absent = today's YELLOW line.
   */
  whereToGo?: WhereToGoConversation;
  /** The Day-0 in-ED session: a paper warning sign is "tell your nurse or doctor now". */
  inEdSession?: boolean;
}

/**
 * R1 L-03 (with ED_WHERE_TO_GO on): where a serious side effect of a medicine
 * goes. Trouble breathing or a swelling face is 911 now; any other serious side
 * effect goes where the WHERE TO GO block says. Never "call their doctor" and
 * never "the care team will" for these. With the switch off, today's medicine
 * entry ("Call their doctor for: ...") is kept byte for byte.
 */
export const SERIOUS_SIDE_EFFECT_ROUTING =
  'Trouble breathing, or swelling of the face, lips, tongue or throat, means call 911 now. Any other serious side effect, such as a rash, means go where WHERE TO GO says, and if there is no WHERE TO GO block, back to the emergency department. While they are still in the emergency department, either one means tell their nurse or doctor right now.';

/** Added to the answer's instruction when a medicine entry with serious side effects is in it (switch on). */
export const SERIOUS_SIDE_EFFECT_INSTRUCTION =
  " For a medicine entry's serious side effects, say its 911 and WHERE TO GO line. Never say to call their doctor for them, and never say the care team will call or reach out.";

/** One medicine line from the patient's own papers: as printed, with its group. */
export interface PaperMedicineRef {
  name: string;
  strength?: string;
  otherNames: string[];
  action: 'start' | 'change' | 'continue' | 'stop' | 'unknown';
}

/** The words of a name worth matching alone: 5 or more letters. */
function longWordsOf(name: string): string[] {
  return foldText(name)
    .split(' ')
    .filter((word) => /^\p{L}{5,}$/u.test(word));
}

/**
 * An other name, folded, and the same name without its trailing one- or
 * two-letter tokens ("klor con m" also matches "klor con").
 */
function otherNameForms(name: string): string[] {
  const folded = foldText(name);
  const words = folded.split(' ').filter(Boolean);
  let end = words.length;
  while (end > 1 && words[end - 1].length <= 2) end -= 1;
  return end < words.length ? [folded, words.slice(0, end).join(' ')] : [folded];
}

/** Every phrase that names this medicine in a question (folded). */
function namingPhrases(m: PaperMedicineRef): string[] {
  return [foldText(m.name), ...m.otherNames.flatMap(otherNameForms), ...longWordsOf(m.name)].filter(Boolean);
}

export type PaperMedicineDeferral =
  /** Exactly one paper medicine is named, and the papers say to STOP it. */
  | { kind: 'stop'; medicine: PaperMedicineRef }
  /** More than one paper line is named (or shares the words the question used). */
  | { kind: 'several' };

/**
 * Which paper medicines a "should I stop ..." question names (never guess):
 * a medicine is named when its name or an other name appears as a whole-word
 * phrase in the folded question (an other name also without its trailing one-
 * or two-letter tokens), or a word of its name with 5 or more letters does.
 * Another paper medicine whose name or other names hold a phrase the question
 * used counts as named too. Two or more named: 'several'. Exactly one, and it
 * is STOP: 'stop', unless another paper medicine shares a word of 5 or more
 * letters of its name, which is 'several' too. Otherwise null (today's deferral).
 */
export function paperMedicineDeferral(
  question: string,
  medicines: PaperMedicineRef[] | undefined
): PaperMedicineDeferral | null {
  if (!medicines || medicines.length === 0) return null;
  const folded = foldText(question);
  const named = new Set<number>();
  const used = new Set<string>();
  medicines.forEach((m, i) => {
    for (const phrase of namingPhrases(m)) {
      if (hasPhrase(folded, phrase)) {
        named.add(i);
        used.add(phrase);
      }
    }
  });
  if (named.size === 0) return null;
  medicines.forEach((m, i) => {
    if (named.has(i)) return;
    const own = [m.name, ...m.otherNames].map(foldText);
    if ([...used].some((phrase) => own.some((text) => hasPhrase(text, phrase)))) named.add(i);
  });
  if (named.size >= 2) return { kind: 'several' };
  const only = medicines[[...named][0]];
  if (only.action !== 'stop') return null;
  // A STOP line whose name shares a word of 5 or more letters with another paper
  // medicine (STOP metoprolol tartrate next to START metoprolol succinate) is
  // never said as "stop taking" on its own: read each line.
  const ownWords = longWordsOf(only.name);
  const sharesWord = medicines.some(
    (m) => m !== only && [m.name, ...m.otherNames].some((text) => ownWords.some((word) => hasPhrase(foldText(text), word)))
  );
  return sharesWord ? { kind: 'several' } : { kind: 'stop', medicine: only };
}

/** The deferral instruction for a paper STOP medicine or several paper lines. */
export function paperMedicineDeferralInstruction(deferral: PaperMedicineDeferral): string {
  if (deferral.kind === 'several') {
    return 'Their discharge papers list more than one line for this medicine. Read them each line from FROM THE DISCHARGE PAPERS as printed, and do not tell them to start, stop or keep taking anything that is not printed; their doctor or pharmacist answers anything more.';
  }
  const { name, strength } = deferral.medicine;
  const printed = `${speakableCase(name)}${strength ? ` ${speakableCase(strength)}` : ''}`;
  return `Their discharge papers say to stop taking ${printed}. Say that is what their papers say. If they meant a different medicine, say that one is not on their papers. Do not tell them to keep taking it, and do not add anything else about it; their doctor or pharmacist answers anything more.`;
}

const MIN_MATCHED_TOKENS = 2;
const MIN_SCORE = 0.34;
const MAX_ENTRIES = 4;

const MEDICATION_CHANGE_RE =
  /\b(should|can|could|may|do)\s+i\s+(stop|quit|skip|double|increase|decrease|cut|lower|raise|take (more|less|extra|another|two))\b|\b(stop|quit)\s+(taking|my)\b|\bdouble (up|the dose)\b/i;
// ED pilot program (6.6.8, F4): a bare "and" no longer makes a question an
// interaction question ("vaginal bleeding or pain with urination and ...").
const INTERACTION_RE = /\b(with|together|mix|mixing|combine|combining|interact|interaction|alongside)\b/i;

/**
 * ED pilot program (6.6.8, F4): symptom and body words. A question that names
 * one is a SYMPTOM question: red flags and the patient's warning list come
 * first and it never goes down the interaction (pharmacist) path. Also the
 * words that never count as a second drug in otherDrugTokens.
 */
const SYMPTOM_WORDS = new Set(
  [
    'pain', 'painful', 'ache', 'aching', 'hurt', 'hurts', 'hurting', 'sore', 'soreness', 'cramp', 'cramping', 'bleed',
    'bleeding', 'blood', 'bloody', 'fever', 'feverish', 'chill', 'chills', 'sweat', 'sweating', 'vomit', 'vomiting',
    'nausea', 'nauseous', 'diarrhea', 'constipation', 'constipated', 'rash', 'hives', 'itch', 'itching', 'itchy',
    'swelling', 'swollen', 'swell', 'redness', 'red', 'pus', 'drainage', 'burning', 'burn', 'burns', 'urination',
    'urinate', 'urine', 'pee', 'peeing', 'dizzy', 'dizziness', 'lightheaded', 'faint', 'fainting', 'weak', 'weakness',
    'numb', 'numbness', 'tingling', 'breath', 'breathing', 'breathless', 'cough', 'coughing', 'wheezing', 'headache',
    'confused', 'confusion', 'jaundice', 'yellow', 'discharge', 'spotting', 'symptom', 'symptoms', 'tired', 'fatigue',
    'chest', 'belly', 'stomach', 'abdomen', 'abdominal', 'tummy', 'back', 'side', 'flank', 'vaginal', 'vagina',
    'bladder', 'kidney', 'skin', 'leg', 'arm', 'head', 'throat', 'heart', 'stool', 'stools', 'poop', 'bowel', 'gas',
  ].map((w) => stem(w))
);

/** Does the question name a symptom or a body part (after canonicalizing "pee", "belly" and the like)? */
/**
 * Medicine names built from symptom or body words ("blood thinner", "heart
 * medicine", "blood pressure pills"): never a symptom on their own (R1-02).
 */
const MEDICINE_PHRASE_RE =
  /\b(?:blood[- ]?thinners?|blood pressure (?:medicines?|medications?|meds|pills?|tablets?)|heart (?:medicines?|medications?|meds|pills?|tablets?|doctor)|stomach (?:medicines?|medications?|meds|pills?)|pain (?:medicines?|medications?|meds|pills?|relievers?|killers?))\b/gi;

export function namesSymptom(question: string): boolean {
  const text = question.replace(MEDICINE_PHRASE_RE, ' ');
  if (contentTokens(text).some((t) => SYMPTOM_WORDS.has(t))) return true;
  return text
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean)
    .some((w) => SYMPTOM_WORDS.has(stem(w)));
}

export function kbEntries(c: KbCondition): KbText[] {
  return [
    c.plainExplanation,
    ...c.expectedCourse.summary,
    ...c.expectedCourse.timeline.map((s, i) => ({ id: `${c.id}:timeline:${i}`, text: `${s.when}: ${s.expect}`, source: c.plainExplanation.source })),
    ...c.onTrackSigns,
    ...c.concerningSigns,
    ...c.returnPrecautions,
    ...c.homeCareActions,
  ].map((t) => (t.id.startsWith('edkb:') ? t : { ...t, id: `edkb:${t.id}` }));
}

type Semantic = Pick<GroundedAnswerInput, 'semanticScore' | 'semanticMin'>;

/**
 * Candidates for a question: keyword pass OR semantic ≥ min. Keyword hits rank
 * first (exact wording is the strongest evidence), then semantic by similarity.
 */
function rank<T extends { text: string }>(
  question: string,
  items: T[],
  semantic: Semantic = {}
): Array<T & { score: number; matched: string[]; via: 'keyword' | 'semantic' }> {
  const min = semantic.semanticMin ?? 1;
  return items
    .map((item) => {
      const kw = overlapScore(question, item.text);
      const keywordPass = kw.matched.length >= MIN_MATCHED_TOKENS && kw.score >= MIN_SCORE;
      const sem = semantic.semanticScore?.(item.text);
      const semanticPass = sem !== undefined && sem >= min;
      return {
        ...item,
        ...kw,
        via: keywordPass ? ('keyword' as const) : ('semantic' as const),
        pass: keywordPass || semanticPass,
        order: keywordPass ? 2 + kw.score : (sem ?? 0),
      };
    })
    .filter((r) => r.pass)
    .sort((a, b) => b.order - a.order || b.matched.length - a.matched.length);
}

/** Medication names (reference rows) mentioned in the question. */
export function medicationsMentioned(question: string, ref: EdMedicationReference | null): KbMedication[] {
  if (!ref) return [];
  const q = ` ${normalizeMedName(question)} `;
  // ED pilot program (6.6.8, F4): one hit per drug NAMED, not per row. The
  // combined "Acetaminophen / Ibuprofen" rows have generics[0] = acetaminophen
  // but match "ibuprofen", so "ibuprofen" alone used to count as two drugs.
  // Single-drug rows go first so a name maps to its own drug's row; a row that
  // names nothing new is skipped.
  const covered = new Set<string>();
  const hits: KbMedication[] = [];
  const ordered = [...ref.medications.filter((m) => m.generics.length === 1), ...ref.medications.filter((m) => m.generics.length !== 1)];
  for (const m of ordered) {
    const own = m.generics.length === 1 ? normalizeMedName(m.generics[0]) : null;
    const matched = [...m.generics, ...m.brands]
      .map(normalizeMedName)
      .filter((n) => n.length >= 3 && q.includes(` ${n} `));
    if (!matched.length) continue;
    // A single-drug row's names all stand for that drug (brand = generic).
    const keys = own ? [own] : matched;
    if (keys.every((k) => covered.has(k)) || matched.every((n) => covered.has(n))) continue;
    keys.forEach((k) => covered.add(k));
    matched.forEach((n) => covered.add(n));
    hits.push(m);
  }
  return hits;
}

/** Free-text names in the question that are not in the reference (e.g. "Eliquis"). */
function otherDrugTokens(question: string, known: KbMedication[]): string[] {
  const knownNames = new Set(known.flatMap((m) => [...m.generics, ...m.brands].map(normalizeMedName)));
  // Capitalized words that are not sentence-initial ("Should I…" is not a drug).
  const body = question.replace(/(^|[.!?]\s+)[A-Z][a-z]*/g, '$1');
  // ED pilot program (6.6.8, F4): symptom and body words never count as a drug,
  // but a medicine named by them ("my blood thinner", "heart medicine") does (R1-02).
  return [
    ...(body.match(/\b[A-Z][a-z]{3,}\b/g) ?? [])
      .map((w) => w.toLowerCase())
      .filter((w) => !knownNames.has(w) && !SYMPTOM_WORDS.has(stem(w))),
    ...(question.match(MEDICINE_PHRASE_RE) ?? []).map((m) => m.toLowerCase()),
  ];
}

/**
 * Class names Brock's list uses for a medicine the patient names in plain words
 * or by brand (R1-02, R2 P0-3): a blood thinner, or an anticoagulant by name.
 */
const ANTICOAGULANT_WORDS_RE =
  /\b(blood[- ]?thinners?|eliquis|apixaban|xarelto|rivaroxaban|pradaxa|dabigatran|savaysa|edoxaban|coumadin|jantoven|heparin|lovenox|enoxaparin)\b/i;

function interactionAliases(question: string): string {
  return ANTICOAGULANT_WORDS_RE.test(question) ? 'anticoagulants anticoagulant' : '';
}

/**
 * Interaction partner names in Brock's list ("warfarin", "lithium",
 * "methotrexate"): drugs the patient may name that have no reference row.
 */
function interactionPartnerNames(medications: EdMedicationReference | null): string[] {
  if (!medications) return [];
  const names = new Set<string>();
  for (const row of medications.medications) {
    for (const pair of row.interactions) {
      for (const n of pair.with.split(/\s+and\s+|\s*\/\s*|,\s*|:\s*/)) {
        const name = normalizeMedName(n.trim());
        if (name.length >= 4 && /^[a-z][a-z -]*$/.test(name) && !name.includes(' ')) names.add(name);
      }
    }
  }
  return [...names];
}

/** How many drugs the question names: reference rows, listed partners, other drug-like words, anticoagulant words. */
function drugTokenCount(question: string, mentioned: KbMedication[], medications: EdMedicationReference | null): number {
  const q = ` ${normalizeMedName(question)} `;
  const generics = new Set(mentioned.flatMap((m) => m.generics.map(normalizeMedName)));
  const partners = interactionPartnerNames(medications).filter((n) => !generics.has(n) && q.includes(` ${n} `));
  const other = otherDrugTokens(question, mentioned).filter((t) => !partners.includes(t));
  const anticoagulant = ANTICOAGULANT_WORDS_RE.test(question) && !partners.some((p) => ANTICOAGULANT_WORDS_RE.test(p)) ? 1 : 0;
  return mentioned.length + partners.length + other.length + anticoagulant;
}

/**
 * R2 P0-3: "and", "plus" or "&" joins two drugs ("Can I take Tylenol and
 * warfarin?") the way "with" does, but only when the question names two or more
 * drugs; a bare "and" between symptoms is still not an interaction word (F4).
 */
const DRUG_JOIN_RE = /\b(and|plus)\b|&/i;

function isInteractionQuestion(question: string, mentioned: KbMedication[], medications: EdMedicationReference | null): boolean {
  if (INTERACTION_RE.test(question)) return true;
  return DRUG_JOIN_RE.test(question) && drugTokenCount(question, mentioned, medications) >= 2;
}

function interactionAnswer(
  input: GroundedAnswerInput,
  mentioned: KbMedication[],
  conditionIds: EdKbConditionId[],
  options: { allowDeferred: boolean } = { allowDeferred: true }
): GroundedAnswer | null {
  if (!mentioned.length || !isInteractionQuestion(input.question, mentioned, input.medications)) return null;
  const q = ` ${normalizeMedName(input.question)} ${interactionAliases(input.question)} `;

  // Exact pair in Brock's structured list: the other drug is named in the
  // question, either as another reference row or as a listed interaction partner
  // ("warfarin" is on Tylenol's list but has no row of its own).
  for (const a of mentioned) {
    const otherGenerics = mentioned.filter((m) => m !== a).flatMap((m) => m.generics);
    for (const row of findMedications(input.medications!, a.generics[0], conditionIds)) {
      const pair = row.interactions.find((p) => {
        const names = p.with.split(/\s+and\s+|\s*\/\s*/).map((n) => n.trim()).filter((n) => n.length >= 4);
        return names.some((n) => otherGenerics.includes(n) || q.includes(` ${n} `));
      });
      if (pair) {
        return {
          outcome: 'interaction_answered',
          entries: [
            {
              sourceId: `${row.id}:interaction:${pair.with}`,
              text: `${row.displayName} — listed interaction with ${pair.with}${pair.note ? ` (${pair.note})` : ''}. Food/OTC: ${row.foodOtcInteractions}`,
              layer: 'medication_reference',
            },
          ],
          instruction:
            'This interaction is listed in the medication reference. Say it plainly from the entry, add that their pharmacist or doctor can confirm what to do for them, and do NOT tell them to stop or change any medicine.',
          attemptedSources: [],
          conditions: conditionIds,
        };
      }
    }
  }
  // ED pilot program (R1-02): a symptom question never ends with the
  // pharmacist deferral (F4), but an exact pair in Brock's list above is still
  // answered ("ibuprofen with warfarin for my back pain").
  if (!options.allowDeferred) return null;
  // Only a question that names a second drug is an interaction question
  // ("take Keflex with food" is not).
  if (drugTokenCount(input.question, mentioned, input.medications) < 2) return null;
  return {
    outcome: 'interaction_deferred',
    entries: [],
    instruction:
      "That drug combination is not in the reference Heather may use. Say warmly: \"That's a good question for your pharmacist — they can check your exact medicines together.\" Do not offer to pass it on to anyone. Do not guess whether they interact.",
    attemptedSources: ['medication_reference'],
    conditions: conditionIds,
  };
}

/**
 * ED pilot program (6.6.8, F4, S4): where a YELLOW symptom question sends the
 * patient, from WS-B's resolver. Only a table or paper match counts (a
 * `default` result keeps today's YELLOW line); only a question that names a
 * symptom. In the in-ED session the line is "tell your nurse or doctor" (WS-B
 * invariant 8) and the at-home line is kept for teaching what to do once home.
 * Null = keep today's line.
 */
interface SymptomQuestionPlace {
  place: WhereToGoResult & { spokenLine: string };
  /** In the ED only: the at-home line, for "once you are home". */
  homeLine?: string;
}

function whereToGoForSymptomQuestion(
  input: GroundedAnswerInput,
  question: string,
  todayTier: 'yellow' | 'unclear' = 'yellow'
): SymptomQuestionPlace | null {
  if (!input.whereToGo || !namesSymptom(question)) return null;
  const conversation: WhereToGoConversation = input.whereToGo.conditionIds.length
    ? input.whereToGo
    : { ...input.whereToGo, conditionIds: input.conditions.map((c) => c.id) };
  // R1 final L-01: a bank YELLOW the table does not know takes the same place
  // as assess_ed_symptom and create_escalation (the ED follow-up office while
  // open, else the ED), so one turn never names two places. The ER floor
  // ('unclear') still counts only a table or paper match.
  const yellow = todayTier === 'yellow';
  const resolved = resolveForConversation(conversation, question, todayTier, undefined, undefined, yellow ? { symptomDefault: true } : {});
  if (!resolved.spokenLine || (resolved.result.source === 'default' && !yellow)) return null;
  const place = { ...resolved.result, spokenLine: resolved.spokenLine };
  if (conversation.setting !== 'in_ed') return { place };
  const home = resolveForConversation(
    { ...conversation, setting: 'at_home' },
    question,
    todayTier,
    undefined,
    undefined,
    yellow ? { symptomDefault: true } : {}
  );
  return { place, ...(home.spokenLine && (home.result.source !== 'default' || yellow) ? { homeLine: home.spokenLine } : {}) };
}

/**
 * The same floor assess_ed_symptom has (F10): a symptom in the ER column of
 * the patient's where-to-go table, or on their papers, is never answered as
 * "is this normal" or a content gap, even when the bank's words did not fire.
 * Raises only: go back to the ED (YELLOW) or 911 (RED).
 */
function whereToGoErFloor(input: GroundedAnswerInput, question: string): SymptomQuestionPlace | null {
  const found = whereToGoForSymptomQuestion(input, question, 'unclear');
  if (!found) return null;
  const r = found.place;
  const erColumn =
    r.source === 'paper' ||
    (r.source === 'table' &&
      (r.matched?.column === 'er_key' ||
        r.matched?.column === 'er_other' ||
        r.matched?.column === 'universal_911' ||
        r.matched?.column === 'paper_warning'));
  if (!erColumn) return null;
  return r.destination === 'go_to_er' || r.destination === 'call_911' ? found : null;
}

/** Today's YELLOW instruction with the where-to-go line in place of "call their doctor's office today". */
function yellowPlaceInstruction({ place, homeLine }: SymptomQuestionPlace, tierText: string): string {
  const urgentPlace = place.destination === 'call_911' || place.destination === 'go_to_er';
  const floor = tierText.includes(' FLOOR, NOT CEILING') ? tierText.slice(tierText.indexOf(' FLOOR, NOT CEILING')) : '';
  const where = homeLine
    ? `they are still in the emergency department. If they have it right now, tell them, in these words: "${place.spokenLine}" If they are asking ahead of time, say it is one of the reasons to come back once they are home, and what to do then, in these words: "${homeLine}"`
    : `tell them where to go, in these words: "${place.spokenLine}"`;
  // Polish round (R1 final misc): the place is named; "same day" is not a place.
  return `${isEdWhereToGoEnabled() ? 'YELLOW (urgent)' : 'YELLOW (urgent, same day)'}: ${where} Never say anyone will call or reach out to them. Call create_escalation with level "urgent" and promptType "ed-red-flag", with their words in the reason.${
    urgentPlace ? ' Do not return to the routine agenda.' : ''
  }${floor}`;
}

export function answerEdQuestion(input: GroundedAnswerInput): GroundedAnswer {
  const conditionIds = input.conditions.map((c) => c.id);
  const question = input.question.trim();
  const attempted: GroundedEntry['layer'][] = [];

  // 0. Red flags first — in the same turn, before any reassurance.
  const classification = new KnowledgeBankTierClassifier().classifySync({
    text: question,
    conditions: input.conditions,
    global: input.global,
    riskFactors: input.riskFactors,
  });
  // 0b (defined first, used twice). ED pilot program (6.6.8, F4): the patient's
  // own paper warning list. A question that names a sign on it ("vaginal
  // bleeding or pain with urination" on Dele's abdominal papers) is a
  // warning-sign question, with the papers' action ("go back to the emergency
  // department"), also when the bank's tier is already YELLOW (a risk modifier
  // such as pregnancy): the papers' action is the more urgent one.
  const paperAnswer = (): GroundedAnswer | null => {
    const paper = matchPaperWarning(question, input.paperWarnings, presentingTokensFor(input.conditions));
    if (!paper) return null;
    return {
      outcome: 'red_flag_first',
      entries: [{ sourceId: paper.entry.id, text: paper.entry.text, layer: 'discharge_instructions' }],
      redFlagTier: 'YELLOW',
      redFlagMatches: classification.matches.filter((m) => m.tier !== 'GREEN'),
      assessmentQuestions: input.conditions.flatMap((c) => c.assessmentQuestions.slice(0, 3).map((q) => kbQuestionText(q.text))),
      instruction: paperWarningInstruction(paper.entry.text, {
        inEdSession: input.inEdSession,
        redConcepts: redConceptsFor(input.conditions, input.global),
      }),
      attemptedSources: [],
      conditions: conditionIds,
    };
  };

  if (!input.redFlagsCleared && (classification.tier === 'RED' || classification.tier === 'YELLOW')) {
    const concept = classification.matches.find((m) => m.tier === classification.tier);
    const tierText = tierInstruction(classification.tier, redConceptsFor(input.conditions, input.global));
    // YELLOW: the where-to-go line for their table or papers (ED_WHERE_TO_GO),
    // else their own paper warning list, else today's YELLOW line.
    const place = classification.tier === 'YELLOW' ? whereToGoForSymptomQuestion(input, question) : null;
    if (classification.tier === 'YELLOW' && !place) {
      const fromPapers = paperAnswer();
      if (fromPapers) return fromPapers;
    }
    return {
      outcome: 'red_flag_first',
      entries: [],
      redFlagTier: classification.tier,
      redFlagMatches: classification.matches.filter((m) => m.tier !== 'GREEN'),
      assessmentQuestions: input.conditions.flatMap((c) => c.assessmentQuestions.slice(0, 3).map((q) => kbQuestionText(q.text))),
      instruction:
        `Their question mentions a possible red flag (${concept?.concept ?? 'see matches'}). Do NOT answer "is this normal" and do NOT reassure. ` +
        'Ask the assessment questions below to check it first (skip if the answer is already clear), then act on the tier: ' +
        (place ? yellowPlaceInstruction(place, tierText) : tierText),
      attemptedSources: [],
      conditions: conditionIds,
    };
  }

  // 0b. Nothing in the bank fired: their own paper warning list.
  if (!input.redFlagsCleared) {
    const fromPapers = paperAnswer();
    if (fromPapers) return fromPapers;
  }

  // 0c. ED pilot program (6.6.8, F4/F10) with ED_WHERE_TO_GO: a symptom in the
  // ER column of their where-to-go table ("I have a fever" for abdominal pain)
  // is a warning-sign question, not a content gap.
  if (!input.redFlagsCleared) {
    const floor = whereToGoErFloor(input, question);
    if (floor) {
      const red = floor.place.destination === 'call_911';
      const tier: EdTier = red ? 'RED' : 'YELLOW';
      const tierText = tierInstruction(tier, redConceptsFor(input.conditions, input.global));
      const sourceId = floor.place.matched
        ? `where-to-go:${floor.place.matched.conditionId ?? 'all'}:${floor.place.matched.column}:${floor.place.matched.entryId}`
        : `where-to-go:${floor.place.source}`;
      return {
        outcome: 'red_flag_first',
        entries: [],
        redFlagTier: tier,
        redFlagMatches: [{ id: sourceId, concept: 'A warning sign on their where-to-go list', tier, phrase: floor.place.matched?.entryId ?? '', kind: 'red_flag', coverage: 1 }],
        assessmentQuestions: input.conditions.flatMap((c) => c.assessmentQuestions.slice(0, 3).map((q) => kbQuestionText(q.text))),
        instruction:
          'Their question names one of the warning signs on their list. Do NOT answer "is this normal" and do NOT reassure. ' +
          'Ask the assessment questions below to check it first (skip if the answer is already clear), then act: ' +
          (red ? `${tierText} Say it in these words: "${floor.place.spokenLine}"` : yellowPlaceInstruction(floor, tierText)),
        attemptedSources: [],
        conditions: conditionIds,
      };
    }
  }

  // ED pilot program (6.6.8, F4): a question that names a symptom is a symptom
  // question; it never goes down the interaction path below.
  const symptomQuestion = namesSymptom(question);

  // 1. Medication changes are never advised (Brock: defer to the prescriber).
  // Paper facts: a medicine the patient's own papers say to STOP is never
  // answered with "keep taking it"; Heather says what the papers say, no more,
  // and reads each line as printed when the question names more than one.
  if (MEDICATION_CHANGE_RE.test(question)) {
    const paperDeferral = paperMedicineDeferral(question, input.paperMedicines);
    // R3 P1-13 (behind ED_SAFETY_OPS): declining an as-needed medicine is not
    // skipping (L4); "keep taking it as prescribed" never applies to it.
    const withAsNeeded = (instruction: string) =>
      isEdSafetyOpsEnabled() && instruction.includes('keep taking it as prescribed')
        ? `${instruction} An as-needed medicine (one their papers say to take only if needed, like a pain medicine) that they do not want or need is not skipping: say "That's okay. It's only there if you need it." and do not tell them to keep taking it.`
        : instruction;
    return {
      outcome: 'medication_change_deferred',
      entries: [],
      instruction: withAsNeeded(symptomQuestion
        ? paperDeferral
          ? // A symptom question about a medicine on their papers: the symptom first, then what the papers say.
            `They describe a symptom and ask about a medicine on their discharge papers. Check the symptom first: follow the red flags and the warning signs on their papers (use assess_ed_symptom when you have it), and act on those. Then, about the medicine: ${paperMedicineDeferralInstruction(paperDeferral)}`
          : // ED pilot program (6.6.8): a symptom question never ends with the pharmacist.
            'They describe a symptom and ask whether to start, stop, skip or change a medicine. Check the symptom first: follow the red flags and the warning signs on their papers (use assess_ed_symptom when you have it), and act on those. Do not advise the medicine change yourself: that is a decision for the doctor who prescribed it, so suggest they call that doctor (help them find the number if they need it), and keep taking it as prescribed until they have talked to them. Do not offer to pass the question on.'
        : paperDeferral
          ? paperMedicineDeferralInstruction(paperDeferral)
        : 'They are asking whether to start, stop, skip or change a medicine. Do not advise. Say that is a decision for the doctor who prescribed it, suggest they ask that doctor or their pharmacist (help them find the number if they need it), and remind them to keep taking it as prescribed until they have talked to them, unless they describe a side effect that is a red flag. Do not offer to pass the question on.'),
      attemptedSources: [],
      conditions: conditionIds,
    };
  }

  const mentioned = medicationsMentioned(question, input.medications);
  if (input.medications) {
    // R1-02: the exact-pair branch always runs; only the pharmacist deferral
    // is withheld from a symptom question (the F4 cause).
    const interaction = interactionAnswer(input, mentioned, conditionIds, { allowDeferred: !symptomQuestion });
    if (interaction) return interaction;
  }

  const entries: GroundedEntry[] = [];

  // 2. The patient's own discharge instructions.
  const fromDischarge = rank(question, input.discharge, input).slice(0, 2);
  entries.push(...fromDischarge.map((d) => ({ sourceId: d.id, text: d.text, layer: 'discharge_instructions' as const })));
  if (!fromDischarge.length) attempted.push('discharge_instructions');

  // 3. The knowledge bank for their condition(s).
  const fromKb = rank(question, input.conditions.flatMap(kbEntries), input).slice(0, MAX_ENTRIES - entries.length);
  entries.push(...fromKb.map((k) => ({ sourceId: k.id, text: k.text, layer: 'knowledge_bank' as const })));
  if (!fromKb.length) attempted.push('knowledge_bank');

  // 4. The medication reference, for a named drug.
  let seriousSideEffectRouted = false;
  if (mentioned.length && input.medications) {
    const onList = new Set((input.dischargeMedicationNames ?? []).map(normalizeMedName));
    const before = entries.length;
    for (const m of mentioned.slice(0, 2)) {
      // ED pilot program (F7): only the row for the patient's own condition.
      const row = findMedicationsForConditions(input.medications, m.generics[0], conditionIds)[0];
      if (!row) continue;
      const prescribed = [...row.generics, ...row.brands].some((n) =>
        [...onList].some((o) => o.includes(normalizeMedName(n)))
      );
      if (row.routeSetting === 'ED_ONLY' && !prescribed) {
        entries.push({
          sourceId: `${row.id}:ed-only`,
          text: `${row.displayName} is given in the emergency department (${row.routeSettingReason}) — talk about it only as something they received in the ED, never as a home medicine.`,
          layer: 'medication_reference',
        });
      } else {
        const base = `${row.displayName} (${row.drugClass}). Used for: ${row.indication}. How to take: ${row.howToTake}. Common side effects: ${row.commonSideEffects}.`;
        entries.push({
          sourceId: row.id,
          // R1 L-03: with ED_WHERE_TO_GO on, a serious side effect goes to 911 or WHERE TO GO, never "their doctor".
          text: isEdWhereToGoEnabled()
            ? `${base} Serious side effects: ${row.severeSideEffects}. ${SERIOUS_SIDE_EFFECT_ROUTING}`
            : `${base} Call their doctor for: ${row.severeSideEffects}.`,
          layer: 'medication_reference',
        });
        if (isEdWhereToGoEnabled()) seriousSideEffectRouted = true;
      }
    }
    if (entries.length === before) attempted.push('medication_reference');
  } else {
    attempted.push('medication_reference');
  }

  // 5. Cross-cutting guidance only when nothing condition-specific answered.
  if (!entries.length) {
    const fromGlobal = rank(question, [...input.global.universalMedicationAdvice, ...input.global.universalFollowUpGuidance], input).slice(0, 2);
    entries.push(...fromGlobal.map((g) => ({ sourceId: g.id, text: g.text, layer: 'cross_cutting' as const })));
    if (!fromGlobal.length) attempted.push('cross_cutting');
  }

  if (!entries.length) {
    return {
      outcome: 'content_gap',
      entries: [],
      instruction:
        "Nothing Heather may use answers this. Do NOT guess or answer from general knowledge. Say: \"That's a good question, and I don't want to guess. Your doctor is the best person to ask: please ask them at your follow-up visit, or call their office if you need an answer sooner.\" Do not offer to pass it on. If it could be urgent, follow the escalation rules.",
      attemptedSources: ['discharge_instructions', 'knowledge_bank', 'medication_reference', 'cross_cutting'],
      conditions: conditionIds,
    };
  }

  const chestPain = conditionIds.includes('low_risk_chest_pain');
  return {
    outcome: 'answered',
    entries,
    instruction:
      'Answer ONLY from these entries, in plain words, one or two sentences. Their own discharge instructions come first and win over anything else. Do not add facts that are not in an entry.' +
      (chestPain ? ' Never reassure them on the basis of their earlier negative heart work-up; a new or different chest pain is a new question.' : '') +
      (seriousSideEffectRouted && entries.some((e) => e.layer === 'medication_reference') ? SERIOUS_SIDE_EFFECT_INSTRUCTION : ''),
    attemptedSources: attempted,
    conditions: conditionIds,
  };
}

/** Split free-text discharge instructions into citable sentences. */
export function dischargeEntriesFromText(text: string, prefix = 'discharge:text'): DischargeEntry[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/^[-•*]\s*/, '').trim())
    .filter((s) => contentTokens(s).length >= 3)
    .map((s, i) => ({ id: `${prefix}:${i}`, text: s }));
}
