/**
 * The live tool surface (step 3): the baseline fields on assess_ed_symptom and
 * the short rule that tells Heather the tool decides. Applied per conversation
 * at run time, only when the triage decision is live for that call, so every
 * other call's tools and prompt are unchanged.
 */
export const TRIAGE_TOOL_NAME = 'assess_ed_symptom';

export const TRIAGE_TOOL_PROPERTIES = {
  comparedToDischarge: {
    type: 'string',
    enum: ['new', 'worse', 'different', 'same', 'better', 'gone'],
    description:
      "How the patient says this compares with when they left the emergency department. Only from their own answer; leave it out until they have told you.",
  },
  happeningNow: {
    type: 'string',
    enum: ['yes', 'no'],
    description: 'Whether they say it is happening right now. Only from their own answer.',
  },
} as const;

export const TRIAGE_TOOL_DESCRIPTION_SUFFIX =
  ' It decides where the patient should go. It may first return ONE question: ask it in those words, then call this tool again with their answer in comparedToDischarge or happeningNow. Then say the line it returns, in its words.';

type ToolLike = {
  name?: string;
  description?: string;
  parameters?: { properties?: Record<string, unknown> } & Record<string, unknown>;
  function?: { name?: string; description?: string; parameters?: { properties?: Record<string, unknown> } & Record<string, unknown> };
};

/** Adds the baseline fields to assess_ed_symptom (both tool shapes). Other tools, and a list without it, are returned as they are. */
export function withTriageDecisionTool<T>(tools: readonly T[]): T[] {
  return tools.map((tool) => {
    const t = tool as ToolLike;
    const inner = t.function && t.function.name === TRIAGE_TOOL_NAME ? t.function : t.name === TRIAGE_TOOL_NAME ? t : null;
    if (!inner) return tool;
    const patched = {
      ...inner,
      description: `${inner.description ?? ''}${TRIAGE_TOOL_DESCRIPTION_SUFFIX}`,
      parameters: {
        ...(inner.parameters ?? {}),
        properties: { ...(inner.parameters?.properties ?? {}), ...TRIAGE_TOOL_PROPERTIES },
      },
    };
    return (inner === t ? patched : { ...t, function: patched }) as T;
  });
}

/** The run-time rule for a call where the triage decision is live. Rendered only after identity is confirmed. */
export const TRIAGE_LIVE_PROMPT_BLOCK = `=== A REPORTED SYMPTOM: ASK FIRST, THEN ONE DECISION ===
When the patient reports a symptom, or says they feel unwell, call assess_ed_symptom with their own words before you say where they should go. The tool decides; you do not.
- A symptom they have, asked as a question ("what should I do about the chest pain I have?"), is a reported symptom: use this tool for it, not query_patient_education.
- It may return one question. Ask it in those words, on its own, and say nothing about 9-1-1 or where to go while you ask. Then call the tool again with their answer.
- It may return a short list of questions for their condition. Ask the ones that fit, one per turn, as it says, then call the tool again with their answers.
- When it returns a line to say, say it in those words. Do not make it more urgent and do not soften it.
- Give the 9-1-1 instruction before calling the tool only for a sign on your call 9-1-1 list that is happening now.
- If they report something new later, call the tool again.
This replaces any earlier instruction to treat a reported symptom as an emergency, or to run the chest questions, without this tool's answer.`;

/**
 * Nov 25, 2026 (step 5, texts): the same rule for an ED text on a live
 * triage-decision org, on smsSystemExtra. The reply after a tool result has no
 * tools, so the alert a RED or YELLOW decision asks for is recorded by the
 * webhook (escalateFromSmsAssessment), not by create_escalation.
 */
export const TRIAGE_LIVE_TEXT_BLOCK = `=== A SYMPTOM BY TEXT: ASK FIRST, THEN ONE DECISION ===
When the patient texts about a symptom, or says they feel unwell, call assess_ed_symptom with their own words before you say where they should go. The tool decides; you do not.
- A symptom they have, asked as a question ("what should I do about the chest pain I have?"), is a reported symptom: use this tool for it, not query_patient_education.
- It may return one question. Text it in those words, on its own, and say nothing about 9-1-1 or where to go while you ask. When they answer, call the tool again with their earlier words in patientWords and their answer in comparedToDischarge or happeningNow.
- When it returns a line to say, text it in those words. Do not make it more urgent and do not soften it.
- Give the 9-1-1 instruction before calling the tool only for a sign on your call 9-1-1 list that is happening now.`;

/**
 * Nov 25, 2026 (Nadine's in-ED test calls): the in-ED session of a
 * triage-decision org. The patient is still in the emergency department, so a
 * symptom they came in with that is not worse is expected today, not an
 * emergency. Runtime block: the pinned in-ED prompt is untouched.
 */
export const TRIAGE_IN_ED_PROMPT_BLOCK = `=== A SYMPTOM THEY CAME IN WITH (they are still in the emergency department) ===
- A symptom that is the same as what brought them in, or the same as when the team last checked on them, and not worse, is expected today. It is not a serious symptom right now: do not call create_escalation for it, and do not say it cannot wait.
- If it is bothering them, say once, in your own words: "If it's bothering you, let your nurse or doctor know before you leave." Then go on with the session.
- Something new, something worse than when the team last checked on them, or a sign on the call 9-1-1 list: tell them to tell their nurse or doctor now and call create_escalation, as your instructions say.
- Not sure whether it is the same or worse? Ask once: "Is it the same as when you came in, or is it new or worse?" Then follow their answer.
- Ask before you urge: do not say "tell your nurse or doctor now", "this cannot wait" or anything like it until they have said it is new or worse, or named a sign on the call 9-1-1 list. If you did not hear them clearly, ask them to say it again first.
- Say "tell your nurse or doctor now" once. If they say they will, or the nurse is with them, do not say it again.
This replaces any earlier instruction or tool result that treats a symptom as serious only because it is on their warning list, when it is the same as when they came in.`;
