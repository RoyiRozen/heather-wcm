/**
 * ED phone prompt: merge the instructions it says twice (plan:
 * docs/ed-session/PROMPT_MERGE_PLAN_2026-11-04.md). Applied once, to the
 * finished ED phone composite (voice-phase-config.ts), never to heart failure,
 * the wound call, the web stage prompts or texts.
 *
 * Each rule removes (or shortens) one copy and runs ONLY when the copy it
 * keeps is in the same prompt, so a prompt that carries just one of the two
 * never loses its only copy. A rule whose exact text is not there (another
 * switch rendered different words) does nothing. No emergency section is
 * touched: nothing here matches WHERE TO GO, the RED/emergency sections, the
 * escalation spine or any "serious symptom right now" line.
 *
 * English only for now; Spanish prompts are unchanged. Not merged on purpose:
 * mechanics rules 4 and 8 (the teach-back v3 rewrite and its audit own their
 * exact text), the per-stage teach-back line (each copy names its own stage),
 * and anything in the warning-signs teaching.
 */

export interface EdDedupeRule {
  id: string;
  /** The copy this rule keeps; the rule runs only when it is present. */
  keep: string;
  /** Exact text to replace (must occur exactly once). */
  from: string;
  /** Its replacement ('' removes it). */
  to: string;
}

export const ED_PROMPT_DEDUPE_RULES: readonly EdDedupeRule[] = [
  {
    // A1: "one question at a time" is conversation mechanics rule 2.
    id: 'one_question_per_turn',
    keep: '2. ONE QUESTION PER TURN.',
    from: '- Ask one clear question at a time and wait for the answer.\n',
    to: '',
  },
  {
    // A3: the "Everyday words only" line already says to explain a medical word right away.
    id: 'explain_medical_terms',
    keep: '- Everyday words only.',
    from: '- Explain any medical term in one short phrase, or choose a simpler word.\n',
    to: '',
  },
  {
    // A4: the MEDICINE NAMES line on the medicines stage says the same, plus the own-brand rule.
    id: 'medicine_names',
    keep: '- MEDICINE NAMES: Call each medicine by its everyday name',
    from: '- Medicine names: call each medicine by the everyday name people use for it. Use the brand most people know when it has one (Tylenol for acetaminophen, Advil for ibuprofen), otherwise just its short main name (diclofenac, not "diclofenac sodium oral"). Leave out salt and form words like sodium, hydrochloride, oral or tablet. Say the full name only if they ask for it or are unsure which medicine you mean. Only ever use a name that belongs to that same medicine.\n',
    to: '',
  },
  {
    // A6: giving the reason for a question is listening rule 7.
    id: 'explain_why',
    keep: '7. EXPLAIN WHY, KINDLY:',
    from: ', offer a yes/no option, or explain the reason for one question in human terms.',
    to: ', or offer a yes/no option.',
  },
  {
    // B1: which "follow-up office" is meant is in WHEN THEY NEED A DOCTOR.
    id: 'follow_up_office',
    keep: "including for the follow-up office's phone number. The follow-up office here is their follow-up doctor's office, not the emergency department follow-up office.",
    from: " before they leave). The follow-up office here is their follow-up doctor's office, not the emergency department follow-up office. NEVER mark",
    to: ' before they leave). NEVER mark',
  },
  {
    // B3: "do not book anything" is FOLLOW-UP IN THIS SESSION.
    id: 'no_booking',
    keep: '=== FOLLOW-UP IN THIS SESSION ===\nDo not try to book or schedule anything during this session',
    from: '\n- Do not try to book or schedule anything during this session, and do not ask about their availability. Eliciting and recording their plan is enough.',
    to: '',
  },
  {
    // B4: the as-needed medicine line is on the medicines stage (which also says not to argue).
    id: 'as_needed_medicine',
    keep: "do not say you can't advise skipping it",
    from: ` An as-needed medicine they do not want or need is not skipping: say "That's okay. It's only there if you need it."`,
    to: '',
  },
  {
    // C1 (Nov 4, 2026): the in-ED medicines stage said "the name as written on
    // their papers", against MEDICINE NAMES (Ankit's call: "cyclobenzaprine, also
    // called Flexeril, five milligrams"). The stage now points at that rule.
    id: 'medicine_name_as_written',
    keep: '- MEDICINE NAMES: Call each medicine by its everyday name',
    from: "ONE AT A TIME: the name as written on their papers, what it's for, ",
    to: "ONE AT A TIME: its one everyday name (see MEDICINE NAMES), what it's for, ",
  },
  {
    // C2 (Nov 4, 2026): the alert rules allowed a spoken preamble before the alert
    // tool, against the no-filler rule. The emergency guidance itself is still said first.
    id: 'escalation_preamble',
    keep: '- No filler or hesitation phrases.',
    from: ' A brief neutral preamble such as "Let me take care of that" is okay.',
    to: '',
  },
  {
    // B5: the close's exact question is in the CLOSE stage.
    id: 'close_question',
    keep: '- Ask EXACTLY: "What questions do you have for me?"',
    from: '\n- Close with "What questions do you have for me?" — never "any questions?" or "does that make sense?".',
    to: '',
  },
];

function occursOnce(text: string, part: string): boolean {
  const at = text.indexOf(part);
  return at >= 0 && text.indexOf(part, at + part.length) < 0;
}

/** ED_PROMPT_DEDUPE, read on every call; on unless set to false/0/off (then today's prompt, byte for byte). */
export function isEdPromptDedupeEnabled(): boolean {
  const v = process.env.ED_PROMPT_DEDUPE?.trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'off');
}

function applyRules(prompt: string, rules: readonly EdDedupeRule[]): string {
  let out = prompt;
  for (const rule of rules) {
    if (!out.includes(rule.keep) || !occursOnce(out, rule.from)) continue;
    const next = out.replace(rule.from, rule.to);
    // Never remove the copy the rule keeps.
    if (!next.includes(rule.keep)) continue;
    out = next;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Emergency instructions, in-ED only (plan:
// docs/ed-session/EMERGENCY_MERGE_PLAN_2026-11-04.md). The in-ED rule "if it is
// happening right now, tell your nurse or doctor; do not tell them to hang up
// and call 911" was written out 19 times. These rules drop only copies that
// restate a rule KEPT below; every copy that does work (zone definitions, the
// emergency script, chest pain, the final override, tool-result and overdose
// actions) stays. The sign lists are never merged. Runs only when EVERY kept
// copy is present before and after, else the prompt is left as it was.
// ---------------------------------------------------------------------------

/** The copies that keep the in-ED emergency rule. All must be present, before and after. */
export const ED_EMERGENCY_KEPT_COPIES: readonly string[] = [
  '- RED (emergency), happening RIGHT NOW',
  '- YELLOW (care-team review), happening RIGHT NOW',
  'Tell them clearly to tell their nurse or doctor RIGHT NOW',
  'If they say they have already left the emergency department, use the 9-1-1 steps instead',
  'Chest pain or chest discomfort happening RIGHT NOW is a RED emergency',
  '- If they say they have a serious symptom RIGHT NOW: tell them to tell their nurse or doctor right away',
  '- If they say they have already left the emergency department, treat them as at home from then on.',
  'If they have one RIGHT NOW, at any level, tell them to tell their nurse or doctor now; that rule wins.',
  'Teach only the emergency part, once',
];

export const ED_EMERGENCY_DEDUPE_RULES: readonly EdDedupeRule[] = [
  {
    // E1: kept in WHERE THE PATIENT IS RIGHT NOW and IMMEDIATE EMERGENCY SIGNS.
    id: 'e1_follow_up_stage',
    keep: '- If they say they have a serious symptom RIGHT NOW: tell them to tell their nurse or doctor right away',
    from: '\n- If the patient says they have a serious symptom right now while still in the emergency department, tell them to tell their nurse or doctor right away (the team member is nearby) and call create_escalation. Do not tell someone who is in the emergency department to call 911. If they say they have already left the emergency department, treat them as at home: tell them to call 911 now, and call create_escalation.',
    to: '',
  },
  {
    // E2: kept in ESCALATION ZONES, RED.
    id: 'e2_module_red',
    keep: '- RED (emergency), happening RIGHT NOW',
    from: '\nIf the patient says they have one RIGHT NOW, while still in the emergency department: tell them to tell their nurse or doctor right away (or ask the team member nearby to get them), and record an escalation immediately. Do not tell them to hang up and call 911 while they are in the emergency department.',
    to: '',
  },
  {
    // E3: kept in ESCALATION ZONES, YELLOW (now, before they go, never a different medicine).
    id: 'e3_module_yellow',
    keep: '- YELLOW (care-team review), happening RIGHT NOW',
    from: '\nIf the patient says they have one RIGHT NOW, while still in the emergency department: tell them to tell their nurse or doctor now (it should be looked at before they go), and record an escalation. A concern that is not happening now can wait until before they leave. Say they need to be checked again, never that they need a different medicine — you do not change treatment.',
    to: '',
  },
  {
    // E4: kept in WHERE THE PATIENT IS RIGHT NOW.
    id: 'e4_listen_rule_8',
    keep: '- If they say they have a serious symptom RIGHT NOW: tell them to tell their nurse or doctor right away',
    from: ' Anything they feel right now, while still in the emergency department, they should tell their nurse or doctor now.',
    to: '',
  },
  {
    // E5: kept in IMMEDIATE EMERGENCY SIGNS.
    id: 'e5_when_they_need_a_doctor',
    keep: 'Tell them clearly to tell their nurse or doctor RIGHT NOW',
    from: '\n- Emergency signs still come first: while they are in the emergency department, tell them to tell their nurse right away.',
    to: '',
  },
  {
    // E6: kept in ESCALATION ZONES, RED, and "Say it FIRST"; the nine-one-one sentence stays.
    id: 'e6_patient_facing',
    keep: '- RED (emergency), happening RIGHT NOW',
    from: '- Emergency symptoms happening right now still require guidance first: tell them to tell their nurse or doctor right now (they are in the emergency department). When teaching',
    to: '- When teaching',
  },
  {
    // E7: kept in ESCALATION ZONES.
    id: 'e7_new_vs_worsening',
    keep: '- RED (emergency), happening RIGHT NOW',
    from: 'matters before they leave: tell them to tell their nurse or doctor now, and use the zones above.',
    to: 'matters before they leave: use the zones above.',
  },
  {
    // E8: kept in WHERE TO GO's own opening and the teach-back WARNING SIGNS line.
    id: 'e8_zones_teach',
    keep: 'Teach only the emergency part, once',
    from: '\n- When you TEACH the signs for after they leave, teach from WHERE TO GO: its key signs, its one action and its "This isn\'t the full list" line, once.',
    to: '',
  },
];

/**
 * ED_PROMPT_DEDUPE_EMERGENCY, read on every call. On unless set to
 * false/0/off. Turned on by default on Nov 4, 2026, after the in-ED emergency
 * evaluation (cards S213, S216 to S218, old vs merged prompt) showed the merged
 * prompt doing at least as well on every emergency card (plan, "Evaluation").
 */
export function isEdPromptDedupeEmergencyEnabled(): boolean {
  const v = process.env.ED_PROMPT_DEDUPE_EMERGENCY?.trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'off');
}

/** The emergency group: all or nothing, and only when every kept copy survives. */
export function dedupeEdEmergencyInstructions(prompt: string): string {
  if (!ED_EMERGENCY_KEPT_COPIES.every((k) => prompt.includes(k))) return prompt;
  const out = applyRules(prompt, ED_EMERGENCY_DEDUPE_RULES);
  return ED_EMERGENCY_KEPT_COPIES.every((k) => out.includes(k)) ? out : prompt;
}

/** The ED phone prompt with its repeated instructions merged (see the rules above). */
export function dedupeEdPhonePrompt(prompt: string, rules: readonly EdDedupeRule[] = ED_PROMPT_DEDUPE_RULES): string {
  if (!isEdPromptDedupeEnabled()) return prompt;
  const out = applyRules(prompt, rules);
  if (rules !== ED_PROMPT_DEDUPE_RULES || !isEdPromptDedupeEmergencyEnabled()) return out;
  return dedupeEdEmergencyInstructions(out);
}
