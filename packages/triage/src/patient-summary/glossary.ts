/**
 * Patient summary word lists. DRAFT, `reviewedBy: null` (clinical decision,
 * same review as copy.ts).
 *
 * - JARGON: a word the summary must not use, with the plain word to use
 *   instead. The prompt lists the swaps; verify.ts flags `jargon`. The same
 *   map also normalizes both sides of the grounding check, so "swelling" in a
 *   summary still matches "edema" in the transcript.
 * - SENSITIVE: topics a text that can sit on a shared phone leaves out unless
 *   they are the to-do itself; any hit is `sensitive_topic` (always review).
 *
 * Pure data.
 */

export const PATIENT_SUMMARY_GLOSSARY_VERSION = 'patient-summary-glossary-v1';

/** jargon (lowercase, single word or short phrase) → plain word. */
export const JARGON: Readonly<Record<string, string>> = {
  edema: 'swelling',
  dyspnea: 'trouble breathing',
  'shortness of breath': 'trouble breathing',
  diuretic: 'water pill',
  hypertension: 'high blood pressure',
  hypotension: 'low blood pressure',
  tachycardia: 'fast heartbeat',
  palpitations: 'racing heartbeat',
  syncope: 'fainting',
  orthopnea: 'trouble breathing when lying down',
  nausea: 'feeling sick to your stomach',
  emesis: 'throwing up',
  vomiting: 'throwing up',
  febrile: 'fever',
  pyrexia: 'fever',
  erythema: 'redness',
  purulent: 'pus',
  analgesic: 'pain medicine',
  antipyretic: 'fever medicine',
  prn: 'when you need it',
  'as needed': 'when you need it',
  bid: 'two times a day',
  tid: 'three times a day',
  qd: 'once a day',
  po: 'by mouth',
  adherence: 'taking your medicine',
  compliance: 'taking your medicine',
  discharge: 'leaving the hospital',
  ambulate: 'walk',
  hydrate: 'drink fluids',
  hydration: 'drinking fluids',
  sodium: 'salt',
  abdominal: 'belly',
  abdomen: 'belly',
  cardiac: 'heart',
  renal: 'kidney',
  hepatic: 'liver',
  pulmonary: 'lung',
  urinary: 'pee',
  urination: 'peeing',
  medication: 'medicine',
  medications: 'medicines',
  physician: 'doctor',
  prescription: 'medicine',
  symptom: 'sign',
  symptoms: 'signs',
};

/**
 * Words that mean "you used jargon" only on their own (a stem match). Words
 * that are common in plain speech as well ("medication", "symptoms",
 * "discharge papers") are swapped for grounding but never flagged.
 */
export const JARGON_FLAGGED: readonly string[] = [
  'edema',
  'dyspnea',
  'diuretic',
  'hypertension',
  'hypotension',
  'tachycardia',
  'palpitations',
  'syncope',
  'orthopnea',
  'emesis',
  'febrile',
  'pyrexia',
  'erythema',
  'purulent',
  'analgesic',
  'antipyretic',
  'prn',
  'bid',
  'tid',
  'qd',
  'adherence',
  'compliance',
  'ambulate',
  'renal',
  'hepatic',
  'pulmonary',
];

/** Sensitive topics (lowercase stems, matched at word starts). */
export const SENSITIVE_TERMS: readonly string[] = [
  'depress',
  'anxiety',
  'anxious',
  'suicid',
  'self-harm',
  'kill myself',
  'alcohol',
  'drunk',
  'drinking problem',
  'opioid',
  'heroin',
  'cocaine',
  'fentanyl',
  'marijuana',
  'cannabis',
  'substance',
  'addict',
  'rehab',
  'overdose',
  'evict',
  'homeless',
  'shelter',
  'rent',
  'afford',
  'money',
  'paycheck',
  'food stamps',
  'insurance',
  'immigra',
  'police',
  'jail',
  'prison',
  'abuse',
  'violence',
  'unsafe at home',
  'pregnan',
  'abortion',
  'miscarr',
  'hiv',
  'std',
  'sexual',
  'sex ',
];
