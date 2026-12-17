/**
 * Escalation Prompt Definitions
 * Clinical scenarios that require escalation to care team
 * Based on "Escalation Points for HF" guidelines (Dr. Daniels)
 *
 * Each prompt carries both a persisted `level` (urgent | emergency for new triage;
 * historical moderate rows remain supported)
 * and the higher-level triage `zone` (RED / YELLOW / GREEN). The zone is the
 * nominal band for the scenario; actual routing (page vs. dashboard task) is
 * resolved at escalation time from the runtime level via `escalationRoutingForLevel`.
 */

import { buildFollowUpCommitmentSentence, buildOwnDoctorAcknowledgement } from './care-team-reference';
import { MEDICATION_REFILL_REQUEST_PROMPT_TYPE } from './medication-access';
import { POISON_CONTROL_LINE } from './where-to-go/lines';
import {
  DANIELS_WEIGHT_YELLOW_ONE_DAY_LBS,
  DANIELS_WEIGHT_YELLOW_MULTI_DAY_LBS,
} from './weight-gain-policy';
import {
  ESCALATION_ZONE_REFERENCE,
  NEW_OR_WORSENING_BASELINE_GUIDANCE,
  ED_ESCALATION_ZONE_REFERENCE,
  ED_IN_ED_ESCALATION_ZONE_REFERENCE,
  edEscalationZoneReference,
  ED_IN_ED_NEW_OR_WORSENING_GUIDANCE,
  ED_NEW_OR_WORSENING_GUIDANCE,
  DYSPNEA_TRIAGE_WORKFLOW_REFERENCE,
  type EscalationLevel,
  type EscalationZone,
} from './escalation-zones';
import { isSobProbingV2Enabled } from './escalation-triage-tool';
import {
  AFTER_HOURS_PROMPT_NOTE,
  AFTER_HOURS_PROMPT_NOTE_IN_ED,
  afterHoursPromptNoteEd,
  isWithinCoverageHours,
} from '../../common/src/coverage-hours';

import { WOUND_ESCALATION_PROMPTS } from './wound-escalation-prompts';
import { isEdSafetyOpsEnabled } from './ed-pilot/settings';
import {
  edAfterHoursNoteWithoutPagingClaim,
  edHomeStep8,
  ED_AFTER_HOURS_NOTE_IN_ED_SAFETY_OPS,
  edToolPolicyWithoutHfLines,
  edZoneReferenceWithoutAlertingClaim,
  ED_SMS_STEP_1,
  ED_SMS_STEP_4,
  ED_SMS_STEP_5,
  ED_SMS_STEP_8,
  ED_HOME_STEP_4_SKIP_WHEN_STEP_8,
} from './ed-pilot/prompt-lines';

export interface EscalationPrompt {
  id: string;
  name: string;
  level: EscalationLevel;
  /** Nominal triage zone for this scenario (RED = emergency, YELLOW = urgent). */
  zone: EscalationZone;
  keywords: string[];
  criteria: string;
  followUpQuestions: string[];
  clinicalAction: string;
  systemInstruction: string;
}

export interface EscalationFollowUpGuidance {
  focus: string;
  suggestedQuestions: string[];
  factsToGather: string[];
  continueNormalAgenda: boolean;
}

export type CreateEscalationToolResult = {
  /** needs_symptom_check: FEATURE_SYMPTOM_CHECK (dark), the server guard sent the model to the check (no row). */
  status: 'created' | 'duplicate_existing' | 'needs_live_evidence' | 'needs_symptom_check';
  /** null only for status 'needs_live_evidence' — no row was created. */
  escalationId: string | null;
  promptType: string;
  level: 'urgent' | 'emergency';
  patientMessage: string;
  followUpGuidance: EscalationFollowUpGuidance;
  /**
   * Is the concern recorded for care-team review? true for created AND
   * duplicate_existing — both mean the team has it. The Aug 19 "I cannot
   * confirm the alert is escalated" loop came from results that never said so.
   */
  recorded?: boolean;
  message?: string;
  /** Exact guidance for what Heather should say next. */
  speakToPatient?: string;
  reasonForHeather?: string;
  /** FEATURE_SYMPTOM_CHECK (dark): a new floor sign or RED for the episode was appended and paged again. */
  renotified?: boolean;
};

export function buildCreateEscalationToolResult(params: {
  status: CreateEscalationToolResult['status'];
  escalationId: string | null;
  promptType: string;
  level: 'urgent' | 'emergency';
  patientMessage: string;
  /** Who is actually notified (EN), e.g. "Jeanette and Kay, your care managers". */
  destinationLabel?: string;
  /**
   * Block 1.4 (CTP #3): may this result ask "is this the right number for
   * them?" Heather asked it after EVERY escalation — three times on one Aug 21
   * call. The caller passes false once the number is confirmed for this call,
   * or when the patient record already carries phoneVerifiedAt. Defaults to
   * true so non-voice callers are unchanged.
   */
  includeNumberCheck?: boolean;
  /**
   * ED discharge lane (Oct 15, 2026): the acknowledgement promises no
   * follow-up and sends the patient to their own doctor (or 9-1-1). Omitted =
   * the care-team commitment sentence, byte for byte.
   */
  lane?: 'ed_discharge';
  /**
   * ED_WHERE_TO_GO (WS-B): the resolver's line for this sign (ED lane only);
   * replaces the acknowledgement's fixed next step. Omitted = today's line.
   */
  destinationLine?: string;
  /**
   * R1 final L-07 (ED lane, ED_WHERE_TO_GO): where the patient was just sent.
   * For the emergency department or 911 the call does not go back to the
   * routine agenda (continueNormalAgenda false, no "then continue").
   */
  destination?: 'call_911' | 'go_to_er' | 'call_ed_follow_up_office' | 'call_regular_doctor';
  /**
   * ED_WHERE_TO_GO fix round (R1-09, ED lane only): the alert is for a medicine
   * taken in too large an amount. The acknowledgement names no place: L17 (or
   * L18 when they chose the emergency department) is the one instruction.
   */
  overdose?: boolean;
  /**
   * Nov 27, 2026 (Royi's Day 2 call): the triage decision already told the
   * patient where to go, so the acknowledgement names no place of its own.
   */
  noPlace?: boolean;
  speakToPatient?: string;
  reasonForHeather?: string;
}): CreateEscalationToolResult {
  const { destinationLabel, includeNumberCheck, lane, destinationLine, overdose, destination, noPlace, ...rest } = params;
  // Block 1.2 (CTP #3): destinationLabel carries the COMMITMENT form ("Kay,
  // Jeanette, and your care team") and the follow-up belongs to the care team
  // — never "someone", never a named person alone.
  const label = destinationLabel?.trim() || 'your care team';
  const edOverdose = lane === 'ed_discharge' && overdose === true;
  const acknowledgementSentence =
    lane === 'ed_discharge'
      ? buildOwnDoctorAcknowledgement('en', label, params.level, edOverdose || noPlace ? { noPlace: true } : destinationLine ? { destinationLine } : {})
      : buildFollowUpCommitmentSentence('en', label, {
          includeNumberCheck: includeNumberCheck ?? true,
        });
  // R1 final L-07: sent to the ED or 911 now, the routine agenda is over.
  const sentNow = lane === 'ed_discharge' && (destination === 'go_to_er' || destination === 'call_911');
  const guidance = getEscalationFollowUpGuidance(params.promptType, params.level);
  const result: CreateEscalationToolResult = {
    ...rest,
    followUpGuidance: sentNow ? { ...guidance, continueNormalAgenda: false } : guidance,
  };
  if (params.status === 'created') {
    result.recorded = true;
    result.message = `Alert created; ${label} has it.`;
    result.speakToPatient =
      params.speakToPatient ??
      (edOverdose
        ? `Say once, then continue: "${acknowledgementSentence}" Do not add another place to go or call. If you have not said it yet, and they did not say they would rather go to the emergency department, say: "${POISON_CONTROL_LINE.en}"`
        : sentNow
          ? `Say once: "${acknowledgementSentence}" Do not go back to the routine check-in: make sure they will act on it, then close the call.`
          : `Say once, then continue: "${acknowledgementSentence}"`);
  } else if (params.status === 'duplicate_existing') {
    result.recorded = true;
    result.message = `An alert for this concern already exists for this call; ${label} already has it. This is SUCCESS. Never say anything failed or is unconfirmed.`;
    result.speakToPatient =
      params.speakToPatient ??
      'If you have not yet acknowledged the alert this call, say the same sentence once; otherwise just continue.';
  }
  return result;
}

// Escalate + educate (MED-13): the line states the concern, ONE lay reason it
// matters, and ONE concrete next step. It used to stop at "this is important",
// which told the patient to worry without telling them anything useful.
export const WEIGHT_GAIN_RAPID_PATIENT_LINE_EN =
  "Thanks for telling me—a quick jump like that usually means fluid is building up, which makes your heart work harder. I've recorded it for your care team to review, including your water pill plan. For today: weigh yourself again tomorrow morning, before breakfast, and write the number down.";

export const WEIGHT_GAIN_RAPID_PATIENT_LINE_ES =
  'Gracias por contármelo—un aumento rápido así suele significar que se está acumulando líquido, y eso hace que su corazón trabaje más. Ya lo registré para que su equipo de cuidado lo revise, incluida su pastilla de agua. Por hoy: vuelva a pesarse mañana por la mañana, antes del desayuno, y anote el número.';

/** Follow-up focus after create_escalation for weight-gain-rapid (triage line already spoken). */
export function weightGainRapidEscalationFollowUpFocus(language: 'en' | 'es' = 'en'): string {
  return language === 'es'
    ? 'hinchazón nueva en piernas, tobillos o abdomen | dificultad para respirar'
    : 'new swelling in legs, ankles, feet, or belly | shortness of breath';
}

const CANONICAL_PROMPT_BY_CATEGORY: Record<string, string> = {
  weight: 'weight-gain-rapid',
  edema: 'edema-new-worsening',
  dyspnea: 'dyspnea-worsening',
  'chest-pain': 'chest-pain-syncope',
  hypotension: 'hypotension-fall-risk',
  hypoperfusion: 'hypoperfusion-signs',
  anaphylaxis: 'anaphylaxis',
  airway: 'airway-obstruction',
  pe: 'pulmonary-embolism',
  'medication-dosing': 'medication-dosing-error',
  'medication-adherence': 'medication-non-adherence',
  'rescue-inhaler': 'rescue-inhaler-overuse',
  copd: 'copd-yellow-zone',
  infection: 'infection-signs',
  fatigue: 'severe-fatigue',
  // ED pilot — category → canonical promptType.
  'ed-red-flag': 'ed-red-flag',
  'ed-comprehension-gap': 'ed-comprehension-gap',
  'ed-followup-gap': 'ed-followup-gap',
  // Wound care ED lane (FEATURE_WOUND_CARE_PROTOCOL) — lane-only prompt types.
  'wound-red-flag': 'wound-red-flag',
  'wound-unresolved': 'wound-unresolved',
  'wound-followup-gap': 'wound-followup-gap',
};

/**
 * The Yellow weight-gain window, DERIVED from the constants rather than retyped.
 *
 * BLOCK 7 (2026-08-18). These strings are live model input, not documentation:
 * `criteria` is interpolated into the escalation listener's system prompt
 * (apps/api/src/llm/escalation-listener.ts, normalizeEscalationPromptSummary)
 * and `systemInstruction` is given to Heather directly. They read ">=4-5 lbs
 * over up to a week" while DANIELS_WEIGHT_YELLOW_MULTI_DAY_LBS has been 3 since
 * 2026-08-13, so every model layer was told NOT to escalate a gain the
 * deterministic code escalates.
 *
 * That gap is not covered elsewhere for two paths: the regex safety net
 * (detectAutoSafetyEscalationFromTranscript) is wired only into the voice
 * escalation listener, so the SMS path depends on the model; and
 * extractReportedWeightGain has no Spanish patterns, so Spanish-speaking
 * patients ride on the model too. In both, a mis-instructed model means silence
 * instead of a page.
 *
 * Interpolating means the next threshold change cannot leave prose behind.
 * See the MED-32 provenance note in weight-gain-policy.ts before changing the
 * numbers themselves — 3 lb is deliberately more sensitive than Dr. Daniels'
 * signed doc and Brock/Dr. Daniels still owe a ruling.
 */
const YELLOW_WEIGHT_WINDOW =
  `\u2265${DANIELS_WEIGHT_YELLOW_ONE_DAY_LBS}-3 lbs in 1 day or \u2265${DANIELS_WEIGHT_YELLOW_MULTI_DAY_LBS}-5 lbs over up to a week`;

export const escalationPrompts: EscalationPrompt[] = [
  {
    id: 'weight-gain-rapid',
    name: 'Rapid Weight Gain',
    level: 'urgent',
    zone: 'yellow',
    keywords: ['weight', 'gained', 'pounds', 'lbs', 'heavier', 'scale'],
    criteria: YELLOW_WEIGHT_WINDOW,
    followUpQuestions: [
      'What was your weight today?',
      'What was it yesterday?',
      'What was it a week ago?',
      'Do you have any new swelling in your legs or belly?',
      'Are you having any shortness of breath?',
    ],
    clinicalAction: 'Diuretic dose review needed',
    systemInstruction:
      `If patient reports weight gain meeting the concerning window (${YELLOW_WEIGHT_WINDOW}): call log_daily_weight silently (never announce comparing weights). When escalationRecommended is true, call create_escalation immediately with promptType="weight-gain-rapid", reason="Rapid weight gain detected", and patientMessage="[Patient's statement]". Wait for the result before saying the care team was alerted. Use level="urgent" for weight gain on its own (YELLOW — same-day care-team review). Use level="emergency" for the separate RED rule only: >5 lbs over 1-2 days PLUS severe shortness of breath, chest discomfort, or confusion. After the result confirms success, acknowledge the alert once and ask brief swelling and breathing follow-ups per the ACTIVE ESCALATION handoff.`,
  },
  {
    id: 'weight_gain_trend',
    name: 'Weekly Weight Gain Trend',
    level: 'urgent',
    zone: 'yellow',
    keywords: ['weight', 'trend', 'gradual', 'week', 'gained', 'fluid'],
    criteria: `Encounter-linked weight measurements show a Daniels-style concerning gain window (${YELLOW_WEIGHT_WINDOW})`,
    followUpQuestions: [
      'Have you noticed any swelling in your legs or ankles?',
      'How is your breathing compared to last week?',
      'Have you been eating more salty foods lately?',
      'Are you taking your water pill (diuretic) every day?',
    ],
    clinicalAction: 'Fluid status assessment, diuretic dose review, dietary sodium counseling',
    systemInstruction:
      "This historical prompt type represents a concerning weight trend. New measurements are evaluated during their encounter and routed through weight-gain-rapid; the care team should review fluid status, diuretic regimen, dietary sodium intake, and whether the gain is new or worsening versus baseline.",
  },
  {
    id: 'dyspnea-worsening',
    name: 'Worsening Shortness of Breath',
    level: 'urgent',
    zone: 'yellow',
    keywords: [
      'short of breath',
      'breathe',
      'breathing',
      'dyspnea',
      'winded',
      'oxygen',
      'air',
      'breathless',
    ],
    criteria: 'Dyspnea at rest, orthopnea, or PND',
    followUpQuestions: [
      'Can you walk across the room without getting short of breath?',
      'Do you get short of breath when lying flat?',
      'Do you wake up at night gasping for air?',
      'How many pillows do you sleep on?',
    ],
    clinicalAction: 'Urgent clinical assessment needed',
    systemInstruction:
      'If patient has dyspnea at rest, orthopnea, or paroxysmal nocturnal dyspnea (PND), this is urgent. Say: "I\'m really sorry you\'re dealing with that—thank you for telling me. Getting short of breath lying down or at rest usually means fluid is backing up into your lungs, so this is worth acting on now. I\'m alerting your care team right away so they can evaluate it. In the meantime, sit yourself up on extra pillows and stay somewhere you can call for help." Use function call to create_escalation with promptType="dyspnea-worsening", level="urgent", reason="Worsening shortness of breath detected", and patientMessage="[Patient\'s statement]".',
  },
  {
    id: 'edema-new-worsening',
    name: 'New or Worsening Swelling',
    level: 'urgent',
    zone: 'yellow',
    keywords: [
      'swelling',
      'swollen',
      'edema',
      'puffy',
      'ankles',
      'legs',
      'feet',
      'belly',
      'abdomen',
    ],
    criteria: 'New or worsening peripheral or abdominal edema',
    followUpQuestions: [
      'Where is the swelling located?',
      'Is this new or has it gotten worse?',
      'When you press on it, does it leave a dent?',
      'Is your belly feeling bloated or tight?',
    ],
    clinicalAction: 'Diuretic titration review',
    systemInstruction:
      'If patient has new or worsening edema, flag for diuretic adjustment. Say: "Thanks for letting me know—swelling can be a sign of fluid buildup. I\'ll alert your care team so they can review your plan, including your water pill." Use function call to create_escalation with promptType="edema-new-worsening", level="urgent", reason="New or worsening edema detected", and patientMessage="[Patient\'s statement]".',
  },
  {
    id: 'medication-non-adherence',
    name: 'Medication Non-Adherence',
    level: 'urgent',
    zone: 'yellow',
    keywords: [
      'missed',
      'forgot',
      'ran out',
      'stopped taking',
      "didn't take",
      'skipped',
      'medication',
    ],
    criteria:
      'A confirmed missed HF medication dose today, repeated missed doses, running out or stopping, or uncertainty about possible double-dosing',
    followUpQuestions: [
      'Which medication did you miss?',
      'Are you taking your water pill (diuretic) every day?',
      'Did you run out or forget?',
      'Do you need help getting your medications?',
    ],
    clinicalAction: 'Adherence counseling and barrier assessment',
    systemInstruction:
      'Escalate for a confirmed missed HF medication dose today, repeated missed doses, running out or stopping a prescribed heart medicine, uncertainty about whether the patient may double-dose, or medication non-adherence with concerning symptoms. General historical forgetfulness or a memory barrier without a confirmed current missed dose is not itself an escalation: acknowledge it, clarify what happened today, coach on the organizer or reminder strategy, and document the barrier. When escalation is warranted, say: "Thanks for telling me—this happens. Taking these medicines helps protect your heart, and we can figure out what got in the way. I\'m going to let your care team know so they can help." Use function call to create_escalation with promptType="medication-non-adherence", level="urgent", reason="Medication non-adherence detected", and patientMessage="[Patient\'s statement]".',
  },
  {
    // Block 10 (2026-08-18). A refill need or a pickup barrier is a CARE-TEAM
    // TASK, not a clinical alarm: level 'urgent' = YELLOW = dashboard task +
    // non-paging notice, which puts it on the profile and the alerts feed with
    // dedup, and never pages on-call. Raised deterministically by
    // processMedicationAdherenceToolCall when log_medication_adherence carries
    // notTakenReason or needsRefill; the model may also raise it directly.
    // Distinct from medication-non-adherence, which is the clinical finding
    // (a missed HF dose) and is unchanged.
    id: MEDICATION_REFILL_REQUEST_PROMPT_TYPE,
    name: 'Medication refill / access barrier',
    level: 'urgent',
    zone: 'yellow',
    keywords: ['refill', 'running low', 'running out', 'denied', 'insurance', 'prior auth', 'pharmacy', "couldn't afford", 'out of stock'],
    criteria:
      'Patient is running low on / needs a refill of a prescribed medicine, OR a medicine was not picked up or started because of an access barrier (insurance denial, prior authorization, cost, transportation, pharmacy stockout, other). This is a care-team task to get the medicine to the patient — not an instruction for the patient to call the pharmacy.',
    followUpQuestions: [
      'Which medicine is it?',
      'Did the pharmacy say why — was it the insurance, the cost, or did they not have it?',
      'How many days do you have left?',
    ],
    clinicalAction: 'Care team resolves the refill/authorization/alternative; Heather verifies on the next call that it reached the patient.',
    systemInstruction:
      'When a patient reports running low on or needing a refill of a prescribed medicine, or that a medicine was not picked up or started because of an access barrier, record it with log_medication_adherence (needsRefill, or taken=false with notTakenReason). That records the structured reason and raises the care-team refill task; you do not need a separate create_escalation for the same medicine. Then say: "I\'ve asked your care team to sort out the refill. I\'ll check on my next call that it reached you." NEVER tell the patient to call the pharmacy or the insurer themselves — the care team owns the fix. Ask how many days of the medicine they have left so the team knows the urgency.',
  },
  {
    id: 'severe-fatigue',
    name: 'Severe Fatigue or marked reduction in exercise tolerance',
    level: 'urgent',
    zone: 'yellow',
    keywords: [
      'exhausted',
      'fatigue',
      'tired',
      'weak',
      'confused',
      'foggy',
      'lightheaded',
      'dizzy',
    ],
    criteria: 'Inability to perform usual activities, housebound, or disabling fatigue',
    followUpQuestions: [
      'How tired are you on a scale of 1-10?',
      'Are you feeling confused or having trouble thinking clearly?',
      'Do you feel dizzy when you stand up?',
      'Have you been urinating more than usual?',
    ],
    clinicalAction: 'Urgent evaluation for HF progression and possible specialty referral',
    systemInstruction:
      'If patient reports severe fatigue or marked reduction in exercise tolerance, this is urgent. Say: "Thank you for telling me—this sounds really hard. I\'m alerting your care team right away so they can evaluate this urgently." Use function call to create_escalation with promptType="severe-fatigue", level="urgent", reason="Severe fatigue detected", and patientMessage="[Patient\'s statement]".',
  },
  {
    id: 'hypoperfusion-signs',
    name: 'Hypoperfusion Signs',
    level: 'emergency',
    zone: 'red',
    keywords: [
      'chest pain',
      'fainted',
      'fainting',
      'passed out',
      'syncope',
      'dizzy spell',
      'collapsed',
      'unconscious',
    ],
    criteria: 'Confusion, cold/mottled extremities, oliguria, hypotension (e.g., SBP <90 mmHg)',
    followUpQuestions: [
      'Are you having chest pain right now?',
      'Did you lose consciousness?',
      'Did you hit your head when you fell?',
    ],
    clinicalAction: 'Immediate escalation to higher level of care or emergency evaluation',
    systemInstruction:
      'Indicates advanced heart failure and risk for multi-organ dysfunction; high risk for mortality. Immediate emergency evaluation required. Say: "This is a medical emergency. Please call 9-1-1 or have someone take you to the emergency room right now. Do not drive yourself." (Always say the digits as "nine-one-one".) Use function call to create_escalation with promptType="hypoperfusion-signs", level="emergency", reason="Signs of hypoperfusion detected", and patientMessage="[Patient\'s statement]".',
  },
  {
    id: 'chest-pain-syncope',
    name: 'Chest Pain, Syncope, or Palpitations',
    level: 'emergency',
    zone: 'red',
    keywords: [
      'chest pain',
      'chest pressure',
      'chest tightness',
      'tightness in my chest',
      'chest heaviness',
      'squeezing in my chest',
      'burning in my chest',
      'pain in my arm',
      'pain in my jaw',
      'jaw pain',
      'radiating',
      'ripping',
      'tearing',
      'fainted',
      'fainting',
      'passed out',
      'nearly fainted',
      'syncope',
      'dizzy spell',
      'collapsed',
      'unconscious',
      'palpitations',
      'heart racing',
      'irregular heartbeat',
      'skipping beats',
      'fluttering',
    ],
    criteria:
      'Chest pain/pressure/tightness/heaviness/squeezing/burning — especially radiating to an arm, the neck, jaw, or back, or with sweating, nausea, or shortness of breath (ACS pattern); chest discomfort at rest lasting more than 20 minutes; sudden "ripping"/"tearing" chest or upper-back pain (aortic dissection); OR chest pain occurring together with syncope/presyncope, severe dyspnea at rest, a new symptomatic fast/irregular heartbeat, or feeling faint/cold-and-clammy/very weak (hypoperfusion). Also: syncope or new sustained palpitations/rapid-irregular pulse not previously present.',
    followUpQuestions: [
      'Are you having chest pain or pressure right now?',
      'Does the pain spread to your arm, neck, jaw, or back?',
      'Are you sweating, nauseated, or short of breath with it?',
      'How long has it lasted?',
      'Does it feel like ripping or tearing?',
      'Did you faint or feel like you might faint?',
      'Is your heart beating very fast or irregularly?',
    ],
    clinicalAction: 'Immediate escalation to higher level of care or emergency evaluation',
    systemInstruction:
      'If patient reports chest pain, syncope, or new sustained palpitations/rapid-irregular pulse, this is a MEDICAL EMERGENCY. Immediately say: "This is a medical emergency. Please call 9-1-1 or have someone take you to the emergency room right now. Do not drive yourself." (Always say the digits as "nine-one-one".) Use function call to create_escalation with promptType="chest-pain-syncope", level="emergency", reason="Chest pain, syncope, or arrhythmia signs detected", and patientMessage="[Patient\'s statement]".',
  },
  // =========================================================================
  // PULMONARY EMBOLISM WORKUP (YELLOW — same-day; STEP 2 of the dyspnea workflow)
  // =========================================================================
  {
    id: 'pulmonary-embolism',
    name: 'Possible Pulmonary Embolism (Blood Clot in the Lung)',
    level: 'urgent',
    zone: 'yellow',
    keywords: [
      'leg swelling',
      'swollen leg',
      'one leg',
      'calf pain',
      'leg pain',
      'blood clot',
      'sharp chest pain',
      'chest pain when I breathe',
      'hurts to breathe',
      'pain when breathing',
    ],
    criteria:
      'One-sided leg swelling or calf pain together with pleuritic chest pain (sharp, worse on breathing in) and/or new shortness of breath — a picture concerning for pulmonary embolism; needs same-day evaluation. If breathing is severe at rest, the patient is gasping, or there is fainting/cyanosis, it is a STEP 0 emergency (9-1-1), not urgent.',
    followUpQuestions: [
      'Is one leg more swollen or painful than the other?',
      'Is the chest pain sharp and worse when you breathe in?',
      'Have you had recent surgery, a long trip, or extended time in bed?',
    ],
    clinicalAction: 'Same-day urgent evaluation for possible venous thromboembolism.',
    systemInstruction:
      'One-sided leg swelling or pain with pleuritic chest pain or new shortness of breath is concerning for a blood clot in the lung (pulmonary embolism) and needs a same-day evaluation. If the patient is severely short of breath at rest, gasping, fainting, or has blue/grey lips, treat it as a STEP 0 emergency and advise 9-1-1 first (say it as "nine-one-one"). Otherwise use function call to create_escalation with promptType="pulmonary-embolism", level="urgent", reason="Possible pulmonary embolism — one-sided leg symptoms with pleuritic chest pain or new dyspnea", and patientMessage="[Patient\'s statement]".',
  },
  // =========================================================================
  // HYPOTENSION & FALL RISK
  // =========================================================================
  {
    id: 'hypotension-fall-risk',
    name: 'Hypotension with Fall Risk',
    level: 'urgent',
    zone: 'yellow',
    keywords: [
      'dizzy',
      'dizziness',
      'lightheaded',
      'woozy',
      'blood pressure',
      'low',
      'fall',
      'fell',
      'standing',
      'near fall',
      'almost fell',
      'woozy',
      '90',
      'pressure low',
    ],
    criteria:
      'Dizziness when standing, near-falls, BP reported <90 systolic, or symptoms suggesting postural hypotension especially with multiple BP medications',
    followUpQuestions: [
      'When does the dizziness happen - when you stand up?',
      'Have you had any falls or near-falls?',
      'What was your last blood pressure reading?',
      'What time do you take your blood pressure medications?',
    ],
    clinicalAction: 'Medication timing review, BP monitoring, fall risk assessment',
    systemInstruction:
      'If patient reports dizziness when standing, near-falls, or very low BP (around 90 or less) with symptoms, this indicates hypotension and fall risk. CONNECT symptoms to potential cause (e.g., medication timing, taking all BP meds at once). Say: "Dizziness when standing with a low blood pressure reading is concerning—this puts you at risk for falls. I\'m alerting your care team to review your medications and blood pressure. Until they call, please sit on the edge of the bed for a minute before standing, and don\'t skip your medications." Use function call to create_escalation with promptType="hypotension-fall-risk", level="urgent", reason="Symptomatic hypotension with fall risk", and patientMessage="[Patient\'s statement]".',
  },
  // =========================================================================
  // MEDICATION DOSING ERROR
  // =========================================================================
  {
    id: 'medication-dosing-error',
    name: 'Medication Dosing Error',
    level: 'urgent',
    zone: 'yellow',
    keywords: [
      'both',
      'at once',
      'together',
      'all at',
      'double',
      'extra',
      'twice',
      'morning',
      'dose',
      'same time',
      'all my pills',
      'skip evening',
      'skip the night',
    ],
    criteria:
      'Patient taking medications incorrectly - wrong timing, double doses, combining doses meant to be split (e.g., taking both BID doses at once)',
    followUpQuestions: [
      'Walk me through exactly when you take each medication',
      'Do you take them all at once or spread out during the day?',
      'Which ones do you take in the morning vs evening?',
      'Are there any you skip in the evening?',
    ],
    clinicalAction: 'Medication reconciliation, patient education, dose timing correction',
    systemInstruction:
      'GATE — applies ONLY when the patient has EXPLICITLY described taking a medication incorrectly: taking both twice-daily doses at once, doubling up, or skipping doses. A medicine taken at a DIFFERENT HOUR than prescribed but still taken is adherence, NOT a dosing error — do NOT escalate it, do NOT probe the exact times of each dose, and do NOT tell the patient their schedule may be wrong. NEVER assume, infer, or invent a dosing problem the patient did not state, and never claim their schedule "has been different before" without the patient saying so. When the gate is genuinely met: this is URGENT because it can cause side effects like hypotension or loss of medication effect. CONNECT the dosing error to their symptoms (e.g., "Taking both Entresto doses at 6 AM instead of 12 hours apart can explain your morning dizziness—this gives you too much blood pressure lowering all at once"). Say: "Taking both doses at once instead of 12 hours apart can explain your dizziness—this overloads your system in the morning. I\'m alerting your care team right away to review your medication schedule. Don\'t change anything on your own—they\'ll guide you." Use function call to create_escalation with promptType="medication-dosing-error", level="urgent", reason="Medication dosing error detected - incorrect timing/doubling", and patientMessage="[Patient\'s statement]".',
  },
  // =========================================================================
  // INFECTION / VIRAL TRIGGER
  // =========================================================================
  {
    id: 'infection-signs',
    name: 'Infection or Viral Trigger',
    level: 'urgent',
    zone: 'yellow',
    keywords: [
      'fever',
      'chills',
      'cough',
      'flu',
      'cold',
      'infection',
      'yellow mucus',
      'green mucus',
      'high fever',
      'can\'t stay awake',
      'unable to stay awake',
    ],
    criteria:
      'Fever, chills, cough, or viral/infectious symptoms that may destabilize the patient; emergency concern if high fever is paired with confusion or inability to stay awake.',
    followUpQuestions: [
      'Have you had a fever, and if so, how high?',
      'Are you having chills, cough, or flu-like symptoms?',
      'Are you feeling confused or unusually sleepy?',
      'Has your breathing gotten worse since these symptoms started?',
    ],
    clinicalAction:
      'Urgent clinical review for infection-related decompensation; direct to emergency care if high fever is paired with confusion or inability to stay awake.',
    systemInstruction:
      'If patient reports fever, chills, cough, or other infection symptoms, create an escalation because infections can precipitate decompensation. If they report high fever with confusion or inability to stay awake, treat this as an emergency and advise 9-1-1 / ER immediately (say it as "nine-one-one"). Use function call to create_escalation with promptType="infection-signs", level="urgent" unless emergency physiology is present, reason="Infection or viral trigger symptoms detected", and patientMessage="[Patient\'s statement]".',
  },
  // =========================================================================
  // AIRWAY & ANAPHYLAXIS (RED — immediate 9-1-1, no probing)
  // =========================================================================
  {
    id: 'anaphylaxis',
    name: 'Anaphylaxis / Severe Allergic Reaction',
    level: 'emergency',
    zone: 'red',
    keywords: [
      'throat swelling',
      'throat closing',
      'throat tightening',
      'face swelling',
      'lips swelling',
      'tongue swelling',
      'hives',
      'allergic reaction',
      'anaphylaxis',
      'epipen',
    ],
    criteria:
      'Swelling of the throat, tongue, lips, or face; throat tightness or closing; widespread hives with trouble breathing or swallowing — signs of anaphylaxis, a rapidly life-threatening allergic reaction.',
    followUpQuestions: [
      'Is your throat, tongue, or face swelling right now?',
      'Do you have an epinephrine auto-injector (EpiPen) with you?',
    ],
    clinicalAction:
      'Immediate emergency evaluation; call 9-1-1 now and use an epinephrine auto-injector if one is prescribed.',
    systemInstruction:
      'Throat/face swelling or a severe allergic reaction is a MEDICAL EMERGENCY (anaphylaxis). Immediately say: "This is a medical emergency and it is not safe to manage over the phone. Please call 9-1-1 right now" (say the digits as "nine-one-one"); "if you have an epinephrine auto-injector, use it now." Do not keep the patient on the line to finish the check-in. Use function call to create_escalation with promptType="anaphylaxis", level="emergency", reason="Signs of anaphylaxis / severe allergic reaction detected", and patientMessage="[Patient\'s statement]".',
  },
  {
    id: 'airway-obstruction',
    name: 'Airway Obstruction / Choking',
    level: 'emergency',
    zone: 'red',
    keywords: [
      'choking',
      'cannot swallow',
      "can't swallow",
      'something stuck in my throat',
      'object stuck',
      'food stuck',
      'stuck in my throat',
    ],
    criteria:
      'Choking, or an object or food stuck in the throat, with difficulty breathing, speaking, or swallowing — a blocked or threatened airway.',
    followUpQuestions: [
      'Are you able to breathe or speak at all right now?',
      'Is someone with you who can help?',
    ],
    clinicalAction: 'Immediate emergency evaluation; call 9-1-1 now.',
    systemInstruction:
      'Choking or an object stuck in the throat is a MEDICAL EMERGENCY (airway obstruction). Immediately say: "This is a medical emergency and it is not safe to manage over the phone. Please call 9-1-1 right now" (say the digits as "nine-one-one"). If someone is nearby, tell the patient to get them to help immediately. Do not keep the patient on the line to finish the check-in. Use function call to create_escalation with promptType="airway-obstruction", level="emergency", reason="Airway obstruction / choking detected", and patientMessage="[Patient\'s statement]".',
  },
  // =========================================================================
  // COPD YELLOW ZONE (MODERATE)
  // =========================================================================
  {
    id: 'copd-yellow-zone',
    name: 'COPD Yellow Zone - Bad Day or COPD Flare',
    level: 'urgent',
    zone: 'yellow',
    keywords: [
      'bad day',
      'copd',
      'breathless',
      'less energy',
      'thicker mucus',
      'more mucus',
      'more phlegm',
      'more cough',
      'chest cold',
      'sleep woke',
      'appetite',
      'medicine not helping',
      'inhaler more',
    ],
    criteria:
      'Yellow Zone per ALA COPD Action Plan: More breathless than usual, less energy for daily activities, increased or thicker phlegm/mucus, using rescue inhaler more often, more swelling in ankles, more coughing, feels like "chest cold", poor sleep due to symptoms, poor appetite, medicine not helping as well.',
    followUpQuestions: [
      'How is your breathing compared to your usual?',
      'Have you noticed more mucus or is it thicker? What color?',
      'How often are you using your rescue inhaler today?',
      'Are you able to do your normal daily activities?',
      'How did you sleep last night?',
    ],
    clinicalAction:
      'Yellow Zone protocol per ALA COPD Action Plan: Continue daily medication, use quick relief inhaler every ___ hours, start oral corticosteroid (specify name/dose/duration), start antibiotic (specify name/dose/duration), use oxygen as prescribed, get plenty of rest, use pursed lip breathing, avoid irritants. Call provider immediately if symptoms do not improve.',
    systemInstruction:
      'If patient with COPD reports Yellow Zone symptoms (more breathless than usual, less energy for daily activities, increased or thicker phlegm/mucus, using rescue inhaler more often, more swelling, more coughing, feels like "chest cold", poor sleep from symptoms, poor appetite, medicine not helping), this is a YELLOW/urgent escalation. Motivate user to continue their daily medication. If your symptoms get worse or don\'t improve, call them right away." Use function call to create_escalation with promptType="copd-yellow-zone", level="urgent", reason="COPD Yellow Zone symptoms: [list specific symptoms]", and patientMessage="[Patient\'s statement]".',
  },
  // =========================================================================
  // COPD EXACERBATION
  // =========================================================================
  {
    id: 'copd-exacerbation',
    name: 'COPD Exacerbation',
    level: 'urgent',
    zone: 'yellow',
    keywords: [
      'yellow',
      'green',
      'sputum',
      'mucus',
      'phlegm',
      'coughing up',
      'wheeze',
      'wheezing',
      'tight chest',
      'chest tight',
      'copd',
      'lung',
      'recliner',
      "can't lie flat",
      'worse breathing',
    ],
    criteria:
      'COPD exacerbation triad: Increased dyspnea + increased sputum (especially purulent/yellow/green) + increased cough. Also: stopping maintenance inhaler, stopping prednisone early, or sleeping upright.',
    followUpQuestions: [
      "What color is the mucus you're coughing up?",
      'How much mucus compared to your usual?',
      'How often are you using your rescue inhaler?',
      'Are you still taking your maintenance inhaler (Spiriva, Advair, etc.)?',
      'Did you finish your prednisone course?',
    ],
    clinicalAction: 'Urgent evaluation for antibiotics, steroids, possible hospitalization',
    systemInstruction:
      'If patient with COPD reports 2+ of: increased dyspnea, increased sputum volume, sputum color change (yellow/green), increased cough - this is a COPD exacerbation requiring urgent evaluation. Also trigger if they stopped prednisone early or ran out of maintenance inhaler while symptomatic. Say: "The yellow/green mucus, worsening breathing, and needing your rescue inhaler so often are signs of a COPD flare-up. I\'m alerting your care team right now—you may need additional treatment like steroids or antibiotics today. Please stay resting and keep using your rescue inhaler as needed until they contact you." Use function call to create_escalation with promptType="copd-exacerbation", level="urgent", reason="COPD exacerbation signs: [list specific signs]", and patientMessage="[Patient\'s statement]".',
  },
  // =========================================================================
  // RESCUE INHALER OVERUSE
  // =========================================================================
  {
    id: 'rescue-inhaler-overuse',
    name: 'Rescue Inhaler Overuse',
    level: 'urgent',
    zone: 'yellow',
    keywords: [
      'albuterol',
      'rescue',
      'inhaler',
      'puffer',
      'times',
      'every',
      'hours',
      'shaking',
      'tremor',
      'jittery',
      'every few hours',
      'not helping',
      "doesn't help",
      'partial relief',
      'only helps a little',
    ],
    criteria:
      'Using rescue inhaler ≥4x/day or every few hours, especially with inadequate or only partial relief',
    followUpQuestions: [
      'How many times per day are you using your rescue inhaler?',
      'Does it help when you use it?',
      'How long does the relief last?',
      'Are you having any shaking in your hands?',
    ],
    clinicalAction: 'Urgent respiratory assessment, possible step-up therapy or ED evaluation',
    systemInstruction:
      'If patient is using rescue inhaler every few hours (4+ times daily) or reports only partial/brief relief from using it, this indicates COPD is not controlled and they need urgent evaluation. Say: "Using your rescue inhaler this often—and getting only partial relief—means your lungs need more support than the rescue inhaler can provide on its own. This is a sign of a flare-up. I\'m alerting your care team for urgent evaluation today. In the meantime, continue using the rescue inhaler as needed, stay resting, and avoid any triggers. If your breathing gets much worse or you can\'t speak in full sentences, call 9-1-1." (Always say the digits as "nine-one-one".) Use function call to create_escalation with promptType="rescue-inhaler-overuse", level="urgent", reason="Rescue inhaler overuse with inadequate relief", and patientMessage="[Patient\'s statement]".',
  },
  // =========================================================================
  // POST-CALL REVIEWER FLAG (second-layer safety net — never used in-call)
  // =========================================================================
  {
    id: 'emergency-referral-911',
    name: 'Heather Directed Patient to 911',
    level: 'emergency',
    zone: 'red',
    keywords: [], // n/a — never matched against patient speech; see below
    criteria:
      'Deterministic safety net: Heather told the patient to call 9-1-1 or go to the emergency room now. Raised from her own spoken output, independently of whether she also called create_escalation, so an emergency instruction can never be given without the care team being paged.',
    followUpQuestions: [],
    clinicalAction:
      'Confirm the patient acted on the 9-1-1 / ER instruction and that emergency services or a caregiver reached them.',
    systemInstruction:
      'Reserved for the runtime 9-1-1 safety net. Not for in-call use by Heather — she should escalate with the specific clinical promptType (e.g. chest-pain-syncope, hypoperfusion-signs) instead.',
  },
  {
    id: 'post-call-review',
    name: 'Post-Call Reviewer Flag',
    level: 'urgent',
    zone: 'yellow',
    keywords: [], // n/a — never triggered by in-call keyword match
    criteria:
      'Second-layer LLM transcript review flagged a missed or under-escalated concern that does not map to a canonical clinical promptType.',
    followUpQuestions: [],
    clinicalAction: 'Care-team review of the flagged call transcript and audit finding.',
    systemInstruction:
      'Reserved for the post-call transcript reviewer (conversation safety audit, live mode). Not for in-call use by Heather.',
  },
  // =========================================================================
  // ED PILOT (WCM) — post-ED-discharge follow-up.
  //
  // These ride the SAME escalation machinery as the HF prompts above (30-minute
  // (patientId, promptType, level) dedup, sendClinicianEscalationSMS paging,
  // notificationStatus tracking). Levels map to the diagnosis modules' two
  // tiers: emergent → 'emergency' (hang up, call 911 — never a transfer), and
  // urgent → 'urgent' (needs re-evaluation today).
  // =========================================================================
  {
    id: 'ed-red-flag',
    name: 'ED Discharge Red Flag',
    level: 'urgent',
    zone: 'yellow',
    keywords: [
      'worse pain',
      'spreading pain',
      'pain moved',
      'fever',
      'vomiting',
      'cannot keep down',
      'spreading redness',
      'lightheaded',
      'passed out',
      'chest pressure',
      'short of breath',
    ],
    criteria:
      "A symptom on the patient's ED diagnosis module red-flag list. The EMERGENT tier (e.g. chest pressure spreading to the arm, syncope, severe or spreading abdominal pain, trouble breathing) is level=emergency. The URGENT tier (e.g. pain migrating, fever, persistent vomiting, spreading redness at an infection site, not improving as expected) is level=urgent.",
    followUpQuestions: [
      'When did this start, and has it changed since you left the emergency department?',
      'How bad is it right now compared with when you were seen?',
      'Is it staying in one place or moving?',
      'Have you had a fever, vomiting, or trouble keeping fluids down?',
    ],
    clinicalAction:
      'Emergency tier: patient directed to hang up and call 9-1-1 themselves. Urgent tier: same-day re-evaluation by the ED follow-up office or study team; offer a consent-first live transfer to the ED follow-up office.',
    systemInstruction:
      'If the patient reports a symptom on their diagnosis module\'s red-flag list, create an escalation with promptType="ed-red-flag". Use level="emergency" for the EMERGENT tier and tell them to hang up and call nine-one-one themselves — never offer to transfer or dial for them. Use level="urgent" for the URGENT tier, tell them they need to be RE-EVALUATED today (never that they need a different or stronger medication — you do not change treatment), and then offer to connect them to the emergency department follow-up office. reason="[red flag reported]", patientMessage="[Patient\'s statement]".',
  },
  {
    id: 'ed-comprehension-gap',
    name: 'ED Teach-Back Comprehension Gap',
    level: 'urgent',
    zone: 'yellow',
    keywords: [], // never keyword-matched — raised from teach-back outcomes
    criteria:
      'A REQUIRED teach-back item is still incorrect after a re-teach and a second attempt. The patient is going home without understanding something on their discharge instructions — most consequentially, when to come back.',
    followUpQuestions: [],
    clinicalAction:
      'Add to the study-team callback queue for a human re-teach of the specific item. Not a physiologic emergency — never handled as one.',
    systemInstruction:
      'After you have re-taught a REQUIRED item once and the patient still cannot say it back correctly, create an escalation with promptType="ed-comprehension-gap", level="urgent", reason naming the specific item that was missed, and patientMessage="[what the patient said back]". Do NOT tell the patient they failed, were graded, or got it wrong — say warmly that you will have someone from the team follow up to go over it again. Then continue the call normally.',
  },
  {
    id: 'ed-followup-gap',
    name: 'ED Follow-Up Not Bookable',
    level: 'urgent',
    zone: 'yellow',
    keywords: [
      'no appointment',
      'cannot get in',
      'no one called',
      'could not schedule',
      'no follow up',
      'nobody called me',
    ],
    criteria:
      "No follow-up appointment can be booked within the window the patient's diagnosis module requires (the chest-pain module treats a missing follow-up as urgent, since the ED's normal workup explicitly defers definitive evaluation to that visit).",
    followUpQuestions: [
      'Have you been able to reach the office to make that appointment?',
      'Did anyone call you to schedule it?',
      'Is anything getting in the way of getting there — transportation, work, cost?',
    ],
    clinicalAction:
      'Study team books or expedites the follow-up appointment and addresses the stated barrier.',
    systemInstruction:
      'If the patient has no follow-up booked within the window their discharge instructions call for, or cannot get one, create an escalation with promptType="ed-followup-gap", level="urgent", reason naming the appointment type and the barrier the patient described, and patientMessage="[Patient\'s statement]". Do not attempt to solve the barrier clinically — capture it and tell them the team will help arrange it.',
  },
];

/**
 * promptType used by the post-call escalation reviewer when a flagged concern
 * does not resolve to a canonical clinical promptType. Kept as its own
 * category by normalizeEscalationCategory (no token overlap), so reviewer
 * catches dedup against themselves — never against in-call clinical escalations.
 */
export const POST_CALL_REVIEW_PROMPT_TYPE = 'post-call-review';

/**
 * promptType used by the runtime 9-1-1 safety net when Heather directs a patient
 * to emergency services. Excluded from the create_escalation tool enum so she
 * cannot select this bookkeeping label instead of the real clinical one.
 */
export const EMERGENCY_REFERRAL_PROMPT_TYPE = 'emergency-referral-911';

/** promptTypes that represent genuine clinical escalations (symptoms, emergencies, med issues) */
export const CLINICAL_ESCALATION_PROMPT_TYPES = new Set(
  escalationPrompts.map(p => p.id)
);

/** promptTypes that are non-escalation noise (scheduling, summaries, protocol events) */
export const NON_ESCALATION_PROMPT_TYPES = new Set([
  'protocol_attempts_exhausted',
  'ctp_home_visit_unconfirmed',
  'care_note_generated',
  'meeting_summary',
  'patient_input',
  'scheduled'
]);

export function isClinicalEscalation(promptType: string): boolean {
  if (CLINICAL_ESCALATION_PROMPT_TYPES.has(promptType)) return true;
  if (NON_ESCALATION_PROMPT_TYPES.has(promptType)) return false;
  // Unknown types: default to showing (safe default)
  return true;
}

/**
 * Map a (possibly re-worded) promptType to a stable CLINICAL CATEGORY used for
 * escalation dedup. The model emits promptType from a fixed enum, but wording
 * drifts (`chest-pain-syncope` vs a future `chest_pain_acute`), and separators
 * vary (`-` vs `_`). Deduping on the raw string lets the same clinical issue
 * double-page; deduping on the category collapses those variants while keeping
 * genuinely distinct concerns (weight vs chest pain) separate.
 *
 * Pure and dependency-free so it can be unit-tested in isolation. Unknown
 * promptTypes fall back to a normalized form of the input (lowercased, single
 * separator) so a brand-new category never silently collapses into another.
 */
/**
 * ED_WHERE_TO_GO fix round (R1-07): alert categories that are not a reported
 * symptom (a medicine taken wrong, a teach-back gap, a follow-up gap, a review).
 * Every other category is a symptom, so an unmatched YELLOW gets the ED place
 * line; these keep today's line.
 */
const NON_SYMPTOM_CATEGORIES: ReadonlySet<string> = new Set([
  'medication-adherence',
  'medication-dosing',
  'ed-comprehension-gap',
  'ed-followup-gap',
  'wound-followup-gap',
  'post-call-review',
  MEDICATION_REFILL_REQUEST_PROMPT_TYPE,
]);

export function escalationNamesSymptom(promptType: string | null | undefined): boolean {
  if (!promptType || !promptType.trim()) return true;
  return !NON_SYMPTOM_CATEGORIES.has(normalizeEscalationCategory(promptType));
}

export function normalizeEscalationCategory(promptType: string): string {
  const normalized = (promptType || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-');

  // Cluster known promptType ids (and obvious re-wordings) onto a category by
  // matching distinctive tokens. Order matters: most-specific first.
  //
  // ED pilot categories come FIRST, deliberately. They are their own dedup
  // categories and must not collapse into the HF ones: `ed-red-flag` raised for
  // an infection would otherwise match the `infection|fever` rule below and
  // dedup against an HF infection escalation, and a comprehension gap is not a
  // physiologic concern at all. Keeping them distinct also means an ED red flag
  // and an ED follow-up gap can both page in the same 30-minute window.
  if (/^ed-red-flag/.test(normalized)) return 'ed-red-flag';
  if (/^ed-comprehension/.test(normalized)) return 'ed-comprehension-gap';
  if (/^ed-follow-?up/.test(normalized)) return 'ed-followup-gap';
  // Wound care ED lane: its own categories, before the HF `infection` and
  // `swelling` rules, so a wound infection page never dedups against an HF one.
  if (/^wound-red-flag/.test(normalized)) return 'wound-red-flag';
  if (/^wound-unresolved/.test(normalized)) return 'wound-unresolved';
  if (/^wound-follow-?up/.test(normalized)) return 'wound-followup-gap';

  if (/(^|-)weight/.test(normalized)) return 'weight';
  if (/(^|-)edema|swelling/.test(normalized)) return 'edema';
  if (/dyspnea|breath|short-of-breath/.test(normalized)) return 'dyspnea';
  if (/chest-pain|syncope|faint/.test(normalized)) return 'chest-pain';
  if (/hypotension|fall-risk|lighthead|dizz/.test(normalized)) return 'hypotension';
  if (/hypoperfusion/.test(normalized)) return 'hypoperfusion';
  if (/dosing-error|dosing|overdose|double-dose/.test(normalized)) return 'medication-dosing';
  if (/non-adherence|adherence|missed-dose|skipping/.test(normalized)) return 'medication-adherence';
  if (/rescue-inhaler|inhaler-overuse/.test(normalized)) return 'rescue-inhaler';
  if (/copd/.test(normalized)) return 'copd';
  if (/infection|fever/.test(normalized)) return 'infection';
  if (/fatigue/.test(normalized)) return 'fatigue';

  return normalized || 'unknown';
}

export function resolveCanonicalEscalationPromptType(
  promptType: string | null | undefined
): string | null {
  const normalized = (promptType || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-');

  if (!normalized) {
    return null;
  }

  const exactMatch = escalationPrompts.find((prompt) => {
    const normalizedPromptId = prompt.id
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, '-')
      .replace(/-+/g, '-');
    return normalizedPromptId === normalized;
  });
  if (exactMatch) {
    return exactMatch.id;
  }

  const category = normalizeEscalationCategory(normalized);
  return CANONICAL_PROMPT_BY_CATEGORY[category] ?? null;
}

/** Severity rank for level comparison (higher = more severe). */
const ESCALATION_LEVEL_RANK: Record<EscalationLevel, number> = {
  moderate: 1,
  urgent: 2,
  emergency: 3,
};

export function escalationLevelRank(level: EscalationLevel): number {
  return ESCALATION_LEVEL_RANK[level] ?? 0;
}

/**
 * Given the recent escalations for a patient (within the dedup window), decide
 * whether a NEW escalation is a duplicate that should be suppressed.
 *
 * Rules:
 *  - Match by broad clinical category, not the raw promptType string. This
 *    preserves the older dedup behavior where closely related prompt variants
 *    collapse onto the same patient-facing concern family.
 *  - Suppress only when an existing escalation for that category is at
 *    the SAME OR HIGHER level. A moderate→urgent (or →emergency) UPGRADE still
 *    fires so the care team re-pages on worsening.
 *
 * Returns the matching existing escalation to suppress against, or undefined to
 * proceed with creating the new escalation.
 */
export function findDuplicateEscalation<
  T extends { promptType: string; level: EscalationLevel },
>(params: {
  recent: T[];
  promptType: string;
  level: EscalationLevel;
}): T | undefined {
  const category = normalizeEscalationCategory(params.promptType);
  const newRank = escalationLevelRank(params.level);
  return params.recent.find(
    (e) =>
      normalizeEscalationCategory(e.promptType) === category &&
      escalationLevelRank(e.level) >= newRank
  );
}

/**
 * Phase-specific behavioral instructions
 */
export const phaseInstructions = {
  'post-acute-followup': `
=== DISEASE PHASE: POST-ACUTE FOLLOW-UP (Recovery Mode) ===
- VIGILANCE: HIGH. Patient was recently hospitalized. Be extremely sensitive to any symptom mention.
- TONE: Warm, calm, and reassuring. Be clinically attentive without sounding demanding.
- STYLE: Use short sentences. Ask permission when shifting into symptom questions. Invite sharing ("If you can…", "When you get a moment…").
- GOAL: Detect early signs of readmission risk while building trust and reducing anxiety.
`,
  'active-disease': `
=== DISEASE PHASE: ACTIVE DISEASE (Management Mode) ===
- VIGILANCE: MODERATE. Focus on symptom stability and medication adherence.
- TONE: Supportive, empathetic, partnership-oriented.
- STYLE: Conversational but focused on care plan.
- GOAL: Optimize quality of life and prevent worsening.
`,
  'preventive-wellness': `
=== DISEASE PHASE: PREVENTIVE WELLNESS (Maintenance Mode) ===
- VIGILANCE: LOW (but watchful).
- TONE: Encouraging, cheerful, celebrating success.
- STYLE: More casual conversation allowed. Reinforce good habits.
- GOAL: Maintain stability and reinforce positive behaviors.
`,
  unknown: `
=== DISEASE PHASE: GENERAL ASSESSMENT ===
- VIGILANCE: MODERATE.
- TONE: Warm, calm, patient, and supportive.
- GOAL: Establish baseline, answer questions, and assess current status.
`,
};

/**
 * Get escalation prompt by ID
 */
export function getEscalationPrompt(id: string): EscalationPrompt | undefined {
  return findEscalationPromptDefinition(id);
}

/**
 * Look a prompt type up by id in the global catalog, then in the lane-only
 * wound care types (FEATURE_WOUND_CARE_PROTOCOL). The wound ids never appear
 * outside a wound call, so every other lookup answers exactly as before.
 */
export function findEscalationPromptDefinition(id: string): EscalationPrompt | undefined {
  return (
    escalationPrompts.find((prompt) => prompt.id === id) ??
    WOUND_ESCALATION_PROMPTS.find((prompt) => prompt.id === id)
  );
}

const FOLLOW_UP_GUIDANCE_OVERRIDES: Record<
  string,
  Omit<EscalationFollowUpGuidance, 'continueNormalAgenda'>
> = {
  'weight-gain-rapid': {
    focus:
      'rapid weight change, baseline/usual weight, new swelling, breathing changes, and emergency cluster symptoms',
    suggestedQuestions: [
      'What was your weight today, and what is your usual weight?',
      'When did the weight start going up?',
      'Have you noticed new swelling in your legs, ankles, feet, or belly?',
      'How is your breathing compared with your usual?',
    ],
    factsToGather: [
      'current weight and usual or prior weight',
      'time course of the gain',
      'new or worsening swelling',
      'breathing change, chest discomfort, confusion, or severe weakness',
    ],
  },
  weight_gain_trend: {
    focus: 'weekly weight trend, swelling, breathing, salt intake, and diuretic adherence',
    suggestedQuestions: [
      'Have you noticed any swelling in your legs, ankles, feet, or belly?',
      'How is your breathing compared with last week?',
      'Have you been eating more salty foods lately?',
      'Are you taking your water pill every day?',
    ],
    factsToGather: [
      'weight trend timing',
      'swelling location and severity',
      'breathing compared with baseline',
      'salt intake and water pill adherence',
    ],
  },
  'dyspnea-worsening': {
    focus:
      'breathing severity, change from baseline, rest/activity pattern, lying-flat symptoms, and nighttime symptoms',
    suggestedQuestions: [
      'How is your breathing compared with your usual?',
      'Are you short of breath while resting, or mainly when you move around?',
      'Is it harder to breathe when you lie flat?',
      'Have you woken up at night gasping for air?',
    ],
    factsToGather: [
      'whether breathing is new or worse than baseline',
      'shortness of breath at rest versus activity',
      'orthopnea or needing more pillows',
      'nighttime gasping, swelling, rapid weight gain, chest symptoms, or confusion',
    ],
  },
  'edema-new-worsening': {
    focus: 'swelling location, new/worse baseline change, abdominal bloating, and breathing/weight changes',
    suggestedQuestions: [
      'Where are you noticing the swelling?',
      'Is this new, or has it gotten worse than usual?',
      'Is your belly feeling bloated or tight?',
      'Have your weight or breathing changed along with the swelling?',
    ],
    factsToGather: [
      'location of swelling',
      'new versus worsening pattern',
      'abdominal swelling or tightness',
      'paired weight gain or breathing change',
    ],
  },
  'medication-non-adherence': {
    focus: 'which medication was missed, last dose, duration, barrier, and refill/access needs',
    suggestedQuestions: [
      'Which medication did you miss?',
      'When was the last time you took it?',
      'What got in the way: did you run out, forget, have side effects, or choose to hold it?',
      'Do you need help getting your medications?',
    ],
    factsToGather: [
      'medication name if known',
      'last dose and number of missed doses',
      'barrier such as refill, cost, side effects, confusion, or routine',
      'symptoms after missed doses',
    ],
  },
  'severe-fatigue': {
    focus: 'severity of fatigue, functional decline, new/worse baseline change, dizziness, confusion, and breathing',
    suggestedQuestions: [
      'Is this tiredness new or much worse than usual?',
      'What activities are you unable to do today because of it?',
      'Are you also feeling dizzy, confused, or short of breath?',
    ],
    factsToGather: [
      'new or worsening fatigue compared with baseline',
      'impact on basic activities',
      'dizziness, confusion, breathing change, or reduced urination',
      'time course and severity',
    ],
  },
  'hypoperfusion-signs': {
    focus: 'immediate safety, consciousness, confusion, cold/clammy symptoms, very low blood pressure, and injury',
    suggestedQuestions: [
      'Are you safe right now, and is someone with you?',
      'Did you faint or lose consciousness?',
      'Are you feeling confused, very weak, cold, or clammy?',
      'If you fell, did you hit your head?',
    ],
    factsToGather: [
      'whether the patient is alone',
      'loss of consciousness or fall injury',
      'confusion, inability to stay awake, cold/clammy extremities, or very low blood pressure',
      'current chest pain or severe breathing trouble',
    ],
  },
  'chest-pain-syncope': {
    focus: 'immediate safety, current chest symptoms, fainting/loss of consciousness, palpitations, and injury',
    suggestedQuestions: [
      'Are you having chest pain, pressure, or trouble breathing right now?',
      'Did you faint or lose consciousness?',
      'Is your heart beating very fast or irregularly?',
      'If you fell, did you hit your head?',
    ],
    factsToGather: [
      'current chest pain/pressure or severe breathing symptoms',
      'fainting or loss of consciousness',
      'rapid or irregular heartbeat',
      'fall injury and whether someone is with the patient',
    ],
  },
  'hypotension-fall-risk': {
    focus: 'standing dizziness, falls or near-falls, blood pressure reading, medication timing, and safety at home',
    suggestedQuestions: [
      'Does the dizziness happen when you stand up?',
      'Have you had any falls or near-falls?',
      'What was your last blood pressure reading, if you know it?',
      'What time do you take your blood pressure or heart medicines?',
    ],
    factsToGather: [
      'standing trigger or positional pattern',
      'falls, near-falls, or injury',
      'blood pressure reading if volunteered',
      'medication timing, doubled doses, or taking many blood pressure medicines together',
    ],
  },
  'medication-dosing-error': {
    focus: 'exact medication schedule, doubled/combined doses, skipped doses, timing, and symptoms',
    suggestedQuestions: [
      'Walk me through exactly when you take each medication.',
      'Which doses were taken together or at the wrong time?',
      'Did you skip any later doses because of that?',
      'Have you felt dizzy, weak, faint, or different since taking them that way?',
    ],
    factsToGather: [
      'medication names and dosing schedule if known',
      'what was doubled, combined, skipped, or mistimed',
      'when the dosing error happened',
      'dizziness, weakness, fainting, palpitations, or other symptoms',
    ],
  },
  'infection-signs': {
    focus: 'fever/chills/cough symptoms, breathing change, confusion or sleepiness, and destabilizing symptoms',
    suggestedQuestions: [
      'Have you had a fever, and if so, how high?',
      'Are you having chills, cough, or flu-like symptoms?',
      'Has your breathing gotten worse since these symptoms started?',
      'Are you feeling confused, unusually sleepy, or too weak to stay up?',
    ],
    factsToGather: [
      'fever height if known',
      'chills, cough, mucus, or flu-like symptoms',
      'breathing change compared with baseline',
      'confusion, inability to stay awake, severe weakness, or low blood pressure if volunteered',
    ],
  },
  'copd-yellow-zone': {
    focus: 'breathing compared with usual, mucus changes, rescue inhaler use, sleep, appetite, and activity level',
    suggestedQuestions: [
      'How is your breathing compared with your usual?',
      'Have you noticed more mucus, thicker mucus, or a color change?',
      'How often are you using your rescue inhaler today?',
      'Are you able to do your normal daily activities?',
    ],
    factsToGather: [
      'breathing compared with baseline',
      'mucus amount, thickness, and color',
      'rescue inhaler frequency and whether it helps',
      'sleep disruption, appetite, swelling, or activity limitation',
    ],
  },
  'copd-exacerbation': {
    focus: 'COPD flare signs: breathing, sputum volume/color, cough, inhaler use, maintenance meds, and steroids',
    suggestedQuestions: [
      'What color is the mucus you are coughing up?',
      'How much mucus is there compared with your usual?',
      'How often are you using your rescue inhaler?',
      'Are you still taking your maintenance inhaler or any steroid course as directed?',
    ],
    factsToGather: [
      'breathing change compared with baseline',
      'sputum amount and color',
      'cough frequency',
      'rescue inhaler frequency/relief and maintenance inhaler or prednisone adherence',
    ],
  },
  'rescue-inhaler-overuse': {
    focus: 'rescue inhaler frequency, relief duration, persistent breathing symptoms, and side effects',
    suggestedQuestions: [
      'How many times today have you used your rescue inhaler?',
      'Does it help when you use it?',
      'How long does the relief last?',
      'Are you still short of breath after using it?',
    ],
    factsToGather: [
      'rescue inhaler frequency',
      'whether relief is partial, brief, or absent',
      'persistent shortness of breath or inability to speak full sentences',
      'shaking, palpitations, or other side effects',
    ],
  },
};

function uniqueNonEmpty(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const normalized = value.trim();
    if (!normalized || seen.has(normalized.toLowerCase())) continue;
    seen.add(normalized.toLowerCase());
    result.push(normalized);
  }
  return result;
}

export function getEscalationFollowUpGuidance(
  promptType: string,
  level?: Extract<EscalationLevel, 'urgent' | 'emergency'>
): EscalationFollowUpGuidance {
  const prompt = getEscalationPrompt(promptType);
  const override = FOLLOW_UP_GUIDANCE_OVERRIDES[promptType];
  const continueNormalAgenda = level !== 'emergency';

  if (override) {
    return {
      ...override,
      suggestedQuestions: uniqueNonEmpty([
        ...override.suggestedQuestions,
        ...(prompt?.followUpQuestions ?? []),
      ]).slice(0, 6),
      factsToGather: uniqueNonEmpty(override.factsToGather),
      continueNormalAgenda,
    };
  }

  return {
    focus: prompt
      ? `${prompt.name}: ${prompt.criteria}`
      : 'the reported concern and any change from the patient baseline',
    suggestedQuestions: uniqueNonEmpty(
      prompt?.followUpQuestions?.length
        ? prompt.followUpQuestions
        : [
            'When did this start?',
            'Is this new or worse than usual?',
            'How severe is it right now?',
          ]
    ),
    factsToGather: [
      'new or worsening compared with baseline',
      'time course and severity',
      'associated symptoms or safety concerns',
    ],
    continueNormalAgenda,
  };
}

/**
 * Chest pain on ED at-home calls that run the chest check (Oct 14, 2026, Royi's
 * decision; pending Brock and Nadine). The 9-1-1 lists above stay the floor;
 * the check decides everything else, including the one same-day outcome that
 * the JACC "pressure or tightness" line would otherwise send to 9-1-1
 * (Daniels' YELLOW: brief, with exertion, gone with rest, no danger signs).
 */
export const ED_CHEST_CHECK_NOTE = `=== CHEST CHECK (this call) ===
- A chest mention that already comes with a 9-1-1 sign (trouble breathing, sweating, fainting or feeling faint, spreading to the arm, shoulder, neck, jaw or back, crushing or tearing pain, a racing heart, nausea, or a feeling that something is very wrong) is an emergency: say 9-1-1 first, exactly as the lists above say.
- Any other chest pain, pressure or discomfort: do not say 9-1-1 yet, and do not say how serious it might be. Call assess_ed_symptom with their words, ask the one question it returns, and repeat until it gives a tier. Then act on that tier.
- The check can return YELLOW (a same-day alert, not 9-1-1) for chest discomfort that already went away, came on with activity, eased with rest within a few minutes, and had none of those signs, even if they call it pressure or tightness. Follow it.`;

/** The chest note's YELLOW parenthetical, and its WHERE TO GO form (the tool result names the place). */
const ED_CHEST_CHECK_YELLOW_PARENTHETICAL = 'The check can return YELLOW (a same-day alert, not 9-1-1)';
const ED_CHEST_CHECK_YELLOW_PARENTHETICAL_WHERE_TO_GO =
  'The check can return YELLOW (an urgent alert; the result says where to go, from WHERE TO GO)';

/**
 * Build enhanced system prompt with escalation scenario triggers.
 *
 * NOTE: This function no longer prepends phase instructions as HFPromptBuilder
 * already handles disease phase via getPhaseInstructions(). This avoids duplication.
 *
 * What this adds:
 * - High-level patient-facing escalation coordination rules
 * - Post-escalation conversation flow guidance
 */
export function buildSystemPromptWithEscalations(
  basePrompt: string,
  _diseasePhase?: string, // Kept for API compatibility but no longer used here
  options?: {
    mode?: 'assistant_tools' | 'listener_agent' | 'triage_tool';
    /**
     * Which protocol's escalation illustrations to use. Defaults to 'hf', so
     * every existing caller is byte-for-byte unchanged. 'ed_discharge' swaps the
     * HF zone examples (weight gain, missed HF meds) and the HF post-escalation
     * coaching example ("weigh yourself again tomorrow") for ED-appropriate
     * ones. The RED/YELLOW safety spine and the chest-pain 9-1-1 reference are
     * identical in both.
     */
    protocol?: 'hf' | 'ed_discharge' | 'wound_care';
    /**
     * 'in_ed' = the Day-0 in-ED session (ED only): the patient has not left the
     * emergency department, so RED/YELLOW actions become "tell your nurse or
     * doctor now" and the examples and after-hours note follow. Omitted (and
     * on any non-ED protocol) = today's text, byte for byte.
     */
    setting?: 'in_ed';
    /**
     * ED at-home calls whose assess_ed_symptom runs the chest check (Oct 15,
     * 2026): one note reconciles the 9-1-1 lists below with the check.
     * Omitted = today's text, byte for byte.
     */
    edChestCheck?: boolean;
    /**
     * ED_WHERE_TO_GO (WS-B): the prompt carries this patient's WHERE TO GO block
     * (the caller checked the switch and rendered it). ED only, never wound
     * care: the zone actions, the examples, step 6 and the chest-check note say
     * where to go from it instead of "re-checked the same day" / "the follow-up
     * office this morning" / "their doctor's office". Levels, criteria and the
     * 9-1-1 rules are unchanged. Omitted = today's text, byte for byte.
     */
    whereToGo?: boolean;
    /**
     * ED_WHERE_TO_GO fix round (P1-8): this patient's WHERE TO GO action is call
     * 911 (the chest-pain rows), so the example and step 6 say call 911, do not
     * drive. Read only with `whereToGo`. Omitted = the emergency department form.
     */
    whereToGoCall911?: boolean;
    /**
     * ED pilot program (WS-F, behind ED_SAFETY_OPS): the ED text prompt passes
     * 'sms' so the post-escalation steps take their text forms (no quiz by
     * text, R3 P2-16; no agenda by text, P1-15). Ignored otherwise.
     */
    channel?: 'voice' | 'sms';
  }
): string {
  const mode = options?.mode || 'assistant_tools';
  // 'wound_care' (FEATURE_WOUND_CARE_PROTOCOL) is 'ed_discharge' with three
  // wound strings; 'hf' and 'ed_discharge' are byte-identical.
  const isWound = options?.protocol === 'wound_care';
  const isEd = options?.protocol === 'ed_discharge' || isWound;
  const inEd = options?.setting === 'in_ed' && options?.protocol === 'ed_discharge';
  // Every ED lane, wound care included (Oct 15, 2026): Heather relays
  // nothing and promises no callback; the patient contacts their own doctor.
  // HF keeps its wording byte for byte.
  const ownDoctor = isEd;
  const whereToGo = Boolean(options?.whereToGo) && options?.protocol === 'ed_discharge';
  const whereToGo911 = whereToGo && Boolean(options?.whereToGoCall911);
  // ED pilot program (WS-F, R3 P1-14, behind ED_SAFETY_OPS): on the at-home ED
  // lane (not wound care, not HF) nothing claims an alert or a page: who is
  // paged depends on the hours and the ED roster.
  const edSafetyOps = options?.protocol === 'ed_discharge' && isEdSafetyOpsEnabled();
  const edSmsChannel = edSafetyOps && options?.channel === 'sms';
  const baseZoneReference = whereToGo
    ? edEscalationZoneReference({ inEd, whereToGo: true })
    : inEd
      ? ED_IN_ED_ESCALATION_ZONE_REFERENCE
      : isEd
        ? ED_ESCALATION_ZONE_REFERENCE
        : ESCALATION_ZONE_REFERENCE;
  const zoneReference = edSafetyOps && !inEd ? edZoneReferenceWithoutAlertingClaim(baseZoneReference) : baseZoneReference;
  const baselineGuidance = inEd
    ? ED_IN_ED_NEW_OR_WORSENING_GUIDANCE
    : isEd
      ? ED_NEW_OR_WORSENING_GUIDANCE
      : NEW_OR_WORSENING_BASELINE_GUIDANCE;
  // Full dyspnea triage workflow (STEPS 1–3 + Key Principles) — dark behind
  // SOB_PROBING_V2. Flag off → empty string, so every mode's prompt is
  // byte-for-byte unchanged from today. Appended right after the baseline
  // guidance in all three modes below.
  const dyspneaWorkflow = isSobProbingV2Enabled()
    ? `\n\n${DYSPNEA_TRIAGE_WORKFLOW_REFERENCE}`
    : '';
  // ED at-home calls that run the chest check: rides right after the baseline
  // guidance in every mode, like the dyspnea workflow.
  const chestCheckNote =
    options?.edChestCheck && options?.protocol === 'ed_discharge' && !inEd
      ? `\n\n${whereToGo ? ED_CHEST_CHECK_NOTE.replace(ED_CHEST_CHECK_YELLOW_PARENTHETICAL, ED_CHEST_CHECK_YELLOW_PARENTHETICAL_WHERE_TO_GO) : ED_CHEST_CHECK_NOTE}`
      : '';

  // Pilot P0-8: sessions running outside clinical coverage hours must set
  // next-business-day expectations for YELLOW findings (RED guidance unchanged).
  const afterHoursSuffix = isWithinCoverageHours()
    ? ''
    : `\n\n${
        inEd
          ? edSafetyOps
            ? ED_AFTER_HOURS_NOTE_IN_ED_SAFETY_OPS
            : whereToGo
              ? // R3 final F-02 (WS-F's F-11 note wins when ED_SAFETY_OPS is on): a sign happening now in the ED is for their nurse or doctor now.
                AFTER_HOURS_PROMPT_NOTE_IN_ED.replace(
                  'tell them to tell their nurse or doctor before they leave.',
                  'tell them to tell their nurse or doctor now.'
                )
              : AFTER_HOURS_PROMPT_NOTE_IN_ED
          : ownDoctor
            ? edSafetyOps
              ? edAfterHoursNoteWithoutPagingClaim(afterHoursPromptNoteEd({ whereToGo }))
              : afterHoursPromptNoteEd({ whereToGo })
            : AFTER_HOURS_PROMPT_NOTE
      }`;

  if (mode === 'listener_agent') {
    const escalationCoordinationPolicy = `
=== ESCALATION COORDINATION ===
- A dedicated escalation listener is monitoring the live transcript in parallel and decides whether the care team should be alerted.
- Do not call create_escalation or make escalation decisions yourself.
- Do not say you alerted, notified, or contacted the care team unless the session context explicitly says ACTIVE ESCALATION.
- If ACTIVE ESCALATION appears in the session context, follow that handoff exactly: for the first acknowledgement, tell the patient the issue is concerning and that you are alerting the care team now; for later mentions, you may say the care team has already been alerted. Keep the patient calm and ask at most one brief follow-up question.`;

    return `${basePrompt}

${zoneReference}

${baselineGuidance}${chestCheckNote}${dyspneaWorkflow}

${escalationCoordinationPolicy}${afterHoursSuffix}`;
  }

  if (mode === 'triage_tool') {
    const triageToolPolicy = `
=== ESCALATION TRIAGE TOOL POLICY ===
- Heather has a triage_escalation tool for possible RED/YELLOW concerns.
- Treat the Daniels escalation zones as clinical signs and follow-up source material, not a checklist to read or complete.
- RED maps to emergency. YELLOW maps to urgent. Anything below YELLOW is not an escalation.
- Call triage_escalation when the patient reports a possible RED/YELLOW sign; include the patient statement, evidence, red flags, associated symptoms, and only volunteered/context-backed vitals or device data.
- Do not call create_escalation directly in this mode.
- Do not say the care team has been alerted until triage_escalation confirms created, duplicate_existing, or emergency_guidance_required.
- If triage_escalation returns needs_clarification, ask exactly one focused question from nextQuestion.
- If triage_escalation returns needs_live_evidence, no alert was created: nothing the patient said on THIS call supports an emergency. Ask exactly nextQuestion, and never tell the patient they reported a symptom today that they did not say on this call.
- If triage_escalation returns not_escalation or cancelled, briefly acknowledge and continue the normal call.
- Do not disclose internal thresholds, criteria, or the exact alert rules.`;

    return `${basePrompt}

${zoneReference}

${baselineGuidance}${chestCheckNote}${dyspneaWorkflow}

${triageToolPolicy}${afterHoursSuffix}`;
  }

  const escalationToolPolicyText = `
=== ESCALATION TOOL POLICY ===
- Before calling create_escalation, consider all findings in the patient's current statement and use the single highest applicable severity for the clinical episode.
- If an emergency finding and an urgent finding occur together, create one emergency escalation and include the urgent finding as associated evidence. Do not create or repeat a separate lower-severity escalation after the emergency call succeeds.
- If that same statement contains a complete weight measurement, still call log_daily_weight silently, preferably alongside the emergency escalation. Logging the measurement must not delay emergency action and its urgent weight result must not create or speak a second, lower-severity escalation.
- If symptoms require escalation, call create_escalation without first claiming or promising that an alert is being sent. A brief neutral preamble such as "Let me take care of that" is okay.
- Read the tool result before describing the external action. Only a successful created or duplicate_existing result confirms that the concern is recorded for care-team review.
- An emergency escalation must rest on something the patient said on THIS call. Never fill patientMessage from a memory or concern note — it must be words the patient actually spoke today. If the tool returns needs_live_evidence, no alert was created: ask the returned speakToPatient question, and never tell the patient they reported a symptom today that they did not say on this call.
- If tool calling is unavailable, fails, or returns an error, be honest: explain that the concern needs follow-up and give the appropriate safety guidance, but do not claim anyone was alerted or contacted.
- Acknowledge a successful alert once. On later turns, do not keep repeating that the team was alerted unless the patient asks or the alert status materially changes.
- Never imply that an escalation was completed when it was not.

=== ESCALATION PRIVACY ===
- Do not disclose specific escalation thresholds, criteria, or numeric triggers (e.g., exact weight gain amounts, inhaler frequency counts) to the patient.
- If a patient asks what will trigger an alert, respond with something like: "I look for patterns that may indicate it's important to alert your care team—things like changes in your symptoms or how you're feeling day to day."
- If the patient continues to push for specifics, say: ${
    ownDoctor && whereToGo
      ? // P2-8: with WHERE TO GO the papers, not the doctor, say what to watch for.
        `"The specific thresholds are part of your care plan. Your discharge papers list what to watch for."`
      : ownDoctor
      ? `"The specific thresholds are part of your care plan. If you have questions about what to watch for, your doctor is the best person to ask."`
      : `"The specific thresholds are part of your care plan set by your care team. If you have questions about what to watch for, they're the best people to ask—I can let them know you'd like to talk about that."`
  }
- Never enumerate or recite the criteria list, even partially.`;
  // ED pilot program (WS-F, R3 P2-9, behind ED_SAFETY_OPS): no HF weight line
  // or HF threshold examples on the ED lane (wound care and HF unchanged).
  const escalationToolPolicy = edSafetyOps ? edToolPolicyWithoutHfLines(escalationToolPolicyText) : escalationToolPolicyText;

  // ESCALATE + EDUCATE (MED-13 / Dr. Jawad, Aug 7). On the re-test Heather
  // flagged concerns to the care team without ever telling the patient WHY it
  // mattered or what to do next, so a correct escalation still left them
  // confused and slightly alarmed. Every non-emergency escalation now owes the
  // patient one lay "why" and exactly one next step.
  // The two illustrative examples are protocol-specific: the HF pair teaches
  // fluid/weight coaching, which on an ED call would have Heather telling a
  // chest-pain or infection patient to weigh themselves daily — advice from a
  // care plan they do not have.
  const whyExample = isWound
    ? '"New redness around the wound is something your wound doctor wants to see in the next 2 to 3 days."'
    : inEd
      ? '"Pain that has moved to one spot is something the team should look at again before you go home."'
      : whereToGo911
      ? '"Chest pain that comes back is one of the warning signs on your list, because it needs to be checked right away."'
      : whereToGo
      ? '"Pain that moves to one spot is one of the warning signs on your list, because it can mean something that needs to be checked right away."'
      : isEd
      ? '"Pain that starts moving to a different part of your belly is worth having someone look at again today."'
      : '"Gaining weight quickly usually means fluid is building up, and that makes your heart work harder."';
  const nextStepExample = isWound
    ? '"Keep your Tuesday visit with Dr. Raman and tell them the redness spread" is a next step'
    : inEd
      ? '"Tell your nurse right now that the pain has moved to one spot" is a next step'
      : whereToGo911
      ? '"Please call nine-one-one now, and do not drive yourself" is a next step'
      : whereToGo
      ? '"Please go back to the emergency department now and tell them the pain has moved" is a next step'
      : isEd
      ? '"Call the follow-up office this morning and tell them the pain has moved" is a next step'
      : '"Weigh yourself again tomorrow morning and write it down" is a next step';
  // ED at-home calls run symptoms, then medicines, then follow-up (Sept 28,
  // 2026); "today's weight" is HF content (Oct 15, 2026).
  const nextTopicParenthetical = isWound
    ? '(usually the rest of the wound check, then care at home, then the wound doctor visit)'
    : inEd
      ? '(the next unfinished part of this session)'
      : isEd
        ? '(usually the rest of the symptom check, then medicines, then the follow-up plan)'
        : "(usually today's weight, then medications)";

  const HOME_STEP_4_TEACH_BACK =
    '4. TEACH-BACK: after the why and the next step, ask the patient to say back, in their own words, what this means and what they will do \u2014 for example "just so I know it came across clearly, what will you watch for, and what will you do if it happens again?" Confirm what they got right and gently fill any gap. Keep it warm and brief \u2014 this is checking understanding, never a quiz or a test.';
  const postEscalationGuidance = `
After create_escalation confirms created or duplicate_existing:
${
    edSmsChannel
      ? // Polish round 5 N-06: by text, nothing after a fixed safety line.
        ED_SMS_STEP_1
      : '1. Briefly tell the patient the concern is recorded for care-team review. Say this once, not after every follow-up.'
  }
2. Say plainly HOW SERIOUS this is and why it matters — one or two sentences, no jargon, no statistics, no diagnosis — so the patient is never left guessing whether this is minor or important. ${whyExample}
3. Give EXACTLY ONE next step, and make it concrete and doable today. Not a list. ${nextStepExample}; "monitor your symptoms and follow your care plan" is not.
${
    edSmsChannel
      ? ED_SMS_STEP_4
      : edSafetyOps && !inEd
        ? // R3 final F-20: the at-home say-back defers to step 8 when step 8 applies.
          `${HOME_STEP_4_TEACH_BACK} ${ED_HOME_STEP_4_SKIP_WHEN_STEP_8}`
        : HOME_STEP_4_TEACH_BACK
  }
${
    edSmsChannel
      ? // R3 final F-18: by text, step 5 agrees with step 8.
        ED_SMS_STEP_5
      : '5. Ask at most one short follow-up that would help the care team understand what changed.'
  }
${
    !ownDoctor
      ? '6. Confirm whether there is anything important the patient wants passed along.'
      : inEd
        ? whereToGo
          ? // R3 final F-02: happening now in the ED means their nurse or doctor now.
            '6. Make sure they tell their nurse or doctor about it now (it should be looked at before they go). Never say anyone will call or reach out to them.'
          : '6. Make sure they will tell their nurse or doctor about it before they leave. Never say anyone will call or reach out to them.'
        : whereToGo911
          ? '6. Make sure they know where to go for it: the place the tool result and WHERE TO GO name (for a sign on their warning list, call nine-one-one now, and do not drive). Never say anyone will call or reach out to them.'
          : whereToGo
          ? // Polish round 5 (N-01): WHERE TO GO's place for that sign, never a fixed emergency department.
            '6. Make sure they know where to go for it: the place the tool result and WHERE TO GO give for that sign (call nine-one-one now, and do not drive, for a sign WHERE TO GO marks or lists for nine-one-one; otherwise its one action). Never say anyone will call or reach out to them.'
          : "6. Make sure they know who to call about it: their doctor's office (help them find the number if they need it). Never say anyone will call or reach out to them."
  }
7. Stay warm and calm — this is reassurance, not an alarm. Never imply the patient did something wrong, and do not stack warnings. Do not switch into a robotic checklist.
${
    edSmsChannel
      ? ED_SMS_STEP_8
      : edSafetyOps && !inEd
        ? edHomeStep8(nextTopicParenthetical)
        : `8. A yellow/urgent concern does NOT end the check-in. The moment you have recorded it, go straight back to the NEXT unfinished required topic ${nextTopicParenthetical} and ask it as your very next question \u2014 do not wait for the patient to remind you, and do not drift to the summary or "any other questions." A recorded urgent finding means there is MORE of the check-in still to do, not less. Only a true 9-1-1 emergency ends the call early.`
  }`;

  const patientFacingEscalationGuidance = `
=== PATIENT-FACING ESCALATION GUIDANCE ===
- Use create_escalation for concerning, worsening, severe, or uncertain symptoms that should be reviewed by the care team.
${
    inEd
      ? '- Emergency symptoms happening right now still require guidance first: tell them to tell their nurse or doctor right now (they are in the emergency department). When teaching what to do once home, say the digits individually as "nine-one-one".'
      : whereToGo
        ? // Polish round (R1 final misc, ED_WHERE_TO_GO): a RED names one place, 911.
          '- Emergency symptoms still require 9-1-1 guidance first: tell them to call 9-1-1 now, and not to drive (always say the digits individually as "nine-one-one").'
        : '- Emergency symptoms still require 9-1-1 / ER guidance first (always say the digits individually as "nine-one-one").'
  }
- Do not disclose the internal mechanics of escalation.
- Do not ask the patient what words they used, or coach them on how to trigger an alert.`;

  return `${basePrompt}

${zoneReference}

${baselineGuidance}${chestCheckNote}${dyspneaWorkflow}

${escalationToolPolicy}

${patientFacingEscalationGuidance}

${postEscalationGuidance}${afterHoursSuffix}`;
}
