import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import { buildEmergency911Instruction, buildEmergency911Repeat } from './emergency-tier-script';
import { buildOwnDoctorAcknowledgement } from './care-team-reference';
import { isEdWhereToGoEnabled } from './ed-pilot/settings';
import { resolveForConversation } from './where-to-go/resolve';
import type { WhereToGoConversation } from './where-to-go/types';
import type { EscalationLevel } from './escalation-zones';
import { createLogger } from '../../common/src/logger';
import type { CreateEscalationToolResult } from './escalation-prompts';
import { classifyDanielsWeightGain, extractReportedWeightGain } from './weight-gain-policy';
import {
  EMERGENCY_SAFETY_NEGATIVE_PATTERNS,
  splitTranscriptIntoClauses,
} from './escalation-detector';

export type TriageEscalationAction = 'start' | 'update' | 'finalize' | 'cancel';

const logger = createLogger('escalation-triage-tool');

const TRUE_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);

/**
 * SOB probe-before-911 (MED-26). DARK by default and NOT to be enabled outside
 * the Test Lab until Nadine/Brock sign off on the question sequence.
 *
 * With the flag OFF every RED match goes straight to 911 guidance, exactly as
 * today. With it ON, a RED rule marked `redRequiresSeverityConfirmation` that
 * matched on ambiguous wording asks its probe sequence first — but confirmed
 * red flags (cannot speak, blue lips, SOB + chest pain, syncope) still bypass
 * every probe and go straight to 911. That floor is not flag-dependent logic;
 * it is checked before the flag is consulted.
 */
export function isSobProbingV2Enabled(): boolean {
  return TRUE_FLAG_VALUES.has((process.env.SOB_PROBING_V2 || '').trim().toLowerCase());
}

/**
 * Red flags that are never probed — if any of these is present the patient
 * needs 911 now, and asking another question costs time they may not have.
 */
const CONFIRMED_RED_FLAG_PATTERNS: RegExp[] = [
  // Cannot complete a sentence / cannot breathe.
  /\b(?:can't|cannot|cant)\s+(?:breathe|catch my breath|speak|talk|finish a sentence)\b/i,
  /\b(?:gasping|choking|suffocating)\b/i,
  /\bfeeling of drowning\b/i,
  // Cyanosis, in either word order: "blue lips" and "my lips are turning blue"
  // are the same emergency, and patients say it both ways.
  /\b(?:blue|bluish|purple|grey|gray)\s+(?:lips?|face|fingers?|fingertips?|nails?|skin)\b/i,
  /\b(?:lips?|face|fingers?|fingertips?|nails?|skin)\b[^.?!]{0,30}\b(?:blue|bluish|purple)\b/i,
  /\bcyanosis\b/i,
  // Breathing trouble WITH chest pain, or syncope.
  /\bchest (?:pain|pressure|tightness|squeezing)\b/i,
  /\b(?:fainted|fainting|passed out|syncope|lost consciousness|blacked out)\b/i,
];

/** Does the patient's own wording contain a confirmed, unprobeable red flag? */
export function hasConfirmedRedFlag(
  text: string,
  input?: TriageEscalationInput,
  options: { chestNeedsFloorSign?: boolean } = {}
): boolean {
  // FEATURE_SYMPTOM_CHECK (dark): chest pain counts only WITH breathing trouble
  // (what the list's own comment says); a bare chest pain goes to the check.
  const patterns = options.chestNeedsFloorSign
    ? CONFIRMED_RED_FLAG_PATTERNS.filter((p) => p !== CHEST_CONFIRMED_PATTERN)
    : CONFIRMED_RED_FLAG_PATTERNS;
  const chestWithBreathing = (t: string) =>
    Boolean(options.chestNeedsFloorSign) && CHEST_CONFIRMED_PATTERN.test(t) && CHEST_BREATHING_PATTERN.test(t);
  if (patterns.some((pattern) => pattern.test(text)) || chestWithBreathing(text)) return true;
  // An explicitly reported red flag counts even if the free text is vague.
  const reported = [...(input?.redFlags ?? []), ...(input?.associatedSymptoms ?? [])].join(' ');
  return reported ? patterns.some((p) => p.test(reported)) || chestWithBreathing(`${text} ${reported}`) : false;
}

const CHEST_CONFIRMED_PATTERN = CONFIRMED_RED_FLAG_PATTERNS.find((p) => p.source.startsWith('\\bchest'))!;
const CHEST_BREATHING_PATTERN = /\b(?:short(?:ness)? of breath|trouble breathing|hard to breathe|can(?:'|no)?t breathe|breathless|struggling to breathe)\b/i;

/**
 * FEATURE_SYMPTOM_CHECK (dark): what the symptom check answered for a RED rule
 * it owns (chest, heartbeat, breathing on non-ED lanes). The caller renders
 * the words; the check's runner has already raised the alert for a decided
 * RED or YELLOW.
 */
export type TriageSymptomCheckResult =
  | { status: 'asking'; question: string }
  | {
      status: 'decided';
      tier: 'red' | 'yellow' | 'green';
      level: Extract<EscalationLevel, 'urgent' | 'emergency'> | null;
      say: string;
      escalationId: string | null;
    };

/** The RED rules the symptom check owns (their bare mentions ask first). */
export const SYMPTOM_CHECK_TRIAGE_PROMPT_TYPES: ReadonlySet<string> = new Set(['chest-pain-syncope', 'dyspnea-worsening']);

export type TriageEscalationSuspectedType =
  | 'breathing'
  | 'chest_pain_or_syncope'
  | 'weight_or_fluid'
  | 'edema'
  | 'blood_pressure_or_dizziness'
  | 'medication'
  | 'infection'
  | 'copd'
  | 'fatigue_or_functional_decline'
  | 'confusion_or_neurologic'
  | 'airway_or_allergic'
  | 'unknown';

export type TriageEscalationInput = {
  action?: TriageEscalationAction;
  suspectedType?: TriageEscalationSuspectedType;
  patientStatement?: string;
  evidence?: string[];
  redFlags?: string[];
  volunteeredVitalsOrDeviceData?: string[];
  associatedSymptoms?: string[];
  baselineKnown?: boolean;
  newOrWorsening?: 'new' | 'worse' | 'improving' | 'same_as_baseline' | 'unknown';
  uncertainty?: 'low' | 'medium' | 'high';
  /**
   * How many clarification questions have already been asked and answered for
   * this concern (SOB_PROBING_V2). Threaded back in by the caller on each
   * round trip so the probe SEQUENCE advances — before this, only
   * followUpQuestions[0] was ever surfaced and every round re-asked it.
   */
  questionIndex?: number;
};

export type TriageEscalationOutput = {
  status:
    | 'triage_active'
    | 'needs_clarification'
    | 'needs_live_evidence'
    | 'created'
    | 'cancelled'
    | 'not_escalation'
    | 'emergency_guidance_required'
    | 'duplicate_existing'
    | 'error';
  zone: 'red' | 'yellow' | 'none' | 'unknown';
  level?: Extract<EscalationLevel, 'urgent' | 'emergency'>;
  promptType?: string;
  patientMessage: string;
  nextQuestion?: string;
  /**
   * Index to pass back as `questionIndex` on the next call so the probe
   * sequence advances instead of repeating its first question.
   */
  nextQuestionIndex?: number;
  clinicianSummaryFacts: string[];
  missingFacts: string[];
  escalationId?: string;
  reasonForHeather: string;
  continueNormalAgenda: boolean;
};

type TriageRule = {
  suspectedTypes: TriageEscalationSuspectedType[];
  promptType: string;
  zone: 'red' | 'yellow';
  level: Extract<EscalationLevel, 'urgent' | 'emergency'>;
  reason: string;
  patterns: RegExp[];
  followUpQuestions: string[];
  redFlagPatterns?: RegExp[];
  /**
   * SOB_PROBING_V2: this RED rule may have matched on ambiguous wording, so
   * confirm severity before sending the patient to 911. Only set on rules whose
   * patterns can fire on a chronic, stable presentation — never on rules that
   * only match confirmed red flags.
   */
  redRequiresSeverityConfirmation?: boolean;
};

const WEIGHT_RED_ASSOCIATED_SYMPTOM_PATTERNS: RegExp[] = [
  /\b(?:severe|bad|terrible)\s+(?:shortness of breath|breathing trouble)\b/i,
  /\b(?:can't|cannot|cant)\s+(?:breathe|catch my breath|lie flat)\b/i,
  /\bchest (?:pain|pressure|tightness|discomfort)\b/i,
  /\bconfus(?:ed|ion)\b/i,
];

function isDetailedEscalationResult(
  value: string | CreateEscalationToolResult
): value is CreateEscalationToolResult {
  return typeof value === 'object' && value !== null && 'status' in value && 'escalationId' in value;
}

function buildDuplicatePatientMessage(rule: TriageRule): string {
  if (rule.zone === 'red') {
    // The full 9-1-1 script is spoken once, on the first emergency result; a
    // duplicate means it was already read, so follow-ups use the short repeat.
    return `This still sounds like a medical emergency. ${buildEmergency911Repeat('en')}`;
  }

  return 'Your care team already has an active alert for this concern. I am going to ask one focused question so they have the most useful update.';
}

const RED_RULES: TriageRule[] = [
  {
    // Airway obstruction / choking — immediate 9-1-1, never probed. Listed first
    // so a blocked airway can never be out-competed by another RED rule.
    suspectedTypes: ['airway_or_allergic'],
    promptType: 'airway-obstruction',
    zone: 'red',
    level: 'emergency',
    reason: 'Choking or an object stuck in the throat — threatened airway',
    patterns: [
      /\bchoking\b/i,
      /\bcan(?:'|no)?t\s+swallow\b/i,
      /\b(?:something|food|a pill|an object|it(?:'s| is))\s+(?:is\s+)?stuck\s+in\s+(?:my\s+)?throat\b/i,
      /\bstuck\s+in\s+my\s+throat\b/i,
    ],
    followUpQuestions: [
      'Are you able to breathe or speak at all right now?',
      'Is someone with you who can help?',
    ],
  },
  {
    // Anaphylaxis / severe allergic reaction — immediate 9-1-1, never probed.
    suspectedTypes: ['airway_or_allergic'],
    promptType: 'anaphylaxis',
    zone: 'red',
    level: 'emergency',
    reason: 'Throat/face swelling or severe allergic reaction — possible anaphylaxis',
    patterns: [
      /\b(?:throat|tongue|lips?|face)\s+(?:is\s+)?(?:swelling|swollen|closing|tightening)\b/i,
      /\bthroat\s+(?:is\s+)?closing\b/i,
      /\banaphylaxis\b/i,
      /\b(?:severe\s+)?allergic reaction\b/i,
      /\bhives\b.{0,40}\b(?:breath|swallow|throat)\b/i,
    ],
    followUpQuestions: [
      'Is your throat, tongue, or face swelling right now?',
      'Do you have an epinephrine auto-injector (EpiPen) with you?',
    ],
  },
  {
    suspectedTypes: ['breathing'],
    promptType: 'dyspnea-worsening',
    zone: 'red',
    level: 'emergency',
    reason: 'Severe breathing trouble at rest or inability to speak comfortably',
    patterns: [
      /\b(?:severe|bad|terrible)\s+(?:shortness of breath|breathing trouble)\b/i,
      /\b(?:can't|cannot|cant)\s+(?:breathe|catch my breath|speak|talk)\b/i,
      /\bgasping\b/i,
      /\bfeeling of drowning\b/i,
      // Colour words count only about the body ("my lips are blue", "turning
      // gray"). The old ungrouped /\bblue|bluish|gray|grey|cyanosis\b/ matched a
      // bare "gray" or "blueberries" anywhere and raised an emergency.
      /\b(?:lips?|skin|face|fingers?|fingertips?|nails?|tongue|mouth|hands?|toes?)\b[^.?!]{0,40}\b(?:blue|bluish|gr[ae]y|purple|ashen)\b/i,
      /\b(?:blue|bluish|gr[ae]y|purple|ashen)\s+(?:lips?|skin|face|fingers?|fingertips?|nails?|tongue)\b/i,
      /(?<!\b(?:hair|beard)\b[^.?!]{0,40})\b(?:turn(?:ing|ed|s)?|going|gone|went|look(?:s|ing|ed)?)\s+(?:blue|bluish|gr[ae]y|ashen)\b/i,
      /\bcyano(?:sis|tic)\b/i,
    ],
    followUpQuestions: [
      // Probe SEQUENCE, asked one per turn (SOB_PROBING_V2). Ordered so the
      // most decisive question comes first: a patient who is breathless at
      // rest is a different patient from one breathless on exertion.
      'Are you short of breath even while sitting still, or only when you move around?',
      'Can you speak in full sentences right now, or do you have to stop to catch your breath?',
      'Is this different from your usual breathing, or about the same as it always is?',
      'Did this come on suddenly, or has it built up over days?',
    ],
    // Ambiguous wording ("bad shortness of breath") fires this rule for a COPD
    // patient describing their stable baseline. Confirm severity before 911 —
    // but see hasConfirmedRedFlag: a real red flag skips every probe.
    redRequiresSeverityConfirmation: true,
  },
  {
    suspectedTypes: ['chest_pain_or_syncope'],
    promptType: 'chest-pain-syncope',
    zone: 'red',
    level: 'emergency',
    reason: 'Chest pain, fainting, or dangerous rhythm symptoms',
    patterns: [
      /\bchest (?:pain|pressure|tightness|squeezing|discomfort)\b/i,
      /\b(?:fainted|fainting|passed out|syncope|lost consciousness|blacked out)\b/i,
      /\bheart (?:racing|fluttering|beating irregularly)\b/i,
      /\birregular heartbeat\b/i,
    ],
    followUpQuestions: [
      'Are you having chest pain or pressure right now?',
      'Did you faint, pass out, or nearly pass out?',
    ],
  },
  {
    suspectedTypes: ['confusion_or_neurologic'],
    promptType: 'hypoperfusion-signs',
    zone: 'red',
    level: 'emergency',
    reason: 'New confusion, stroke-like symptoms, or poor perfusion signs',
    patterns: [
      // Grouped (the old pattern's alternation had no boundaries), and being
      // confused ABOUT medicines, papers or a schedule is not a neurologic sign.
      // "Confused about where I am" still matches.
      /\b(?:new confusion|confused(?!\s+(?:about|over|with|by)\s+(?:\w+\s+){0,3}?(?:meds?|medications?|medicines?|pills?|instructions?|schedule|appointments?|bills?|paperwork|papers|forms?|insurance|doses?)\b)|disoriented|can't wake|cannot wake|hard to wake)\b/i,
      /\b(?:face droop|facial droop|slurred speech|difficulty speaking|sudden weakness)/i,
      /\b(?:cool clammy|clammy skin|feel like (?:i|they) will pass out)\b/i,
    ],
    followUpQuestions: [
      'Is the confusion or weakness new today?',
      'Is there any face drooping, trouble speaking, or one-sided weakness?',
    ],
  },
  {
    suspectedTypes: ['weight_or_fluid'],
    promptType: 'weight-gain-rapid',
    zone: 'red',
    level: 'emergency',
    reason: 'Rapid fluid/weight change with severe associated symptoms',
    patterns: [
      /\b(?:gained|gone up|went up|put on|up)\b.{0,50}\b(?:pounds?|lbs?)\b/i,
    ],
    redFlagPatterns: WEIGHT_RED_ASSOCIATED_SYMPTOM_PATTERNS,
    followUpQuestions: [
      'Are you also having shortness of breath, chest discomfort, or confusion?',
      'Is this weight change new over the last day or two?',
    ],
  },
  {
    suspectedTypes: ['infection'],
    promptType: 'infection-signs',
    zone: 'red',
    level: 'emergency',
    reason: 'Possible severe infection with heart-failure risk features',
    patterns: [
      /\b(?:fever|chills|infection|sepsis)\b/i,
    ],
    redFlagPatterns: [
      /\b(?:confus(?:ed|ion)|can't stay awake|cannot stay awake|hard to wake)\b/i,
      /\b(?:breathing much faster|very fast breathing)\b/i,
      /\b(?:systolic|blood pressure).{0,20}\b(?:under|below|less than)\s*90\b/i,
    ],
    followUpQuestions: [
      'Are you confused, very weak, or having much faster breathing than usual?',
      'Do you know your temperature or blood pressure right now?',
    ],
  },
];

const YELLOW_RULES: TriageRule[] = [
  {
    // PE workup (dyspnea workflow STEP 2). AND-gated: `patterns` = one-sided leg
    // signs, `redFlagPatterns` = the pleuritic-chest / new-dyspnea half. Both must
    // be present (ruleMatches requires patterns AND redFlagPatterns), so isolated
    // leg swelling falls through to edema, not PE. Listed first so a PE picture
    // gets its specific promptType before the generic dyspnea rule below. A
    // severe-at-rest / gasping / syncope presentation is caught earlier by the
    // RED rules, so this stays the non-emergent workup path.
    suspectedTypes: ['breathing', 'chest_pain_or_syncope', 'edema', 'weight_or_fluid'],
    promptType: 'pulmonary-embolism',
    zone: 'yellow',
    level: 'urgent',
    reason: 'Possible pulmonary embolism — one-sided leg swelling/pain with pleuritic chest pain or new dyspnea',
    patterns: [
      /\b(?:one|left|right)\s+(?:leg|calf)\b/i,
      /\b(?:leg|calf)\s+(?:is\s+)?(?:swollen|swelling|painful|hurts?|red|warm)\b/i,
      /\bswollen\s+(?:leg|calf)\b/i,
      /\bblood clot\b/i,
    ],
    redFlagPatterns: [
      /\b(?:sharp|stabbing)\s+chest pain\b/i,
      // Block 16 audit: patients say "it's sharp in my chest when I breathe in"
      // at least as often as "sharp chest pain" — the pleuritic half must catch it.
      /\b(?:sharp|stabbing|catch(?:es|ing)?)\b[^.?!]{0,30}\bchest\b[^.?!]{0,40}\bbreath(?:e|ing|s)?\b/i,
      /\bchest (?:pain|hurts?)\b[^.?!]{0,40}\b(?:breathe|breathing|breath)\b/i,
      /\b(?:hurts?|pain(?:ful)?)\s+(?:to|when)\s+breath(?:e|ing)\b/i,
      /\bshort(?:ness)? of breath|breathless|newly winded\b/i,
    ],
    followUpQuestions: [
      'Is one leg more swollen or painful than the other?',
      'Is the chest pain sharp and worse when you breathe in?',
      'Have you had recent surgery, a long trip, or extended time in bed?',
    ],
  },
  {
    suspectedTypes: ['breathing'],
    promptType: 'dyspnea-worsening',
    zone: 'yellow',
    level: 'urgent',
    reason: 'New or worsening shortness of breath compared with baseline',
    patterns: [
      /\b(?:short(?:ness)? of breath|breathless|winded|trouble breathing|hard to breathe)/i,
      /\b(?:more pillows?|recliner|can't lie flat|cannot lie flat|orthopnea)/i,
      /\bwake(?:s|ing)? up (?:at night )?(?:gasping|short of breath)\b/i,
    ],
    followUpQuestions: [
      'Compared with your usual baseline, is the breathing worse, better, or about the same?',
      'Does it happen at rest, with usual activity, or when lying flat?',
    ],
  },
  {
    suspectedTypes: ['weight_or_fluid'],
    promptType: 'weight-gain-rapid',
    zone: 'yellow',
    level: 'urgent',
    reason: 'Concerning weight gain or fluid change without emergency symptoms',
    patterns: [
      /\b(?:gained|gone up|went up|put on|up)\b.{0,50}\b(?:pounds?|lbs?)\b/i,
    ],
    followUpQuestions: [
      'Is that weight change new over the last few days, and how does it compare with your usual weight?',
      'Have you noticed new swelling or more shortness of breath with it?',
    ],
  },
  {
    suspectedTypes: ['edema', 'weight_or_fluid'],
    promptType: 'edema-new-worsening',
    zone: 'yellow',
    level: 'urgent',
    reason: 'New or worsening swelling compared with baseline',
    patterns: [
      /\b(?:swelling|swollen|edema|puffy|ankles?\b|legs?\b|feet\b|belly|abdomen|waistband|shoes tight|socks tight)/i,
    ],
    followUpQuestions: [
      'Is the swelling new or worse than your usual baseline?',
      'Where is the swelling, and is your breathing different too?',
    ],
  },
  {
    suspectedTypes: ['blood_pressure_or_dizziness'],
    promptType: 'hypotension-fall-risk',
    zone: 'yellow',
    level: 'urgent',
    reason: 'Dizziness, low blood pressure symptoms, or fall risk',
    patterns: [
      /\b(?:dizzy|lightheaded|woozy|almost fell|near fall|fell\b|fall(?:s|en|ing)?\b|low blood pressure|blood pressure low)/i,
      /\b(?:systolic|blood pressure).{0,20}\b(?:under|below|less than)\s*(?:90|95)\b/i,
    ],
    followUpQuestions: [
      'Does the dizziness happen when you stand up?',
      'Have you fallen, nearly fallen, or measured a low blood pressure?',
    ],
  },
  {
    suspectedTypes: ['medication'],
    promptType: 'medication-non-adherence',
    zone: 'yellow',
    level: 'urgent',
    reason: 'Medication access, adherence, or dosing problem that needs care-team review',
    patterns: [
      /\b(?:missed|skipped|forgot|ran out|out of|stopped taking|double dose|extra dose|took both|all at once|wrong time)/i,
      /\b(?:medications?|meds?\b|pills?|water pill|diuretic|dose|refill)/i,
    ],
    followUpQuestions: [
      'Which medication was affected, and when was the last dose you took?',
      'Did you run out, forget, stop because of side effects, or take it differently than prescribed?',
    ],
  },
  {
    suspectedTypes: ['fatigue_or_functional_decline'],
    promptType: 'severe-fatigue',
    zone: 'yellow',
    level: 'urgent',
    reason: 'New or markedly worse fatigue or functional decline',
    patterns: [
      /\b(?:exhausted|severe fatigue|very tired|markedly worse fatigue|can't do|cannot do|harder to shower|harder to dress|household tasks)/i,
    ],
    followUpQuestions: [
      'Is this tiredness new or much worse than your usual baseline?',
      'Is it stopping you from basic activities like showering, dressing, or preparing food?',
    ],
  },
  {
    suspectedTypes: ['infection'],
    promptType: 'infection-signs',
    zone: 'yellow',
    level: 'urgent',
    reason: 'Infection or viral symptoms that could worsen heart failure',
    patterns: [
      // "flu" and "cold" are whole words: the old pattern matched "fluid".
      /\b(?:fever|chills|cough|flu\b|cold\b|infection|yellow mucus|green mucus|phlegm)/i,
    ],
    followUpQuestions: [
      'Have you had a fever or chills, and has your breathing changed since this started?',
      'Are you feeling confused, unusually sleepy, or much weaker than usual?',
    ],
  },
  {
    suspectedTypes: ['copd'],
    promptType: 'copd-exacerbation',
    zone: 'yellow',
    level: 'urgent',
    // Block 16 (Dr. Jawad STEP 2): "mild-moderate wheezing + known asthma/COPD,
    // not responding to rescue inhaler" → INTERNAL to CTP (yellow), never 911 on
    // its own. Asthma added — the row is asthma OR COPD.
    reason: 'Possible asthma/COPD flare or rescue inhaler not helping',
    patterns: [
      /\b(?:copd|asthma|wheez(?:e|ing)|rescue inhaler|albuterol|more mucus|thicker mucus|yellow mucus|green mucus|chest cold)/i,
    ],
    followUpQuestions: [
      'How is your breathing compared with your usual COPD baseline?',
      'Are you using your rescue inhaler more often, and is it helping?',
    ],
  },
];

function parseArgs(functionArgs: string | object): TriageEscalationInput {
  if (typeof functionArgs === 'string') {
    return JSON.parse(functionArgs) as TriageEscalationInput;
  }
  return functionArgs as TriageEscalationInput;
}

function combinedText(input: TriageEscalationInput): string {
  return [
    input.patientStatement,
    ...(input.evidence ?? []),
    ...(input.redFlags ?? []),
    ...(input.associatedSymptoms ?? []),
    ...(input.volunteeredVitalsOrDeviceData ?? []),
  ]
    .filter(Boolean)
    .join(' ')
    .trim();
}

/**
 * Historical / negated framing that can never satisfy a RED criterion: "no
 * chest pain", "the chest pain from last week resolved", "history of syncope".
 * Live-evidence rule (2026-08-20): a 9-1-1 instruction rests only on what the
 * patient reports as happening NOW on this call.
 */
const PRIOR_CONTEXT_GUARD =
  /\b(prior|previous(ly)?|last (call|time|week)|yesterday|earlier|history of|resolved|no longer|denies?|denied)\b/i;

/**
 * Text that may satisfy a RED rule: only what the patient actually said on this
 * call (patientStatement) plus explicitly reported red flags — never evidence /
 * associatedSymptoms / volunteeredVitalsOrDeviceData, which the model has
 * filled from memory or prior-call context in live traces.
 */
function redEvidenceText(input: TriageEscalationInput): string {
  return [input.patientStatement, ...(input.redFlags ?? [])]
    .filter((item): item is string => !!item?.trim())
    .join(' ')
    .trim();
}

/** Clause-level RED match: skips negated and historical clauses. */
function redClauseMatches(pattern: RegExp, text: string): boolean {
  for (const clause of splitTranscriptIntoClauses(text)) {
    if (PRIOR_CONTEXT_GUARD.test(clause)) continue;
    if (EMERGENCY_SAFETY_NEGATIVE_PATTERNS.some((negative) => negative.test(clause))) continue;
    if (pattern.test(clause)) return true;
  }
  return false;
}

function ruleMatches(rule: TriageRule, input: TriageEscalationInput, text: string): boolean {
  const suspected = input.suspectedType ?? 'unknown';
  // Independent emergency signs always win, even when Heather categorized the
  // original concern differently (for example, weight gain plus “can't breathe”)
  // — but only for text the patient actually said (see redEvidenceText).
  const typeCompatible =
    rule.zone === 'red' || suspected === 'unknown' || rule.suspectedTypes.includes(suspected);
  if (!typeCompatible) return false;
  const matchText = rule.zone === 'red' ? redEvidenceText(input) : text;
  const patternMatches =
    rule.zone === 'red'
      ? (pattern: RegExp) => redClauseMatches(pattern, matchText)
      : (pattern: RegExp) => pattern.test(matchText);
  if (!rule.patterns.some(patternMatches)) return false;
  if (rule.promptType === 'weight-gain-rapid') {
    const weightGain = extractReportedWeightGain(matchText);
    if (!weightGain) return false;
    const zone = classifyDanielsWeightGain({
      gainLbs: weightGain.gainLbs,
      hours: weightGain.hours,
      hasSevereAssociatedSymptoms: WEIGHT_RED_ASSOCIATED_SYMPTOM_PATTERNS.some((pattern) =>
        rule.zone === 'red' ? redClauseMatches(pattern, matchText) : pattern.test(text)
      ),
    });
    return zone === rule.zone;
  }
  if (rule.redFlagPatterns?.length) {
    return rule.redFlagPatterns.some(patternMatches);
  }
  return true;
}

function buildFacts(input: TriageEscalationInput, rule?: TriageRule): string[] {
  const facts = [
    input.patientStatement?.trim(),
    ...(input.evidence ?? []),
    ...(input.associatedSymptoms ?? []),
    ...(input.volunteeredVitalsOrDeviceData ?? []),
  ].filter((item): item is string => !!item?.trim());

  if (input.newOrWorsening && input.newOrWorsening !== 'unknown') {
    facts.push(`Change from baseline: ${input.newOrWorsening}`);
  }
  if (rule) {
    facts.push(`Matched triage criterion: ${rule.reason}`);
  }

  return Array.from(new Set(facts));
}

function findRule(input: TriageEscalationInput): TriageRule | undefined {
  const text = combinedText(input);
  return (
    RED_RULES.find((rule) => ruleMatches(rule, input, text)) ??
    YELLOW_RULES.find((rule) => ruleMatches(rule, input, text))
  );
}

function requiresBaselineClarification(
  input: TriageEscalationInput,
  rule: TriageRule,
  text: string
): boolean {
  if (rule.zone === 'red') {
    // SOB probe-before-911 (MED-26), dark behind SOB_PROBING_V2. Flag off →
    // RED never clarifies, which is today's behavior exactly.
    if (!isSobProbingV2Enabled()) return false;
    if (!rule.redRequiresSeverityConfirmation) return false;
    // HARD SAFETY FLOOR: a confirmed red flag is never probed.
    if (hasConfirmedRedFlag(text, input)) return false;
    // Already probed to the end of the sequence → stop asking and act.
    if ((input.questionIndex ?? 0) >= rule.followUpQuestions.length) return false;
    // A patient who has confirmed this is new/worse at rest does not need more
    // probing; severity is established.
    if (input.baselineKnown === true && (input.newOrWorsening === 'new' || input.newOrWorsening === 'worse')) {
      return false;
    }
    return true;
  }
  return input.baselineKnown !== true || !input.newOrWorsening || input.newOrWorsening === 'unknown';
}

function baselineLooksStable(input: TriageEscalationInput): boolean {
  return input.baselineKnown === true && input.newOrWorsening === 'same_as_baseline';
}

function improvingStillMeetsCurrentYellow(rule: TriageRule, text: string): boolean {
  switch (rule.promptType) {
    case 'weight-gain-rapid':
      // The shared classifier already confirmed a current Daniels window.
      return true;
    case 'hypotension-fall-risk':
      return (
        /\b(?:fell|near fall|almost fell)\b/i.test(text) ||
        /\b(?:systolic|blood pressure).{0,20}\b(?:under|below|less than)\s*(?:90|95)\b/i.test(text)
      );
    case 'medication-non-adherence':
      return /\b(?:missed|skipped|ran out|out of|stopped taking|double dose|extra dose|took both|all at once|wrong time)\b/i.test(text);
    case 'infection-signs':
      return /\b(?:fever|chills)\b/i.test(text);
    case 'copd-exacerbation':
      return /\b(?:rescue inhaler|albuterol).{0,30}\b(?:more|often|not helping)\b|\b(?:yellow|green) mucus\b/i.test(text);
    case 'severe-fatigue':
      return /\b(?:can't|cannot) do|harder to (?:shower|dress)|unable to (?:shower|dress|prepare food)\b/i.test(text);
    case 'dyspnea-worsening':
      return /\bat rest|more pillows?|can't lie flat|cannot lie flat|wake(?:s|ing)? up (?:at night )?(?:gasping|short of breath)\b/i.test(text);
    default:
      return false;
  }
}

export function getTriageEscalationTool(): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'triage_escalation',
      description:
        'Start or update a focused escalation triage path when the patient reports a possible RED/YELLOW heart-failure or safety sign. Use action="cancel" when follow-up clarifies the concern is baseline or not concerning. The backend decides whether to create an urgent/emergency escalation, ask for one more detail, or return not_escalation.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['start', 'update', 'finalize', 'cancel'],
            description: 'Use start for a new concern, update after a follow-up answer, finalize when enough facts are known, and cancel when the concern is clearly baseline/not concerning.',
          },
          suspectedType: {
            type: 'string',
            enum: [
              'breathing',
              'chest_pain_or_syncope',
              'weight_or_fluid',
              'edema',
              'blood_pressure_or_dizziness',
              'medication',
              'infection',
              'copd',
              'fatigue_or_functional_decline',
              'confusion_or_neurologic',
              'airway_or_allergic',
              'unknown',
            ],
            description: 'Best clinical category for the patient concern.',
          },
          patientStatement: {
            type: 'string',
            description: 'The exact patient statement or concise paraphrase that triggered triage.',
          },
          evidence: {
            type: 'array',
            items: { type: 'string' },
            description: 'Patient-reported facts relevant to the concern. Include time course, severity, and what changed.',
          },
          redFlags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Any emergency signs the patient reported, such as severe breathing trouble, chest pain, syncope, new confusion, stroke-like symptoms, or cyanosis.',
          },
          volunteeredVitalsOrDeviceData: {
            type: 'array',
            items: { type: 'string' },
            description: 'Only include vitals, oxygen, heart rate, blood pressure, or device alert information if the patient volunteered it or context provides it.',
          },
          associatedSymptoms: {
            type: 'array',
            items: { type: 'string' },
            description: 'Symptoms occurring with the concern, such as swelling with weight gain or dyspnea with infection.',
          },
          baselineKnown: {
            type: 'boolean',
            description: 'Whether Heather knows if this is changed from the patient baseline.',
          },
          newOrWorsening: {
            type: 'string',
            enum: ['new', 'worse', 'improving', 'same_as_baseline', 'unknown'],
            description:
              'Current trajectory versus baseline. Use improving when the symptom remains present but is less frequent or severe.',
          },
          uncertainty: {
            type: 'string',
            enum: ['low', 'medium', 'high'],
            description: 'How certain Heather is about the concern and classification.',
          },
          questionIndex: {
            type: 'number',
            description:
              'How many probe questions have already been asked for this concern. Omit (or 0) on the first call. On every follow-up call, pass back the `nextQuestionIndex` value returned by the previous triage_escalation result — otherwise the probe sequence repeats its first question forever.',
          },
        },
        required: ['action', 'suspectedType', 'patientStatement', 'evidence', 'redFlags', 'baselineKnown', 'uncertainty'],
      },
    },
  };
}

function auditZoneForOutput(zone: TriageEscalationOutput['zone']): 'red' | 'yellow' | 'none' | 'unclear' {
  return zone === 'unknown' ? 'unclear' : zone;
}

async function persistTriageDecision(params: {
  patientId: string;
  transcriptId?: string;
  conversationId?: string;
  input?: TriageEscalationInput;
  rawInput: string | object;
  output: TriageEscalationOutput;
}): Promise<void> {
  if (!process.env.DATABASE_URL) {
    return;
  }

  try {
    const { conversationAuditRepository } = await import(
      '../../storage/src/repositories/conversation-audit-repository'
    );
    await conversationAuditRepository.createTriageDecision({
      patientId: params.patientId || null,
      transcriptId: params.transcriptId || null,
      conversationId: params.conversationId || null,
      action: params.input?.action ?? null,
      status: params.output.status,
      suspectedType: params.input?.suspectedType ?? null,
      baselineKnown: params.input?.baselineKnown ?? null,
      newOrWorsening: params.input?.newOrWorsening ?? null,
      uncertainty: params.input?.uncertainty ?? null,
      zone: auditZoneForOutput(params.output.zone),
      level: params.output.level ?? null,
      promptType: params.output.promptType ?? null,
      patientStatement: params.input?.patientStatement ?? null,
      evidence: params.input?.evidence ?? [],
      redFlags: params.input?.redFlags ?? [],
      associatedSymptoms: params.input?.associatedSymptoms ?? [],
      volunteeredVitalsOrDeviceData: params.input?.volunteeredVitalsOrDeviceData ?? [],
      clinicianSummaryFacts: params.output.clinicianSummaryFacts ?? [],
      missingFacts: params.output.missingFacts ?? [],
      reasonForHeather: params.output.reasonForHeather,
      rawInput: params.input ?? params.rawInput,
      rawOutput: params.output,
      escalationId: params.output.escalationId ?? null,
    });
  } catch (error) {
    logger.warn('Failed to persist triage decision', {
      patientId: params.patientId,
      transcriptId: params.transcriptId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Block 15 (2026-08-18): the YELLOW acknowledgement names the REAL destination
 * and ends with the plan's confirmation question. Reviewed sentence structure
 * (escalate + educate, MED-13) is kept; only "your care team" is replaced by
 * the resolved label and the follow-up/number check is appended. Exported for
 * tests.
 */
export function buildYellowAcknowledgement(
  destinationLabel?: string,
  includeNumberCheck: boolean = true,
  lane?: 'ed_discharge',
  /** ED_WHERE_TO_GO (WS-B): the resolver's line for this sign. Omitted = today's line. */
  destinationLine?: string
): string {
  const who = destinationLabel?.trim() || 'your care team';
  // ED discharge lane (Oct 15, 2026): no follow-up promise; the patient calls
  // their own doctor's office today (or, with WHERE TO GO, goes where the
  // table sends this sign).
  if (lane === 'ed_discharge') {
    return `That sounds concerning. ${buildOwnDoctorAcknowledgement('en', who, 'urgent', destinationLine ? { destinationLine } : {})} Let me ask one focused question to understand what changed.`;
  }
  // Block 1.2 (CTP #3): the follow-up belongs to "your care team" — never
  // "someone", never a named person alone. `who` carries the commitment form.
  // Block 1.4 (CTP #3): the number check is asked at most once per call.
  const numberCheck = includeNumberCheck ? ' — is this the right number for them?' : '.';
  return `That sounds concerning, and I've notified ${who}. Your care team will follow up with you${numberCheck} Changes like this are worth checking early, because catching them sooner is what keeps people out of the hospital. Until you hear from them, keep an eye on how you feel and reach out if it gets worse. Let me ask one focused question to help them understand what changed.`;
}

export async function processTriageEscalationToolCall(params: {
  patientId: string;
  transcriptId?: string;
  conversationId?: string;
  functionArgs: string | object;
  /**
   * Block 15: who is actually being notified for THIS patient (org + route),
   * e.g. "Jeanette and Kay, your care managers" or "the emergency department's
   * follow-up team". Defaults to the generic "your care team" when omitted.
   */
  destinationLabel?: string;
  /**
   * Block 1.4 (CTP #3): false once the callback number was confirmed on this
   * call (or the record already carries phoneVerifiedAt), so the yellow
   * acknowledgement stops asking "is this the right number for them?".
   */
  includeNumberCheck?: boolean;
  /** ED discharge lane (Oct 15, 2026): the yellow acknowledgement promises no follow-up. */
  lane?: 'ed_discharge';
  /**
   * ED_WHERE_TO_GO (WS-B): this conversation's where-to-go inputs (ED lane).
   * The YELLOW acknowledgement names where to go for the sign; in the ED the
   * RED line is "tell your nurse or doctor right now" (invariant 8). Levels
   * and who is paged are unchanged. Omitted = today's lines.
   */
  whereToGo?: WhereToGoConversation;
  /**
   * FEATURE_SYMPTOM_CHECK (dark): set only when the symptom check runs on this
   * conversation. A RED rule it owns, with no confirmed floor sign, goes to the
   * check: its question comes back as needs_clarification; its decision is
   * returned as given (the runner raised the alert). Null back = today's path.
   */
  symptomCheck?: (i: { text: string; promptType: string }) => Promise<TriageSymptomCheckResult | null>;
  createEscalation: (args: {
    promptType: string;
    level: Extract<EscalationLevel, 'urgent' | 'emergency'>;
    reason: string;
    patientMessage: string;
  }) => Promise<string | CreateEscalationToolResult>;
}): Promise<TriageEscalationOutput> {
  const finish = async (
    input: TriageEscalationInput | undefined,
    output: TriageEscalationOutput
  ): Promise<TriageEscalationOutput> => {
    await persistTriageDecision({
      patientId: params.patientId,
      transcriptId: params.transcriptId,
      conversationId: params.conversationId,
      input,
      rawInput: params.functionArgs,
      output,
    });
    return output;
  };

  let input: TriageEscalationInput;
  try {
    input = parseArgs(params.functionArgs);
  } catch {
    return finish(undefined, {
      status: 'error',
      zone: 'unknown',
      patientMessage: 'I had trouble reading that concern. Please ask one brief clarification question.',
      clinicianSummaryFacts: [],
      missingFacts: ['valid triage tool arguments'],
      reasonForHeather: 'Invalid triage_escalation JSON arguments.',
      continueNormalAgenda: false,
    });
  }

  const text = combinedText(input);
  const clinicianSummaryFacts = buildFacts(input);

  if (input.action === 'cancel') {
    return finish(input, {
      status: 'cancelled',
      zone: 'none',
      patientMessage:
        'Thanks for clarifying. I am not sending an urgent alert from this detail.',
      clinicianSummaryFacts,
      missingFacts: [],
      reasonForHeather: 'Heather explicitly cancelled the clarified concern.',
      continueNormalAgenda: true,
    });
  }

  if (!text) {
    return finish(input, {
      status: 'needs_clarification',
      zone: 'unknown',
      patientMessage: 'I want to understand that clearly before I route it.',
      nextQuestion: 'Can you tell me what changed and when it started?',
      clinicianSummaryFacts,
      missingFacts: ['patient statement', 'time course', 'baseline/change'],
      reasonForHeather: 'No patient statement/evidence was provided to triage.',
      continueNormalAgenda: false,
    });
  }

  const rule = findRule(input);

  // Baseline and improving trajectories suppress only non-emergency symptom
  // mentions. Explicit current YELLOW thresholds (such as a measured low BP,
  // fall, medication error, or Daniels weight window) still create an alert.
  if (
    (!rule || rule.zone !== 'red') &&
    (baselineLooksStable(input) ||
      (input.newOrWorsening === 'improving' &&
        (!rule || !improvingStillMeetsCurrentYellow(rule, text))))
  ) {
    const improving = input.newOrWorsening === 'improving';
    return finish(input, {
      status: 'not_escalation',
      zone: 'none',
      patientMessage: improving
        ? 'I am glad this is improving. I will keep the update in your symptom history, and we can continue checking it.'
        : 'Thanks for clarifying. Since this sounds like your usual baseline, I am not sending an urgent alert from this detail.',
      clinicianSummaryFacts,
      missingFacts: [],
      reasonForHeather: improving
        ? 'Concern is improving and no independent current RED or YELLOW criterion is present.'
        : 'Concern appears stable at baseline and below YELLOW criteria.',
      continueNormalAgenda: true,
    });
  }

  if (!rule) {
    return finish(input, {
      status: 'not_escalation',
      zone: 'none',
      patientMessage:
        'Thanks for clarifying. I am not sending an urgent alert from that detail, but I will keep it in mind as we continue.',
      clinicianSummaryFacts,
      missingFacts: [],
      reasonForHeather: 'No RED or YELLOW criteria matched the patient-reported facts.',
      continueNormalAgenda: true,
    });
  }

  const facts = buildFacts(input, rule);
  if (requiresBaselineClarification(input, rule, text)) {
    // Walk the probe sequence one question per turn. Only followUpQuestions[0]
    // was ever surfaced before, so a multi-question sequence silently repeated
    // its first entry forever.
    const askedSoFar = Math.max(0, input.questionIndex ?? 0);
    const nextQuestion =
      rule.followUpQuestions[Math.min(askedSoFar, rule.followUpQuestions.length - 1)];
    return finish(input, {
      status: 'needs_clarification',
      zone: 'yellow',
      level: 'urgent',
      promptType: rule.promptType,
      patientMessage: 'That sounds important to understand.',
      nextQuestion,
      nextQuestionIndex: askedSoFar + 1,
      clinicianSummaryFacts: facts,
      missingFacts: ['baseline/change from usual'],
      reasonForHeather:
        'YELLOW criteria may be present, but baseline/new-or-worsening status is unknown. ' +
        `Ask ONLY the nextQuestion above, then call triage_escalation again with questionIndex=${askedSoFar + 1} so the next question in the sequence is returned instead of repeating this one.`,
      continueNormalAgenda: false,
    });
  }

  // FEATURE_SYMPTOM_CHECK (dark): a bare chest, heartbeat or breathing mention asks first.
  if (
    params.symptomCheck &&
    rule.zone === 'red' &&
    SYMPTOM_CHECK_TRIAGE_PROMPT_TYPES.has(rule.promptType) &&
    !hasConfirmedRedFlag(text, input, { chestNeedsFloorSign: true })
  ) {
    const checked = await params.symptomCheck({ text, promptType: rule.promptType }).catch(() => null);
    if (checked?.status === 'asking') {
      return finish(input, {
        status: 'needs_clarification',
        zone: 'unknown',
        promptType: rule.promptType,
        patientMessage: '',
        nextQuestion: checked.question,
        clinicianSummaryFacts: facts,
        missingFacts: ['the symptom check answers'],
        reasonForHeather:
          'A symptom check asks before any alert for this symptom. Ask ONLY the nextQuestion, warmly, then call triage_escalation again with what they answer. Do not say 9-1-1, the emergency room, or how serious it might be yet. An immediate 9-1-1 sign (they fainted, cannot speak in full sentences, are struggling to breathe) is not a check: report it at once.',
        continueNormalAgenda: false,
      });
    }
    if (checked?.status === 'decided') {
      const red = checked.tier === 'red' || checked.level === 'emergency';
      return finish(input, {
        status: checked.tier === 'green' ? 'not_escalation' : red ? 'emergency_guidance_required' : 'created',
        zone: checked.tier === 'green' ? 'none' : red ? 'red' : 'yellow',
        ...(checked.tier === 'green' ? {} : { level: red ? ('emergency' as const) : ('urgent' as const) }),
        promptType: rule.promptType,
        patientMessage: checked.say,
        clinicianSummaryFacts: facts,
        missingFacts: [],
        ...(checked.escalationId ? { escalationId: checked.escalationId } : {}),
        reasonForHeather:
          checked.tier === 'green'
            ? 'The symptom check decided: noted for the care team, no alert. Say the patientMessage, then continue.'
            : 'The symptom check decided and the alert already went out. Say the patientMessage as given; do not call create_escalation for it.',
        continueNormalAgenda: checked.tier === 'green',
      });
    }
  }

  if (rule.zone === 'red') {
    const escalationResult = params.patientId
      ? await params.createEscalation({
          promptType: rule.promptType,
          level: 'emergency',
          reason: rule.reason,
          patientMessage: input.patientStatement || text,
        })
      : undefined;
    const detailedEscalation = escalationResult && isDetailedEscalationResult(escalationResult)
      ? escalationResult
      : null;

    // Live-evidence gate (2026-08-20): the detector refused to create an
    // emergency row because nothing the patient said on THIS call supports it.
    // Ask the returned question instead of reading the 9-1-1 script — never
    // fall through to emergency_guidance_required without a created row.
    if (detailedEscalation?.status === 'needs_live_evidence') {
      return finish(input, {
        status: 'needs_live_evidence',
        zone: 'red',
        level: 'urgent',
        promptType: rule.promptType,
        patientMessage: 'I want to check on that with you directly before doing anything else.',
        nextQuestion: detailedEscalation.speakToPatient,
        clinicianSummaryFacts: facts,
        missingFacts: ['a statement from the patient on this call supporting an emergency'],
        reasonForHeather:
          detailedEscalation.reasonForHeather ||
          'No statement on this call supports an emergency. Ask the question, then call triage_escalation again with what the patient says now.',
        continueNormalAgenda: false,
      });
    }

    const escalationId =
      typeof escalationResult === 'string'
        ? escalationResult
        : detailedEscalation?.escalationId ?? undefined;
    const isDuplicate = detailedEscalation?.status === 'duplicate_existing';

    const inEdRedLine =
      params.lane === 'ed_discharge' && params.whereToGo?.setting === 'in_ed' && isEdWhereToGoEnabled()
        ? resolveForConversation(params.whereToGo, text, 'red').spokenLine
        : undefined;
    return finish(input, {
      status: isDuplicate ? 'duplicate_existing' : 'emergency_guidance_required',
      zone: 'red',
      level: 'emergency',
      promptType: rule.promptType,
      patientMessage: isDuplicate
        ? buildDuplicatePatientMessage(rule)
        : inEdRedLine ?? buildEmergency911Instruction('en', { destinationLabel: params.destinationLabel }),
      nextQuestion: rule.followUpQuestions[0],
      clinicianSummaryFacts: facts,
      missingFacts: [],
      escalationId,
      reasonForHeather: rule.reason,
      continueNormalAgenda: false,
    });
  }

  const escalationResult = params.patientId
    ? await params.createEscalation({
        promptType: rule.promptType,
        level: 'urgent',
        reason: rule.reason,
        patientMessage: input.patientStatement || text,
      })
    : undefined;
  const detailedEscalation = escalationResult && isDetailedEscalationResult(escalationResult)
    ? escalationResult
    : null;
  const escalationId =
    typeof escalationResult === 'string'
      ? escalationResult
      : detailedEscalation?.escalationId ?? undefined;
  const isDuplicate = detailedEscalation?.status === 'duplicate_existing';

  return finish(input, {
    status: isDuplicate ? 'duplicate_existing' : 'created',
    zone: 'yellow',
    level: 'urgent',
    promptType: rule.promptType,
    // Escalate + educate (MED-13): a non-emergency escalation owes the patient
    // one lay reason it matters and one concrete next step, not just the fact
    // that an alert went out.
    patientMessage: isDuplicate
      ? buildDuplicatePatientMessage(rule)
      : buildYellowAcknowledgement(
          params.destinationLabel,
          params.includeNumberCheck ?? true,
          params.lane,
          params.lane === 'ed_discharge' && params.whereToGo && isEdWhereToGoEnabled()
            ? resolveForConversation(params.whereToGo, text, 'yellow', undefined, undefined, { symptomDefault: true }).spokenLine
            : undefined
        ),
    nextQuestion: rule.followUpQuestions[0],
    clinicianSummaryFacts: facts,
    missingFacts: [],
    escalationId,
    reasonForHeather: rule.reason,
    continueNormalAgenda: false,
  });
}
