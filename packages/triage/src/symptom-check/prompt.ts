/**
 * The symptom check's prompt text (sibling 5.6, Wave 5.1). Pure.
 *
 *   - SYMPTOM_CHECK_POLICY (symptomCheckPolicyBlock): one shared block, in
 *     at-home, in-ED and by-text variants. It keeps the IMMEDIATE 9-1-1
 *     CRITERIA as the floor (including what Heather can hear on a call), sends
 *     every other mention of a checked family to the check tool, and ends with
 *     the reconciliation line: the check supersedes any line above that sends
 *     a bare mention of a checked symptom to 9-1-1.
 *   - SYMPTOM_CHECK_PROMPT_FIXES: the composed prompts' lines that send a bare
 *     chest pain to 9-1-1, each with its check-aware wording, applied to the
 *     composed prompt of a conversation the check is active on (so the final
 *     prompt never contradicts itself). Applied, never written at the source
 *     file, so every prompt of an inactive conversation is byte-identical; a
 *     test pins every `from` line to today's composed prompts, so a source
 *     edit that moves one fails loudly.
 * English only: v1 approves en only (clinical/symptom_checks.v1.json
 * `languages`), so a Spanish conversation is inactive and keeps today's text.
 * New clinical wording, pending Brock and Nadine (docs/symptom-check/
 * DRAFT_CLINICAL_DECISION.md).
 */
import type { SymptomChannel, SymptomFamily, SymptomLane, SymptomSetting } from './types';

export const SYMPTOM_CHECK_POLICY_HEADER = '=== SYMPTOM CHECK (asks before any alert) ===';

const FAMILY_PHRASE: Record<SymptomFamily, string> = {
  chest: 'chest pain, pressure, tightness or discomfort',
  breathing: 'shortness of breath or trouble breathing',
  heart_rhythm: 'a racing, pounding, skipping or fluttering heartbeat',
};

const BARE: Record<SymptomFamily, string> = {
  chest: 'chest pain',
  breathing: 'breathing',
  heart_rhythm: 'heartbeat',
};

export interface PolicyOptions {
  lane: SymptomLane;
  setting: SymptomSetting;
  channel: SymptomChannel;
  /** The families the check runs on this conversation. */
  families: readonly SymptomFamily[];
  /** The check tool registered on this conversation (check_symptom, or assess_ed_symptom on ED lanes). */
  tool: string | null;
}

function list(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join('; ')}; or ${items[items.length - 1]}`;
}

function bareList(families: readonly SymptomFamily[]): string {
  const words = families.map((f) => BARE[f]);
  if (words.length === 1) return `bare ${words[0]}`;
  return `bare ${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;
}

/** The shared policy block for this conversation. */
export function symptomCheckPolicyBlock(o: PolicyOptions): string {
  const text = o.channel === 'sms';
  const nine = text ? '911' : '9-1-1';
  const inEd = o.setting === 'in_ed';
  const call = o.tool ? `Call ${o.tool} with their own words` : 'Note their own words';
  const lines = [
    SYMPTOM_CHECK_POLICY_HEADER,
    `These symptoms are checked before any alert: ${list(o.families.map((f) => FAMILY_PHRASE[f]))}.`,
    inEd
      ? `- An immediate danger sign is never checked: the IMMEDIATE ${nine} CRITERIA in your instructions, what you can hear (gasping, not able to finish a short sentence), and chest pain with trouble breathing, sweating, nausea, feeling faint, or pain spreading to the arm, jaw, neck or back. Tell them to tell their nurse or doctor right now, and call create_escalation at level emergency with floorSign naming the sign.`
      : text
        ? `- An immediate ${nine} sign is never checked: the emergency signs in your instructions, and chest pain with trouble breathing, sweating, nausea, feeling faint, or pain spreading to the arm, jaw, neck or back. Tell them to call ${nine} now, and call create_escalation at level emergency with floorSign naming the sign.`
        : `- An immediate ${nine} sign is never checked: the IMMEDIATE ${nine} CRITERIA in your instructions, including what you can hear on the call (gasping, not able to finish a short sentence), and chest pain with trouble breathing, sweating, nausea, feeling faint, or pain spreading to the arm, jaw, neck or back. Act on it now and call create_escalation at level emergency with floorSign naming the sign.`,
    `- Any other mention of these symptoms: do not say ${nine}, the emergency room, or how serious it might be. ${call}, ask the one question it returns${text ? '' : ' in your own warm words'}, and call it again with their answer. Repeat until it decides.`,
    text
      ? '- While a check is open, the reply to each text is set for you (the check\'s question or decision): write at most one short, warm sentence and ask nothing else.'
      : '- Then do exactly what the decision says, in its words. Never reassure them from their normal tests.',
    `- The symptom check supersedes any line above that sends a ${bareList(o.families)} mention to ${nine}: follow the check.`,
  ];
  return lines.join('\n');
}

export interface PromptFix {
  id: string;
  /** The line as today's composed prompt has it. */
  from: string;
  /** The check-aware line. */
  to: string;
  lanes: readonly SymptomLane[];
}

const DANGER = 'trouble breathing, sweating, or feeling faint';

export const SYMPTOM_CHECK_PROMPT_FIXES: readonly PromptFix[] = [
  {
    id: 'zone_red_example',
    from: '- RED (emergency): cannot safely stay home (e.g. chest pain, fainting, severe breathing trouble at rest, stroke-like signs).',
    to: '- RED (emergency): cannot safely stay home (e.g. chest pain with a danger sign, fainting, severe breathing trouble at rest, stroke-like signs).',
    lanes: ['non_ed', 'ed'],
  },
  {
    id: 'hf_scope_emergency_list',
    from: '- Chest pain or pressure\n- Fainting now',
    to: '- Chest pain or pressure with trouble breathing, sweating, feeling faint, or pain that spreads (any other chest pain: the symptom check asks first)\n- Fainting now',
    lanes: ['non_ed'],
  },
  {
    id: 'hf_assessment_red_flags',
    from: 'Emergency red flags (severe breathing at rest, chest pain, fainting, confusion) → nine-one-one / ER first and create_escalation when appropriate.',
    to: 'Emergency red flags (severe breathing at rest, chest pain with a danger sign, fainting, confusion) → nine-one-one / ER first and create_escalation when appropriate. Any other chest, breathing or heartbeat symptom → the symptom check first.',
    lanes: ['non_ed'],
  },
  {
    id: 'hf_escalation_protocol',
    from: '- Emergency symptoms (chest pain, syncope, severe breathing trouble): advise 9-1-1 / ER FIRST (say it as "nine-one-one"), then escalate if appropriate.',
    to: '- Emergency symptoms (chest pain with a danger sign, syncope, severe breathing trouble): advise 9-1-1 / ER FIRST (say it as "nine-one-one"), then escalate if appropriate. Any other chest, breathing or heartbeat symptom goes to the symptom check first.',
    lanes: ['non_ed'],
  },
  {
    id: 'hf_staged_agenda_red_flags',
    from: 'Nine-one-one / ER first for severe breathing at rest, chest pain, fainting, or confusion.',
    to: 'Nine-one-one / ER first for severe breathing at rest, chest pain with a danger sign, fainting, or confusion; any other chest, breathing or heartbeat symptom goes to the symptom check first.',
    lanes: ['non_ed'],
  },
  {
    id: 'ed_gate_and_bootstrap',
    from: 'If they describe an emergency (chest pain, trouble breathing, fainting, confusion), tell them to hang up and call nine-one-one now.',
    to: `If they describe an emergency (trouble breathing, fainting, confusion, or chest pain with ${DANGER}), tell them to hang up and call nine-one-one now. Any other chest pain: ask only whether they also have trouble breathing, sweating, nausea, feel faint, or pain spreading to the arm, jaw, or back (say nothing about a visit or a diagnosis), then finish confirming who you are speaking with.`,
    lanes: ['ed'],
  },
  {
    id: 'ed_emergency_by_text',
    from: 'severe bleeding, trouble breathing, chest pain, fainting, new confusion',
    to: 'severe bleeding, trouble breathing, chest pain with trouble breathing or sweating, fainting, new confusion',
    lanes: ['ed'],
  },
  {
    id: 'ed_chest_fields',
    from: 'then call it again with their answer in the chest fields.',
    to: 'then call it again with their words and the answer in the answers fields.',
    lanes: ['ed'],
  },
  {
    id: 'ed_bank_red_recurrent_chest',
    from: 'RED: Recurrent or worsening chest discomfort; ',
    to: 'RED (chest discomfort itself goes to the symptom check first): ',
    lanes: ['ed'],
  },
  {
    // WS-B (P1-8, the ED text prompt with WHERE TO GO): the example for a warning sign on their list.
    id: 'ed_text_wtg_other_sign_chest',
    from: '(for chest pain: "Please call 911 now."), and call create_escalation.',
    to: '(for chest pain with trouble breathing, sweating, or feeling faint: "Please call 911 now."; any other chest pain goes to the symptom check first), and call create_escalation.',
    lanes: ['ed'],
  },
  {
    // WS-B (P1-8): the WHERE TO GO block's own text example.
    id: 'ed_text_wtg_block_chest',
    from: 'For chest pain: "Please call 911 now."',
    to: 'For chest pain with trouble breathing, sweating, or feeling faint: "Please call 911 now." Any other chest pain goes to the symptom check first.',
    lanes: ['ed'],
  },
  {
    id: 'listener_red_line',
    from: '- Emergency (RED) symptoms such as chest pain, syncope, collapse, or clearly dangerous breathing symptoms should escalate immediately at level="emergency".',
    to: '- Emergency (RED) symptoms such as syncope, collapse, clearly dangerous breathing symptoms, or chest pain with trouble breathing, sweating, feeling faint, or pain that spreads, should escalate immediately at level="emergency". A bare chest pain, breathing or heartbeat mention without one of those is checked first by the symptom check: return shouldEscalate=false for it.',
    lanes: ['non_ed', 'ed'],
  },
];

/**
 * The composed prompt for a conversation the check is active on: every fix
 * whose line is present, then the policy block at the end (once).
 */
export function applySymptomCheckPrompt(prompt: string, o: PolicyOptions): string {
  let out = prompt;
  for (const fix of SYMPTOM_CHECK_PROMPT_FIXES) {
    if (!fix.lanes.includes(o.lane)) continue;
    if (out.includes(fix.from)) out = out.split(fix.from).join(fix.to);
  }
  if (out.includes(SYMPTOM_CHECK_POLICY_HEADER)) return out;
  return `${out}\n\n${symptomCheckPolicyBlock(o)}`;
}

/** The fixes only, no policy block (the listener's own prompt; a text prompt whose policy rides smsSystemExtra). */
export function applySymptomCheckFixes(prompt: string, lane: SymptomLane): string {
  let out = prompt;
  for (const fix of SYMPTOM_CHECK_PROMPT_FIXES) {
    if (fix.lanes.includes(lane) && out.includes(fix.from)) out = out.split(fix.from).join(fix.to);
  }
  return out;
}

/** The escalation listener's prompt for an active conversation. */
export const applySymptomCheckListenerPrompt = applySymptomCheckFixes;
