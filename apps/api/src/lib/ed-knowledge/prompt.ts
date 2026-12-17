/**
 * The ED knowledge-bank prompt block and the assess_ed_symptom tool schema
 * (FEATURE_ED_KNOWLEDGE_BANK). Kept compact on purpose (first-response latency
 * goal): the block names the policy and the condition's RED/YELLOW concepts;
 * the phrases, questions and answers come back through the tools on demand.
 *
 * A tool schema is part of the prompt, so both are added only for an ED
 * patient with the flag on and a resolved knowledge context — every other
 * prompt stays byte-identical.
 */
import { getKbConditions, loadEdKnowledgeBank, virtualUrgentCareForOrg, type VirtualUrgentCareLink } from './index';
import type { EdKnowledgePatientContext } from './patient-context';
import type { KbCondition } from './types';
import { isEdSafetyOpsEnabled, isEdWhereToGoEnabled } from '../../../../../packages/triage/src/ed-pilot/settings';
import { kbQuestionText } from './tier-classifier';

export const ASSESS_ED_SYMPTOM_TOOL_NAME = 'assess_ed_symptom';

/** Realtime (voice) tool shape. */
export const ASSESS_ED_SYMPTOM_TOOL = {
  type: 'function' as const,
  name: ASSESS_ED_SYMPTOM_TOOL_NAME,
  description:
    "Check a symptom the patient describes against their ED condition's red flags (RED = call 9-1-1 now, YELLOW = same-day care-team page, GREEN = expected). Call it whenever they report a new, different or worsening symptom, BEFORE reassuring. Pass their own words. If it returns assessment questions, ask them one at a time, then call again with assessmentAnswers. It does not page anyone — you still call create_escalation for RED or YELLOW.",
  parameters: {
    type: 'object',
    properties: {
      patientWords: { type: 'string', description: "The patient's own description of the symptom, as close to verbatim as possible." },
      trend: {
        type: 'string',
        enum: ['WORSE', 'SAME', 'BETTER', 'RESOLVED'],
        description: "Overall, compared with the last contact, in the patient's own judgment: worse, the same, better, or gone. Omit if you did not ask.",
      },
      assessmentAnswers: {
        type: 'string',
        description: "Their answers to the assessment questions, when you have asked them (e.g. 'no fever; not spreading past the line; can move the leg normally').",
      },
    },
    required: ['patientWords'],
  },
};

/**
 * The chest fields (Oct 15, 2026): on an at-home ED phone call the tool also
 * runs the chest check (chest-check.ts), which asks one question at a time and
 * decides from what Heather records here. Only that call's tool carries them;
 * SMS, the in-ED session and every other call keep today's schema.
 */
const CHEST_CHECK_PROPERTIES = {
  chestNow: {
    type: 'string',
    enum: ['yes', 'no', 'unsure'],
    description: 'Chest check: is the chest discomfort happening right now? Only from what they said; leave out if not asked yet.',
  },
  chestFeelsLike: { type: 'string', description: 'Chest check: what it feels like, in their words.' },
  chestDangerSigns: {
    type: 'string',
    enum: ['yes', 'no', 'unsure'],
    description: 'Chest check: with it, short of breath, sweaty, sick to their stomach, faint, or a feeling that something is very wrong.',
  },
  chestSpreads: {
    type: 'string',
    enum: ['yes', 'no', 'unsure'],
    description: 'Chest check: does it spread to the arm, shoulder, neck, jaw or back.',
  },
  chestCameOnWith: {
    type: 'string',
    enum: ['activity', 'rest', 'other', 'unsure'],
    description: 'Chest check: what they were doing when it came on.',
  },
  chestEasedWithRest: {
    type: 'string',
    enum: ['yes', 'no', 'unsure'],
    description: 'Chest check: did it go away when they rested.',
  },
  chestLastedMinutes: { type: 'number', description: 'Chest check: about how many minutes it lasted.' },
  chestComparedToEd: {
    type: 'string',
    enum: ['milder', 'same', 'worse', 'unsure'],
    description: 'Chest check: compared with the pain that brought them to the emergency department.',
  },
} as const;

/**
 * ED pilot program (WS-F, behind ED_SAFETY_OPS): the tool description without
 * "same-day care-team page" (R1-18: paging depends on the hours and the
 * roster), and in the in-ED session RED means "tell their nurse or doctor now"
 * (R3 P1-9). Switch off = today's description, byte for byte.
 */
const ASSESS_ED_SYMPTOM_DESCRIPTION_SAFETY_OPS =
  "Check a symptom the patient describes against their ED condition's red flags (RED = call 9-1-1 now, YELLOW = urgent: an alert for the care team, and tell them where to go, GREEN = expected). Call it whenever they report a new, different or worsening symptom, BEFORE reassuring. Pass their own words. If it returns assessment questions, ask them one at a time, then call again with assessmentAnswers. It does not raise the alert itself: you still call create_escalation for RED or YELLOW.";
const ASSESS_ED_SYMPTOM_DESCRIPTION_IN_ED =
  "Check a symptom the patient describes against their ED condition's red flags (RED = tell their nurse or doctor now, YELLOW = tell their nurse or doctor before they leave, GREEN = expected). They are still in the emergency department: never tell them to call 9-1-1 for something happening now. Call it whenever they report a new, different or worsening symptom, BEFORE reassuring. Pass their own words. If it returns assessment questions, ask them one at a time, then call again with assessmentAnswers. It does not raise the alert itself: you still call create_escalation for RED or YELLOW.";

/**
 * R3 final F-02 (ED_WHERE_TO_GO on): in the ED a symptom happening now, at any
 * tier, is for their nurse or doctor now; switch off = the text above, byte for byte.
 */
function inEdNow(text: string): string {
  if (!isEdWhereToGoEnabled()) return text;
  return text
    .replace('YELLOW = tell their nurse or doctor before they leave', 'YELLOW = tell their nurse or doctor now (it should be looked at before they go)')
    .replace(
      'YELLOW → tell them to tell their nurse or doctor before they leave, and call create_escalation with level urgent.',
      'YELLOW → tell them to tell their nurse or doctor now (it should be looked at before they go), and call create_escalation with level urgent.'
    );
}

function assessEdSymptomDescription(options: { inEd?: boolean }): string {
  if (!isEdSafetyOpsEnabled()) return ASSESS_ED_SYMPTOM_TOOL.description;
  return options.inEd ? inEdNow(ASSESS_ED_SYMPTOM_DESCRIPTION_IN_ED) : ASSESS_ED_SYMPTOM_DESCRIPTION_SAFETY_OPS;
}

/** The realtime tool, with the chest fields when this call runs the chest check. */
export function buildAssessEdSymptomTool(
  options: { chestCheck?: boolean; inEd?: boolean; symptomCheckAnswers?: Record<string, unknown> } = {}
) {
  const description = assessEdSymptomDescription(options);
  // FEATURE_SYMPTOM_CHECK (dark): the symptom check runs chest on every channel
  // and setting, with its own answer fields (the legacy chest fields are left
  // out, so realtime never turns the legacy check on). Absent = today's schemas.
  if (options.symptomCheckAnswers) {
    return {
      ...ASSESS_ED_SYMPTOM_TOOL,
      description: `${description} For chest pain, pressure or discomfort it runs the symptom check: it returns one question at a time; ask it, then call again with their words and the answer in the answers fields (only what they said).`,
      parameters: {
        ...ASSESS_ED_SYMPTOM_TOOL.parameters,
        properties: { ...ASSESS_ED_SYMPTOM_TOOL.parameters.properties, answers: options.symptomCheckAnswers },
      },
    };
  }
  if (!options.chestCheck) {
    return description === ASSESS_ED_SYMPTOM_TOOL.description ? ASSESS_ED_SYMPTOM_TOOL : { ...ASSESS_ED_SYMPTOM_TOOL, description };
  }
  return {
    ...ASSESS_ED_SYMPTOM_TOOL,
    description: `${description} For chest pain or pressure it runs the chest check: it returns one question at a time; ask it, then call again with the answer in the chest fields.`,
    parameters: {
      ...ASSESS_ED_SYMPTOM_TOOL.parameters,
      properties: { ...ASSESS_ED_SYMPTOM_TOOL.parameters.properties, ...CHEST_CHECK_PROPERTIES },
    },
  };
}

/** Does this tool (from a call's tool list) run the chest check? The one source of truth for the router. */
export function toolRunsChestCheck(tool: { name?: string; parameters?: unknown } | undefined): boolean {
  const properties = (tool?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
  return tool?.name === ASSESS_ED_SYMPTOM_TOOL_NAME && Boolean(properties && 'chestNow' in properties);
}

/** Chat-completions (SMS/web) tool shape. */
export const ASSESS_ED_SYMPTOM_CHAT_TOOL = {
  type: 'function' as const,
  function: {
    name: ASSESS_ED_SYMPTOM_TOOL.name,
    description: ASSESS_ED_SYMPTOM_TOOL.description,
    parameters: ASSESS_ED_SYMPTOM_TOOL.parameters,
  },
};

/** FEATURE_SYMPTOM_CHECK (dark): the chat shape of the symptom check variant (texts). */
export function buildAssessEdSymptomChatTool(symptomCheckAnswers: Record<string, unknown>) {
  const tool = buildAssessEdSymptomTool({ symptomCheckAnswers });
  return { type: 'function' as const, function: { name: tool.name, description: tool.description, parameters: tool.parameters } };
}

/** The chat tool with the switch-aware description (R1-18); switch off = ASSESS_ED_SYMPTOM_CHAT_TOOL. */
export function assessEdSymptomChatTool(): typeof ASSESS_ED_SYMPTOM_CHAT_TOOL {
  const description = assessEdSymptomDescription({});
  return description === ASSESS_ED_SYMPTOM_CHAT_TOOL.function.description
    ? ASSESS_ED_SYMPTOM_CHAT_TOOL
    : { ...ASSESS_ED_SYMPTOM_CHAT_TOOL, function: { ...ASSESS_ED_SYMPTOM_CHAT_TOOL.function, description } };
}

/** Brock's questions per condition rendered on an at-home voice call: enough to probe, not a script. */
const AT_HOME_QUESTIONS_PER_CONDITION = 8;
const AT_HOME_QUESTION_CONDITIONS = 3;

/**
 * At-home voice rules (Oct 15, 2026): understand a symptom before deciding,
 * with the condition's own questions from Brock's guide, and never delay a
 * 9-1-1 sign that is already clear. `chestCheck` adds the chest rule when the
 * assess_ed_symptom tool on this call runs the chest check (chest-check.ts).
 * Replaces the one-line symptom rule on the at-home phone and web calls only;
 * SMS and the in-ED session keep it.
 */
function atHomeSymptomRules(options: { chestCheck?: boolean }): string[] {
  return [
    '- A 9-1-1 sign that is already clear in their words (for example trouble breathing, fainting, severe bleeding, confusion, or chest pain with sweating or trouble breathing): act on it now. Tell them to call 9-1-1 now, then call create_escalation with level emergency. No questions first.',
    ...(options.chestCheck
      ? [
          '- Chest pain, pressure or discomfort without such a sign: call assess_ed_symptom with their words. It runs the CHEST CHECK and returns one question at a time; ask exactly that question, then call it again with their answer in the chest fields. While the check is running, do not mention 9-1-1, the emergency room, or how serious it could be.',
        ]
      : []),
    '- Any other new, different or worsening symptom: call assess_ed_symptom with their words BEFORE any reassurance and act on its tier. Unless it is RED, ask the questions for their condition below that fit what they told you, one per turn, skipping anything they already said and stopping at the first answer that points to danger; then call assess_ed_symptom again with their answers in assessmentAnswers.',
    isEdSafetyOpsEnabled()
      ? '- RED → say why in one plain sentence, tell them to call 9-1-1 now (no warm transfer), and call create_escalation with level emergency. YELLOW → say why in one plain sentence, tell them where to go (the tool result says it), and call create_escalation with level urgent.'
      : '- RED → say why in one plain sentence, tell them to call 9-1-1 now (no warm transfer), and call create_escalation with level emergency. YELLOW → say why in one plain sentence and call create_escalation with level urgent (same-day page).',
    '- In create_escalation, patientMessage is one thing they said on this call, word for word; put their answers to your questions in the reason.',
  ];
}

/** L4 (D7, F9): an as-needed medicine they do not want or need is not skipping. */
const ED_AS_NEEDED_NOT_SKIPPING = "That's okay. It's only there if you need it.";

/** The one-line symptom rule (SMS, the in-ED session); ED_SAFETY_OPS picks the forms without "same-day page" (R1-18, R3 P1-9). */
function edSymptomRuleLine(options: { inEd?: boolean }): string {
  if (!isEdSafetyOpsEnabled()) {
    return '- Any new, different or worsening symptom: call assess_ed_symptom BEFORE any reassurance and act on its tier. RED → tell them to call 9-1-1 now (no warm transfer) and call create_escalation with level emergency. YELLOW → create_escalation with level urgent (same-day page).';
  }
  return options.inEd
    ? inEdNow(
        '- Any new, different or worsening symptom: call assess_ed_symptom BEFORE any reassurance and act on its tier. They are still in the emergency department: RED → tell them to tell their nurse or doctor now (never to call 9-1-1 while they are there), and call create_escalation with level emergency. YELLOW → tell them to tell their nurse or doctor before they leave, and call create_escalation with level urgent.'
      )
    : '- Any new, different or worsening symptom: call assess_ed_symptom BEFORE any reassurance and act on its tier. RED → tell them to call 9-1-1 now (no warm transfer) and call create_escalation with level emergency. YELLOW → tell them where to go (the tool result says it) and call create_escalation with level urgent.';
}

export function buildEdKnowledgeBlock(
  conditions: KbCondition[],
  vuc: VirtualUrgentCareLink | null = null,
  options: { atHomeVoice?: boolean; chestCheck?: boolean; excludeQuestionIds?: ReadonlySet<string>; inEd?: boolean } = {}
): string {
  const atHomeVoice = options.atHomeVoice === true;
  const safetyOps = isEdSafetyOpsEnabled();
  const inEdAsk = options.inEd === true && isEdWhereToGoEnabled();
  const lines: string[] = [
    'ED KNOWLEDGE BANK — how you may answer this patient',
    '- Answer health questions ONLY with query_patient_education. Say only what its entries say; their own discharge instructions come first. Never answer from general knowledge.',
    // Polish round (R3 final F-24, ED_WHERE_TO_GO): in the ED the person to ask is right there.
    inEdAsk
      ? '- If it returns no entries, say you do not want to guess and that their nurse or doctor is the best person to ask, before they leave. Never improvise, and never offer to pass the question on.'
      : '- If it returns no entries, say you do not want to guess and that their doctor is the best person to ask. Never improvise, and never offer to pass the question on.',
    inEdAsk
      ? '- Drug combinations: only what query_patient_education returns; otherwise their nurse or doctor is the right person to ask, before they leave.'
      : '- Drug combinations: only what query_patient_education returns; otherwise their pharmacist is the right person to ask.',
    // R3 P1-13 (behind ED_SAFETY_OPS): declining an as-needed medicine is not skipping (L4).
    safetyOps
      ? `- Never advise starting, stopping, skipping or changing a medicine (the OVERDOSE rule is the one exception). An as-needed medicine they do not want or need is not skipping: say "${ED_AS_NEEDED_NOT_SKIPPING}"`
      : '- Never advise starting, stopping, skipping or changing a medicine.',
    '- Medicines given only in the ED (IV antibiotics, IV fluids, numbing shots) are something they received there, never a home medicine.',
    ...(atHomeVoice ? atHomeSymptomRules(options) : [edSymptomRuleLine({ inEd: options.inEd })]),
  ];
  if (vuc) {
    lines.push(
      `- Virtual urgent care (${vuc.label}${vuc.url ? `, ${vuc.url}` : ''}${vuc.phone ? `, ${vuc.phone}` : ''}): you may offer it ONLY for a GREEN or YELLOW situation — never when any RED flag is present — and walk them through booking it on the call.`
    );
  }
  conditions.forEach((c, index) => {
    const red = c.redFlags.filter((f) => f.tier === 'RED').map((f) => f.concept.replace(/^(Asthma|COPD)-specific: /, ''));
    const yellow = c.redFlags.filter((f) => f.tier === 'YELLOW').map((f) => f.concept.replace(/^(Asthma|COPD)-specific: /, ''));
    lines.push('', `${c.name}:`, `  RED: ${red.join('; ')}.`);
    if (yellow.length) lines.push(`  YELLOW: ${yellow.join('; ')}.`);
    for (const note of c.calibrationNotes.filter((n) => /never|must/i.test(n.text))) lines.push(`  Rule: ${note.text}`);
    if (c.reassuringButNotExclusionary.length) {
      lines.push('  A reassuring feature (pain on pressing the chest wall, burning after meals) never rules out a red flag.');
    }
    if (atHomeVoice && index < AT_HOME_QUESTION_CONDITIONS) {
      const questions = c.assessmentQuestions
        .filter((q) => !options.excludeQuestionIds?.has(q.id))
        .slice(0, AT_HOME_QUESTIONS_PER_CONDITION);
      if (questions.length) {
        lines.push('  Questions to understand a symptom (ask only the ones that fit, one per turn):');
        for (const q of questions) lines.push(`    - ${kbQuestionText(q.text)}`);
      }
    }
  });
  return lines.join('\n');
}

/**
 * SMS variant: the same block plus the one thing a text reply cannot do — the
 * reply after a tool result has no tools, so a RED must be said in words.
 */
export function edKnowledgeSmsBlock(edKnowledge: EdKnowledgePatientContext): string | null {
  const bank = loadEdKnowledgeBank();
  if (!bank) return null;
  const conditions = getKbConditions(bank, edKnowledge.conditionIds);
  if (!conditions.length) return null;
  return `${buildEdKnowledgeBlock(conditions, virtualUrgentCareForOrg(edKnowledge.orgSlug))}\n\nBy text: if a tool result says RED, your reply must tell them to call 9-1-1 now, in plain words, before anything else.`;
}
