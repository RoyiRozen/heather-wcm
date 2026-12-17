/**
 * Escalation types for the ED wound care lane (FEATURE_WOUND_CARE_PROTOCOL).
 *
 * LANE-ONLY on purpose. They are NOT in `escalationPrompts`: adding them there
 * would change the `create_escalation` enum, the escalation listener's catalog
 * and the second reader's catalog for every patient. Instead:
 *   - the create_escalation enum gains these three ids only on a wound call
 *     (voice-phase-config, `woundCare` option);
 *   - positive wound checks are paged by the record_wound_check runner through
 *     processEscalationToolCall (which does not validate against the enum);
 *   - staff-facing lookups by id fall back here through
 *     `findEscalationPromptDefinition` (escalation-prompts.ts);
 *   - their dedup categories come before the HF `infection` rule in
 *     normalizeEscalationCategory, so a wound infection page never collapses
 *     into an HF infection page.
 */
import type { EscalationPrompt } from './escalation-prompts';

export const WOUND_ESCALATION_PROMPT_IDS = ['wound-red-flag', 'wound-unresolved', 'wound-followup-gap'] as const;
export type WoundEscalationPromptId = (typeof WOUND_ESCALATION_PROMPT_IDS)[number];

export const WOUND_ESCALATION_PROMPTS: EscalationPrompt[] = [
  {
    id: 'wound-red-flag',
    name: 'Wound Warning Sign',
    level: 'urgent',
    zone: 'yellow',
    keywords: [],
    criteria:
      "A CALL 911 sign from the wound care plan (emergency), or a positive wound check: new or worse redness, swelling or pain, or fever (urgent: be seen by the named wound doctor within 48 to 72 hours).",
    followUpQuestions: [],
    clinicalAction:
      'Emergency: the patient was told to call 911 and the on-call clinician is paged. Urgent: make sure the patient is seen by the named wound doctor within 48 to 72 hours; if pus was reported, a swab or culture is likely.',
    systemInstruction:
      'For a CALL 911 sign from the WOUND CARE PLAN: after telling them to call 911, create an escalation with promptType="wound-red-flag", level="emergency", a reason that starts with the row key, and patientMessage="[Patient\'s statement]". Positive wound checks are paged by record_wound_check; do not page them yourself.',
  },
  {
    id: 'wound-unresolved',
    name: 'Wound Not Improving',
    level: 'urgent',
    zone: 'yellow',
    keywords: [],
    criteria: 'Still positive on a re-check call 48 hours or more after the first positive wound check.',
    followUpQuestions: [],
    clinicalAction:
      'Wound team decides the next step (the design call named debridement), then monitoring over 2 to 7 days.',
    systemInstruction: 'Raised by record_wound_check only. Never create it yourself.',
  },
  {
    id: 'wound-followup-gap',
    name: 'Wound Visit or Ride Missing',
    level: 'urgent',
    zone: 'yellow',
    keywords: [],
    criteria: "No wound doctor visit booked inside the care plan's first-visit window, or no way to get to it.",
    followUpQuestions: [],
    clinicalAction: 'Care team books or expedites the wound visit and arranges the ride.',
    systemInstruction:
      'If no wound doctor visit is booked within the care plan window, or the patient has no way to get there, create an escalation with promptType="wound-followup-gap", level="urgent", reason naming what is missing (visit, ride, or both) and the barrier, and patientMessage="[Patient\'s statement]". Tell them the care team will help set it up.',
  },
];

export function isWoundEscalationPromptId(id: string | null | undefined): id is WoundEscalationPromptId {
  return typeof id === 'string' && (WOUND_ESCALATION_PROMPT_IDS as readonly string[]).includes(id);
}
