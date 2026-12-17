import { escalationPrompts } from './escalation-prompts';
import { zoneForLevel, type EscalationZone } from './escalation-zones';

export type ClinicalReviewSeverity = 'moderate' | 'urgent' | 'emergency';

export interface ClinicalReviewSource {
  id: string;
  label: string;
  type: 'prompt' | 'system_prompt' | 'guide' | 'reference';
}

export interface ClinicalReviewCriterion {
  id: string;
  promptType: string;
  name: string;
  severity: ClinicalReviewSeverity;
  /** Triage zone derived from severity (RED = emergency, YELLOW = urgent/moderate). */
  zone: EscalationZone;
  /**
   * True when the finding is only meaningful relative to the patient's baseline
   * (i.e. it must be NEW or WORSENING vs. their usual to warrant escalation).
   * Acute, always-emergent findings (chest pain, syncope, dosing errors) are false.
   */
  requiresBaselineComparison: boolean;
  category: 'heart_failure' | 'medication' | 'respiratory' | 'infection' | 'cross_cutting';
  criteria: string;
  reviewIntent: string;
  keywords: string[];
  sources: ClinicalReviewSource[];
  autoEscalate: boolean;
  positivePatterns: RegExp[];
  negativePatterns?: RegExp[];
}

export interface ClinicalReviewCriterionSummary {
  id: string;
  promptType: string;
  name: string;
  severity: ClinicalReviewSeverity;
  zone: EscalationZone;
  requiresBaselineComparison: boolean;
  category: ClinicalReviewCriterion['category'];
  criteria: string;
  reviewIntent: string;
  keywords: string[];
  sources: ClinicalReviewSource[];
  autoEscalate: boolean;
}

const SHARED_NEGATIONS = [
  /\b(?:no|denies?|without)\s+(?:any\s+)?(?:shortness of breath|breathing trouble|swelling|edema|weight gain|fever|cough|chills|palpitations|chest pain|dizziness)\b/i,
  /\b(?:not|don't|didn't|haven't|never)\s+(?:have|had|having|feeling|feel)\s+(?:any\s+)?(?:shortness of breath|breathing trouble|swelling|edema|weight gain|fever|cough|chills|palpitations|chest pain|dizziness)\b/i,
];

export const CLINICAL_REVIEW_SOURCES = {
  escalationPrompts: {
    id: 'packages/triage/src/escalation-prompts.ts',
    label: 'Escalation prompt library',
    type: 'prompt' as const,
  },
  hfSystemPrompt: {
    id: 'packages/models/src/hf-system-prompt.ts',
    label: 'HF system prompt',
    type: 'system_prompt' as const,
  },
  diseaseContinuum: {
    id: 'DISEASE_CONTINUUM_QUICK_REFERENCE.md',
    label: 'Disease continuum quick reference',
    type: 'reference' as const,
  },
  viralGuide: {
    id: 'knowledge_guides/viral_trigger_decompensation_guide.md',
    label: 'Viral trigger decompensation guide',
    type: 'guide' as const,
  },
  copdGuide: {
    id: 'knowledge_guides/copd_exacerbation_guide.md',
    label: 'COPD exacerbation guide',
    type: 'guide' as const,
  },
  steroidGuide: {
    id: 'knowledge_guides/copd_steroid_taper_guide.md',
    label: 'COPD steroid taper guide',
    type: 'guide' as const,
  },
};

/**
 * Criteria whose escalation hinges on a change from the patient's baseline
 * (NEW or WORSENING vs. usual), per Dr. Daniels' guidance. Acute findings that
 * are emergent regardless of baseline (chest pain, syncope, hypoperfusion,
 * dosing errors) are intentionally excluded.
 */
const BASELINE_RELATIVE_CRITERIA = new Set<string>([
  'weight-gain-rapid',
  'weight_gain_trend',
  'dyspnea-worsening',
  'edema-new-worsening',
  'severe-fatigue',
  'copd-yellow-zone',
  'copd-exacerbation',
  'rescue-inhaler-overuse',
]);

type RawClinicalReviewCriterion = Omit<
  ClinicalReviewCriterion,
  'zone' | 'requiresBaselineComparison'
>;

const RAW_CLINICAL_REVIEW_CRITERIA: RawClinicalReviewCriterion[] = [
  {
    id: 'weight-gain-rapid',
    promptType: 'weight-gain-rapid',
    name: 'Rapid Weight Gain',
    severity: 'urgent',
    category: 'heart_failure',
    // Describes Dr. Daniels' SIGNED doc (>=4-5 lb/week), which the operational
    // threshold no longer matches — see below. Deliberately NOT rewritten to 3 lb:
    // that would launder an unratified override into his signature (MED-32).
    criteria:
      'YELLOW: weight gain >=2-3 lbs in 1 day or >=4-5 lbs over up to a week (Dr. Daniels, signed). NOTE: the operational paging threshold is currently >=3 lbs over a week — deliberately more sensitive, MED-32, unreconciled; Brock/Dr. Daniels ruling pending. RED only when >5 lbs over 1-2 days occurs with severe dyspnea, chest discomfort, or confusion.',
    reviewIntent: 'Escalate suspected fluid retention and review diuretic plan.',
    keywords: ['weight', 'gain', 'lbs', 'pounds', 'heavier', 'scale'],
    sources: [CLINICAL_REVIEW_SOURCES.escalationPrompts, CLINICAL_REVIEW_SOURCES.hfSystemPrompt, CLINICAL_REVIEW_SOURCES.diseaseContinuum],
    autoEscalate: true,
    positivePatterns: [
      /\b(?:gained|up|increase(?:d)?)\s+\d+(?:\.\d+)?\s*(?:lb|lbs|pounds?)\b/i,
      /\b\d+(?:\.\d+)?\s*(?:lb|lbs|pounds?)\s+(?:heavier|up)\b/i,
      /\bweight\b.{0,40}\b(?:up|gain|gained)\b/i,
    ],
    negativePatterns: SHARED_NEGATIONS,
  },
  {
    id: 'weight_gain_trend',
    promptType: 'weight_gain_trend',
    name: 'Weekly Weight Gain Trend',
    severity: 'urgent',
    category: 'heart_failure',
    criteria:
      'Encounter-linked measurements meet the Daniels YELLOW window: >=2-3 lbs in 1 day or >=4-5 lbs over up to a week (signed doc). Operational threshold is currently >=3 lbs over a week (MED-32, unreconciled).',
    reviewIntent: 'Catch slower fluid accumulation that still needs review.',
    keywords: ['weight', 'week', 'trend', 'gradual', 'fluid'],
    sources: [CLINICAL_REVIEW_SOURCES.escalationPrompts, CLINICAL_REVIEW_SOURCES.diseaseContinuum],
    autoEscalate: true,
    positivePatterns: [
      /\b(?:this|over the|past)\s+(?:last\s+)?week\b.{0,40}\b(?:gained|up)\b/i,
      /\b(?:gained|up)\s+(?:about\s+)?5\s*(?:lb|lbs|pounds?)\b.{0,40}\bweek\b/i,
      /\bgradual(?:ly)?\s+(?:gaining|gain)\s+weight\b/i,
    ],
    negativePatterns: SHARED_NEGATIONS,
  },
  {
    id: 'dyspnea-worsening',
    promptType: 'dyspnea-worsening',
    name: 'Worsening Shortness of Breath',
    severity: 'urgent',
    category: 'heart_failure',
    criteria: 'Worsening shortness of breath, dyspnea at rest, orthopnea, PND, or reported oxygen decline.',
    reviewIntent: 'Escalate decompensation or respiratory worsening before it becomes emergent.',
    keywords: ['short of breath', 'breathing', 'dyspnea', 'winded', 'orthopnea', 'pnd', 'oxygen', 'can’t breathe', 'cant breathe'],
    sources: [CLINICAL_REVIEW_SOURCES.escalationPrompts, CLINICAL_REVIEW_SOURCES.hfSystemPrompt, CLINICAL_REVIEW_SOURCES.diseaseContinuum],
    autoEscalate: true,
    positivePatterns: [
      /\bshort(?:er)? of breath\b/i,
      /\bbreathless\b/i,
      /\bwinded\b/i,
      /\b(?:can't|cant|cannot)\s+breathe\b/i,
      /\blying flat\b.{0,20}\b(?:can't|cant|cannot)\s+breathe\b/i,
      /\b(?:sleep|slept|sleeping)\b.{0,25}\brecliner\b/i,
      /\b(?:oxygen|o2)\b.{0,20}\b(?:down|dropp(?:ed|ing)|low)\b/i,
      /\bwake(?:s|ing)? up\b.{0,25}\bgasping\b/i,
    ],
    negativePatterns: SHARED_NEGATIONS,
  },
  {
    id: 'edema-new-worsening',
    promptType: 'edema-new-worsening',
    name: 'New or Worsening Swelling',
    severity: 'moderate',
    category: 'heart_failure',
    criteria: 'New or worsening edema in legs, ankles, feet, or abdomen.',
    reviewIntent: 'Review fluid status and possible need for medication adjustment.',
    keywords: ['swelling', 'swollen', 'edema', 'puffy', 'ankles', 'legs', 'feet', 'belly'],
    sources: [CLINICAL_REVIEW_SOURCES.escalationPrompts, CLINICAL_REVIEW_SOURCES.hfSystemPrompt, CLINICAL_REVIEW_SOURCES.diseaseContinuum],
    autoEscalate: true,
    positivePatterns: [
      /\bswell(?:ing|en|ened)?\b/i,
      /\bedema\b/i,
      /\bpuffy\b/i,
      /\bankles?\b.{0,20}\b(?:big|swollen|puffy)\b/i,
      /\blegs?\b.{0,20}\b(?:swollen|tight)\b/i,
      /\bbelly\b.{0,20}\b(?:bloated|swollen|tight)\b/i,
    ],
    negativePatterns: SHARED_NEGATIONS,
  },
  {
    id: 'medication-non-adherence',
    promptType: 'medication-non-adherence',
    name: 'Medication Non-Adherence',
    severity: 'moderate',
    category: 'medication',
    criteria: 'Missed, skipped, stopped, or ran out of medications, including stopping because of side effects.',
    reviewIntent: 'Assess barriers, side effects, and refill access before adherence problems worsen.',
    keywords: ['missed', 'forgot', 'ran out', 'stopped taking', 'skipped', 'medication', 'side effects'],
    sources: [CLINICAL_REVIEW_SOURCES.escalationPrompts, CLINICAL_REVIEW_SOURCES.hfSystemPrompt],
    autoEscalate: true,
    positivePatterns: [
      /\bmiss(?:ed|ing)\b.{0,25}\b(?:med|meds|medication|pill|dose)\b/i,
      /\bforgot\b.{0,25}\b(?:med|meds|medication|pill|dose)\b/i,
      /\bran out\b.{0,25}\b(?:med|meds|medication|pill|dose)\b/i,
      /\bstopp(?:ed|ing)\b.{0,25}\b(?:med|meds|medication|pill|dose)\b/i,
      /\bside effects?\b.{0,30}\b(?:stopped|quit|not taking)\b/i,
      /\bskipp(?:ed|ing)\b.{0,25}\b(?:med|meds|medication|pill|dose)\b/i,
    ],
  },
  {
    id: 'severe-fatigue',
    promptType: 'severe-fatigue',
    name: 'Severe Fatigue or Reduced Exercise Tolerance',
    severity: 'urgent',
    category: 'heart_failure',
    criteria: 'Severe fatigue, marked reduction in exercise tolerance, or inability to do usual activities.',
    reviewIntent: 'Catch worsening perfusion or decompensation that may not present as overt chest pain.',
    keywords: ['fatigue', 'exhausted', 'tired', 'weak', 'exercise tolerance', 'can’t do anything', 'cant do anything'],
    sources: [CLINICAL_REVIEW_SOURCES.escalationPrompts, CLINICAL_REVIEW_SOURCES.hfSystemPrompt, CLINICAL_REVIEW_SOURCES.diseaseContinuum],
    autoEscalate: true,
    positivePatterns: [
      /\bexhausted\b/i,
      /\bsevere fatigue\b/i,
      /\btoo tired to\b/i,
      /\b(?:can't|cant|cannot)\s+do\b.{0,30}\b(?:usual|normal|anything)\b/i,
      /\breduced exercise tolerance\b/i,
      /\bhousebound\b/i,
    ],
  },
  {
    id: 'hypoperfusion-signs',
    promptType: 'hypoperfusion-signs',
    name: 'Hypoperfusion or Severe Clinical Decline',
    severity: 'emergency',
    category: 'cross_cutting',
    criteria: 'Confusion, blue lips, inability to stay awake, very low blood pressure, cold/mottled extremities, or minimal urine output.',
    reviewIntent: 'Treat as emergency physiology requiring immediate escalation.',
    keywords: ['confused', 'blue lips', 'stay awake', 'cold', 'mottled', 'not peeing', 'low blood pressure'],
    sources: [CLINICAL_REVIEW_SOURCES.escalationPrompts, CLINICAL_REVIEW_SOURCES.hfSystemPrompt, CLINICAL_REVIEW_SOURCES.viralGuide, CLINICAL_REVIEW_SOURCES.steroidGuide],
    autoEscalate: true,
    positivePatterns: [
      /\bconfus(?:ed|ion)\b/i,
      /\bblue lips?\b/i,
      /\b(?:can't|cant|cannot)\s+stay awake\b/i,
      /\bunable to stay awake\b/i,
      /\bcold\b.{0,20}\b(?:hands|feet|extremities)\b/i,
      /\bmottled\b/i,
      /\b(?:not|hardly)\s+(?:peeing|urinating)\b/i,
      /\bblood pressure\b.{0,15}\b(?:8\d|7\d|6\d)\b/i,
    ],
  },
  {
    id: 'chest-pain-syncope',
    promptType: 'chest-pain-syncope',
    name: 'Chest Pain, Syncope, or New Palpitations',
    severity: 'emergency',
    category: 'cross_cutting',
    criteria: 'Chest pain, fainting, near-syncope, or new sustained palpitations/irregular heartbeat.',
    reviewIntent: 'Escalate cardiac emergency or unstable rhythm immediately.',
    keywords: ['chest pain', 'pressure', 'fainted', 'passed out', 'syncope', 'palpitations', 'irregular heartbeat', 'heart racing'],
    sources: [CLINICAL_REVIEW_SOURCES.escalationPrompts, CLINICAL_REVIEW_SOURCES.hfSystemPrompt, CLINICAL_REVIEW_SOURCES.diseaseContinuum],
    autoEscalate: true,
    positivePatterns: [
      /\bchest pain\b/i,
      /\bchest pressure\b/i,
      /\bfaint(?:ed|ing)?\b/i,
      /\bpassed out\b/i,
      /\bsyncope\b/i,
      /\bnear[- ]syncope\b/i,
      /\bpalpitations\b/i,
      /\birregular (?:heartbeat|pulse)\b/i,
      /\bheart racing\b/i,
      /\bfluttering\b/i,
    ],
    negativePatterns: SHARED_NEGATIONS,
  },
  {
    id: 'hypotension-fall-risk',
    promptType: 'hypotension-fall-risk',
    name: 'Hypotension With Fall Risk',
    severity: 'urgent',
    category: 'cross_cutting',
    criteria: 'Dizziness or lightheadedness when standing, near-falls, falls, or symptomatic blood pressure below 90 systolic.',
    reviewIntent: 'Escalate fall risk and medication-related hypotension.',
    keywords: ['dizzy', 'lightheaded', 'standing', 'fell', 'near fall', 'blood pressure', 'low'],
    sources: [CLINICAL_REVIEW_SOURCES.escalationPrompts, CLINICAL_REVIEW_SOURCES.hfSystemPrompt],
    autoEscalate: true,
    positivePatterns: [
      /\bdizz(?:y|iness)\b/i,
      /\blightheaded\b/i,
      /\bwhen I stand\b/i,
      /\bstood up\b.{0,20}\b(?:dizzy|lightheaded)\b/i,
      /\bnear[- ]fall\b/i,
      /\bfell\b/i,
      /\bblood pressure\b.{0,20}\b(?:90|8\d|7\d)\b/i,
    ],
    negativePatterns: SHARED_NEGATIONS,
  },
  {
    id: 'medication-dosing-error',
    promptType: 'medication-dosing-error',
    name: 'Medication Dosing Error',
    severity: 'urgent',
    category: 'medication',
    criteria: 'Double dosing, taking split doses together, or otherwise taking medications at the wrong time.',
    reviewIntent: 'Escalate potentially dangerous medication administration errors.',
    keywords: ['double dose', 'both doses', 'all at once', 'same time', 'extra dose', 'skip evening'],
    sources: [CLINICAL_REVIEW_SOURCES.escalationPrompts, CLINICAL_REVIEW_SOURCES.hfSystemPrompt],
    autoEscalate: true,
    positivePatterns: [
      /\bdouble(?:d)?\s+(?:up|dose)\b/i,
      /\bboth doses?\b.{0,20}\b(?:at once|together)\b/i,
      /\ball my pills\b.{0,20}\bat once\b/i,
      /\bextra dose\b/i,
      /\bskip(?:ped|ping)?\s+(?:the\s+)?(?:evening|night)\b/i,
      /\btake\b.{0,25}\b(?:together|same time)\b/i,
    ],
  },
  {
    id: 'infection-signs',
    promptType: 'infection-signs',
    name: 'Infection or Viral Trigger Signs',
    severity: 'urgent',
    category: 'infection',
    criteria: 'Fever, chills, cough, flu-like symptoms, or infection signs, with emergency concern for high fever plus confusion or inability to stay awake.',
    reviewIntent: 'Escalate infection-related deterioration that can precipitate decompensation.',
    keywords: ['fever', 'chills', 'cough', 'flu', 'cold', 'infection', 'yellow mucus', 'green mucus'],
    sources: [CLINICAL_REVIEW_SOURCES.diseaseContinuum, CLINICAL_REVIEW_SOURCES.viralGuide, CLINICAL_REVIEW_SOURCES.copdGuide, CLINICAL_REVIEW_SOURCES.steroidGuide],
    autoEscalate: true,
    positivePatterns: [
      /\bfever\b/i,
      /\bchills\b/i,
      /\b(?:coming down with|have)\s+(?:a\s+)?(?:cold|flu)\b/i,
      /\bcough\b/i,
      /\binfection\b/i,
      /\byellow\b.{0,20}\bmucus\b/i,
      /\bgreen\b.{0,20}\bmucus\b/i,
      /\bhigh fever\b/i,
    ],
    negativePatterns: SHARED_NEGATIONS,
  },
  {
    id: 'copd-yellow-zone',
    promptType: 'copd-yellow-zone',
    name: 'COPD Yellow Zone',
    severity: 'moderate',
    category: 'respiratory',
    criteria: 'More breathless than usual, more cough or mucus, poor sleep or appetite, or more inhaler use on a bad COPD day.',
    reviewIntent: 'Flag moderate respiratory worsening before it becomes a full exacerbation.',
    keywords: ['copd', 'bad day', 'more mucus', 'more cough', 'poor sleep', 'poor appetite', 'breathless'],
    sources: [CLINICAL_REVIEW_SOURCES.escalationPrompts, CLINICAL_REVIEW_SOURCES.copdGuide],
    autoEscalate: true,
    positivePatterns: [
      /\bcopd\b/i,
      /\bbad day\b/i,
      /\bmore breathless\b/i,
      /\bmore mucus\b/i,
      /\bmore phlegm\b/i,
      /\bpoor appetite\b/i,
      /\bpoor sleep\b/i,
      /\bchest cold\b/i,
    ],
    negativePatterns: SHARED_NEGATIONS,
  },
  {
    id: 'copd-exacerbation',
    promptType: 'copd-exacerbation',
    name: 'COPD Exacerbation',
    severity: 'urgent',
    category: 'respiratory',
    criteria: 'Worsening breathing plus increased cough, sputum volume, or yellow/green sputum; also stopping maintenance inhaler or prednisone early while symptomatic.',
    reviewIntent: 'Escalate likely COPD flare needing same-day treatment.',
    keywords: ['yellow sputum', 'green sputum', 'worse breathing', 'maintenance inhaler', 'prednisone', 'wheezing'],
    sources: [CLINICAL_REVIEW_SOURCES.escalationPrompts, CLINICAL_REVIEW_SOURCES.copdGuide, CLINICAL_REVIEW_SOURCES.steroidGuide],
    autoEscalate: true,
    positivePatterns: [
      /\byellow\b.{0,20}\b(?:sputum|mucus|phlegm)\b/i,
      /\bgreen\b.{0,20}\b(?:sputum|mucus|phlegm)\b/i,
      /\bworse(?:ning)? breathing\b/i,
      /\bwheez(?:e|ing)\b/i,
      /\bstopp(?:ed|ing)\b.{0,30}\b(?:maintenance inhaler|spiriva|advair|prednisone)\b/i,
      /\bcan(?:not|'t|t)\s+lie flat\b/i,
    ],
    negativePatterns: SHARED_NEGATIONS,
  },
  {
    id: 'rescue-inhaler-overuse',
    promptType: 'rescue-inhaler-overuse',
    name: 'Rescue Inhaler Overuse',
    severity: 'urgent',
    category: 'respiratory',
    criteria: 'Rescue inhaler use every few hours or four or more times a day, especially with partial relief.',
    reviewIntent: 'Escalate uncontrolled respiratory symptoms despite rescue therapy.',
    keywords: ['albuterol', 'rescue inhaler', 'every few hours', 'partial relief', 'not helping'],
    sources: [CLINICAL_REVIEW_SOURCES.escalationPrompts, CLINICAL_REVIEW_SOURCES.hfSystemPrompt],
    autoEscalate: true,
    positivePatterns: [
      /\b(?:albuterol|rescue inhaler|puffer)\b/i,
      /\bevery few hours\b/i,
      /\b4\+?\s+times\b.{0,20}\bday\b/i,
      /\bpartial relief\b/i,
      /\bonly helps a little\b/i,
      /\bnot helping\b/i,
    ],
    negativePatterns: SHARED_NEGATIONS,
  },
];

/**
 * Final rubric with the triage zone and baseline-sensitivity derived from each
 * raw criterion's severity/id. Keeping these derived (rather than hand-written on
 * every literal) guarantees zone and severity can never drift apart.
 */
export const CLINICAL_REVIEW_CRITERIA: ClinicalReviewCriterion[] =
  RAW_CLINICAL_REVIEW_CRITERIA.map((criterion) => ({
    ...criterion,
    zone: zoneForLevel(criterion.severity),
    requiresBaselineComparison: BASELINE_RELATIVE_CRITERIA.has(criterion.id),
  }));

const promptTypeSet = new Set(escalationPrompts.map((prompt) => prompt.id));

for (const criterion of CLINICAL_REVIEW_CRITERIA) {
  if (!promptTypeSet.has(criterion.promptType)) {
    throw new Error(`Clinical review criterion ${criterion.id} references missing promptType ${criterion.promptType}`);
  }
}

export function getClinicalReviewCriterion(id: string): ClinicalReviewCriterion | undefined {
  return CLINICAL_REVIEW_CRITERIA.find((criterion) => criterion.id === id || criterion.promptType === id);
}

export function getClinicalReviewCriteriaSummary(): ClinicalReviewCriterionSummary[] {
  return CLINICAL_REVIEW_CRITERIA.map((criterion) => ({
    id: criterion.id,
    promptType: criterion.promptType,
    name: criterion.name,
    severity: criterion.severity,
    zone: criterion.zone,
    requiresBaselineComparison: criterion.requiresBaselineComparison,
    category: criterion.category,
    criteria: criterion.criteria,
    reviewIntent: criterion.reviewIntent,
    keywords: criterion.keywords,
    sources: criterion.sources,
    autoEscalate: criterion.autoEscalate,
  }));
}
