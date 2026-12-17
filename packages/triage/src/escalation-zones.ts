/**
 * Escalation Zones
 * ----------------
 * Single source of truth for the RED / YELLOW escalation zones used across
 * the care companion, the escalation listener, the clinical review rubric, and
 * the clinician dashboard.
 *
 * Background: the existing system carries a three-level *severity* on every
 * escalation (`moderate | urgent | emergency`, persisted via the
 * `escalation_level` Postgres enum). Dr. Daniels' HF escalation guidance is
 * organized into three *zones* (RED / YELLOW) keyed on whether a finding
 * is NEW or WORSENING relative to the patient's baseline and whether it is
 * associated with other symptoms.
 *
 * This module maps the persisted severity onto those zones WITHOUT changing the
 * DB enum, and declares — in one place — what each zone means and how it should
 * be escalated across every surface of the application:
 *   - what the patient is told (patient-facing guidance),
 *   - what tool level is recorded (`create_escalation` level),
 *   - how the care team is notified (page the on-call clinician vs. a
 *     non-paging same-day dashboard task), and
 *   - how it surfaces on the dashboard.
 *
 * Zone ↔ severity mapping (Dr. Daniels):
 *   RED    = emergency            → "cannot safely stay home" → 911 / ED now
 *   YELLOW = urgent               → "needs same-day clinician input"
 *
 * Stable / at-baseline findings are not an escalation zone. They are handled by
 * continuing the routine conversation and reinforcing the existing action plan.
 */

import { buildEmergency911Instruction, buildEmergency911Repeat } from './emergency-tier-script';
import { escalationLevelEnum } from '../../storage/src/schema';

/**
 * Persisted escalation severity (the `escalation_level` Postgres enum:
 * 'moderate' | 'urgent' | 'emergency'). Derived from the schema enum so it can
 * never drift from the database definition.
 */
export type EscalationLevel = (typeof escalationLevelEnum.enumValues)[number];

export type EscalationZone = 'red' | 'yellow';

/** How the care team is reached for a given zone. */
export type CareTeamRouting =
  /** Page the on-call clinician immediately (SMS) AND create the dashboard task. */
  | 'page_on_call'
  /** Create a same-day dashboard task + a non-paging care-team notice (no SMS page). */
  | 'dashboard_task_non_paging';

export interface EscalationZonePolicy {
  zone: EscalationZone;
  /** Severity levels that fall into this zone. */
  levels: EscalationLevel[];
  /** Short label for UI / docs (e.g. "RED — Emergency"). */
  label: string;
  /** What this zone means clinically. */
  meaning: string;
  /** What the patient should be told (high level — never recite numeric thresholds). */
  patientGuidance: string;
  /** How the care team is reached. */
  careTeamRouting: CareTeamRouting;
  /** Whether the on-call clinician is paged by SMS for this zone. */
  pageOnCall: boolean;
  /** Whether a dashboard task / queue entry is created for this zone. */
  dashboardTask: boolean;
  /** Target response window the dashboard should communicate. */
  dashboardSla: string;
}

/**
 * The zone routing matrix. This is the authoritative description of "what each
 * zone means and how it is escalated" referenced by the docs and by the prompt
 * builders below.
 */
export const ESCALATION_ZONE_POLICY: Record<EscalationZone, EscalationZonePolicy> = {
  red: {
    zone: 'red',
    levels: ['emergency'],
    label: 'RED — Emergency',
    meaning:
      'Cannot safely stay at home. Life-threatening physiology or a severe, abrupt change (e.g. chest pain, syncope, severe dyspnea at rest, hypoperfusion).',
    patientGuidance:
      'Tell the patient clearly this is an emergency and to HANG UP and call 9-1-1 now (or have someone with them call); do not soften it; never say you are calling 9-1-1 yourself. Confirm who is being alerted, then stay on the line and repeat until they confirm they are hanging up to call.',
    careTeamRouting: 'page_on_call',
    pageOnCall: true,
    dashboardTask: true,
    dashboardSla: 'Immediate — top of queue, page on-call clinician now',
  },
  yellow: {
    zone: 'yellow',
    levels: ['urgent'],
    label: 'YELLOW — Notify care team (same-day)',
    meaning:
      'Needs same-day clinician input. A NEW or WORSENING finding vs. baseline (e.g. increased dyspnea on exertion, new/worse edema, concerning weight gain, missed HF meds) that is not yet emergent.',
    patientGuidance:
      'Reassure the patient and let them know the care team is being notified and may reach out; do NOT instruct them to call 9-1-1.',
    careTeamRouting: 'dashboard_task_non_paging',
    pageOnCall: false,
    dashboardTask: true,
    dashboardSla: 'Same-day — dashboard task + non-paging care-team notice',
  },
};

/**
 * Map a persisted escalation severity level onto its triage zone.
 * RED = emergency; YELLOW = urgent. Historical moderate rows still map to
 * YELLOW for backward compatibility.
 */
export function zoneForLevel(level: EscalationLevel): EscalationZone {
  switch (level) {
    case 'emergency':
      return 'red';
    case 'urgent':
    case 'moderate':
      return 'yellow';
  }
  // Unreachable for the typed union. If an unexpected level ever reaches here at
  // runtime, fail safe to the paging (RED) zone rather than dropping the alert.
  return 'red';
}

export interface EscalationRouting {
  zone: EscalationZone;
  /** Page the on-call clinician by SMS (RED only). */
  pageOnCall: boolean;
  /** Create the dashboard task / queue entry. */
  dashboardTask: boolean;
  /** How the care team is reached. */
  careTeamRouting: CareTeamRouting;
}

/**
 * Resolve the routing decisions for an escalation of a given severity level.
 * Used by `processEscalationToolCall` to decide whether to page vs. only create
 * a same-day dashboard task.
 */
export function escalationRoutingForLevel(level: EscalationLevel): EscalationRouting {
  const policy = ESCALATION_ZONE_POLICY[zoneForLevel(level)];
  return {
    zone: policy.zone,
    pageOnCall: policy.pageOnCall,
    dashboardTask: policy.dashboardTask,
    careTeamRouting: policy.careTeamRouting,
  };
}

/** Uppercase zone tag for display (RED / YELLOW). */
export function zoneTag(zone: EscalationZone): string {
  return zone.toUpperCase();
}

/**
 * Privacy-safe reference block describing the zones and the baseline principle,
 * suitable for injection into the assistant and listener system prompts.
 *
 * IMPORTANT: deliberately omits numeric thresholds (weight amounts, inhaler
 * counts, BP cutoffs) so it never coaches a patient on what trips an alert —
 * consistent with the ESCALATION PRIVACY policy.
 */
/**
 * Chest-pain immediate-ED-referral criteria (JACC-aligned). Patient-reportable
 * red flags that mandate 9-1-1 / EMS transport now. Injected alongside the zone
 * reference so chest pain is triaged against the full ACS / dissection picture,
 * not just the generic "chest pain" mention. ECG findings are intentionally
 * omitted — they are clinician data, not something a patient can report by phone.
 */
export const CHEST_PAIN_ED_REFERRAL_REFERENCE = `=== CHEST PAIN — IMMEDIATE ED REFERRAL (CALL 9-1-1 / EMS) ===
Chest pain or chest discomfort is a RED emergency when ANY of the following is present. Tell the patient to call 9-1-1 (say the digits as "nine-one-one") and NOT to drive themselves, THEN call create_escalation(promptType="chest-pain-syncope", level="emergency"):
- Chest discomfort at rest lasting more than 20 minutes.
- An ACS pattern: chest pressure, tightness, squeezing, heaviness, or burning — especially spreading to an arm, the neck, jaw, or back, and even more so with sweating, nausea, or shortness of breath.
- Sudden "ripping" or "tearing" chest or upper-back pain (possible aortic dissection).
- Chest pain together with fainting or near-fainting (syncope or presyncope).
- Chest pain together with severe shortness of breath at rest (possible heart failure).
- Chest pain together with a new fast or irregular heartbeat.
- Chest pain together with feeling faint, cold and clammy, or very weak (possible low blood pressure / shock).
Give the 9-1-1 instruction FIRST — do not wait for the tool to return before saying it.`;

/**
 * Shortness of breath — the sibling of the chest-pain reference (MED-26).
 *
 * Chest pain has a clean rule: at rest, more than 20 minutes, call 911. Dyspnea
 * does not, because breathlessness IS the baseline for a large share of these
 * patients — COPD, obesity, deconditioning, advanced HF. Sending every reported
 * shortness of breath to 911 both floods the ED and teaches the patient not to
 * mention breathing at all, which is the outcome that actually kills them.
 *
 * INTERIM CRITERIA — pending Nadine/Brock clinical sign-off. Shipped dark
 * behind SOB_PROBING_V2 and NOT to be enabled outside the Test Lab until signed
 * off. Structured as: what confirms an emergency, what discriminates, what
 * modifies the read.
 */
export const DYSPNEA_ED_REFERRAL_REFERENCE = `=== SHORTNESS OF BREATH — WHEN IT IS AN EMERGENCY ===
CONFIRMERS (any one → RED, call 9-1-1 immediately, do NOT keep probing):
- Cannot speak in full sentences, or has to stop mid-sentence to breathe.
- Blue or grey lips, face, or fingertips.
- Shortness of breath together with chest pain, pressure, or tightness.
- Fainting, near-fainting, or new confusion alongside the breathlessness.
- Breathless at rest AND visibly struggling — gasping, or a feeling of drowning.

DISCRIMINATORS (use these to tell an emergency from a bad-but-stable day):
- Activity dependence: breathless only on exertion, or also while sitting still? At rest is far more concerning.
- Onset: came on suddenly over minutes-to-hours, or built up over days? Sudden is more concerning.
- At rest while talking: can they hold this conversation comfortably right now?
- Change from baseline: is this different from their usual breathing, or the same as it always is? UNCHANGED is the single most important negative.

MODIFIERS (raise the bar for calling it new — these patients live with breathlessness):
- Known COPD, asthma, or another chronic lung condition.
- A current cold, chest infection, or recent respiratory illness.
- Advanced heart failure with a documented baseline of exertional dyspnea.

DISPOSITION:
- Any CONFIRMER → RED / 9-1-1 now.
- New or clearly worse than baseline, without a confirmer → YELLOW, same-day care-team review.
- Unchanged from a long-standing baseline → not an escalation. Acknowledge it, note it for the care team, and continue the call.`;

/**
 * Full dyspnea triage workflow (Nadine/Dr. Jawad) — STEPS 1–3 + Key Principles.
 *
 * STEP 0 (the immediate 9-1-1 criteria) is always-on and lives in
 * IMMEDIATE_911_CRITERIA_REFERENCE. This block is the judgment layer BELOW that
 * floor: how Heather characterizes breathlessness, screens the high-risk path,
 * and stratifies by patient risk to choose between a same-day care-team (urgent)
 * escalation and routine follow-up. It is prompt-level decision logic — the
 * risk profile is drawn from chart context Heather already has, not new plumbing.
 *
 * DARK: injected only when SOB_PROBING_V2 is on (see buildSystemPromptWithEscalations),
 * pending Nadine/Brock sign-off. Folds in DYSPNEA_ED_REFERRAL_REFERENCE (the
 * confirmer/discriminator detail for STEP 1), which was otherwise unwired.
 */
export const DYSPNEA_TRIAGE_WORKFLOW_REFERENCE = `=== DYSPNEA TRIAGE WORKFLOW (patient-reported symptoms only) ===
This is the judgment layer BELOW the immediate 9-1-1 criteria. STEP 0 always comes first: if any immediate 9-1-1 sign is present, act on it and stop — nothing in this workflow overrides it.

STEP 1 — CHARACTERIZE THE BREATHLESSNESS (ask one question per turn, never stacked):
- Onset: "Did this start suddenly just now, or come on gradually over hours to days?"
- At rest vs exertion: "Are you short of breath right now while sitting still, or only when you move around?"
- If breathless at rest, gauge severity vs their usual: "Is this mild and about the same as usual for you, or new or worse than usual?"
Branch:
- SUDDEN onset, OR severe/worsening shortness of breath at rest right now → HIGH-RISK PATH (STEP 2).
- GRADUAL onset AND only on exertion → LOW-RISK PATH (STEP 3 low-risk branch).

STEP 2 — HIGH-RISK PATH, screen for associated symptoms, then act:
- Chest pain/tightness + shortness of breath + arm or jaw pain → possible cardiac event → this is a STEP 0 emergency: 9-1-1 now.
- One leg swollen or painful + sharp chest pain that is worse when breathing in → possible blood clot in the lung (PE) → escalate at level="urgent" for same-day review. (If breathing is severe at rest or they are gasping, it is a STEP 0 emergency instead.)
- Fever + cough bringing up phlegm or mucus → possible pneumonia → escalate at level="urgent".
- Known asthma or COPD, wheezing, not improving after their rescue inhaler → likely asthma/COPD flare → escalate at level="urgent".
- Cannot lie flat, or waking at night gasping for air, together with ankle swelling → possible heart-failure fluid buildup → escalate at level="urgent".
- None of the above red flags → continue to STEP 3.

STEP 3 — RISK CONTEXT AND ESCALATION DECISION (use what you already know from the chart plus this call):
High-risk patient profile — ANY of: age over 65; history of heart attack, a prior blood clot/PE, advanced lung disease, or advanced heart failure; recent surgery, hospital stay, or long period of bed rest; the call is at night, or someone else is reporting on the patient's behalf. That last one is AUTOMATIC when this call is with a designated caregiver (a "PRIMARY CONTACT IS A CAREGIVER" block is present) — count it, do not ask about it.
Decision:
- High-risk patient + sudden or at-rest severe breathlessness, and/or ANY systemic symptom (fever, cough, chest pain, leg swelling) → escalate at level="urgent" (same-day CTP on-call review).
- High-risk patient + moderate at-rest breathlessness + no red flags → escalate at level="urgent" (CTP review; they may recommend urgent telehealth or the ER).
- Low-risk patient + gradual/exertional breathlessness with a known trigger (mild asthma, a recent cold, being out of shape) → no escalation; note it for the care team's routine follow-up.
- Low-risk patient + chronic, stable breathlessness with no change from baseline → no escalation; routine follow-up.

WEIGHT GAIN + BREATHLESSNESS TOGETHER (heart-failure fluid picture) at YELLOW: after the care-team escalation is confirmed, add the safety-net line ONCE — "If you get really short of breath, call nine-one-one — don't wait for us." This is conditional guidance about what to do if it worsens, said once; it is not an instruction to call now, and it does not replace the escalation.

PATIENT-FACING PHRASINGS (Spanish calls — use these, do not improvise):
- Onset: "¿Empezó de repente, ahora mismo, o fue poco a poco durante horas o días?"
- Rest vs exertion: "¿Le falta el aire ahora mismo, sentado/a y quieto/a, o solo cuando se mueve?"
- Severity vs usual: "¿Es leve y más o menos como siempre, o es nuevo o peor que de costumbre?"
- Safety-net line: "Si le llega a faltar mucho el aire, llame al nueve-uno-uno — no espere."

KEY PRINCIPLES:
- Trust the patient's own sense of severity. If they say "this feels serious," treat it as high-risk.
- Escalate when uncertain. You do not need perfect data; if there is genuine concern, escalate for care-team review rather than closing it out.
- Never override STEP 0. Any immediate 9-1-1 sign goes to 9-1-1 now, regardless of anything here.
- Work only from what the patient can tell you: onset, where it is, the exertion link, associated symptoms, and their own worry level.
- Know your limits. You cannot measure oxygen levels, listen to the lungs, or assess other clinical signs; for borderline cases lean on the CTP on-call team's judgment.

${DYSPNEA_ED_REFERRAL_REFERENCE}`;

/**
 * Immediate 9-1-1 criteria — the hard RED floor.
 *
 * A short, unambiguous list of findings that are an emergency the moment they
 * are reported or seen: no probing, no discriminators, no "is this your
 * baseline?" These are the signs where a wrong call costs a life, so they sit
 * ABOVE the dyspnea discriminators (which exist to avoid over-escalating a
 * COPD/HF patient's stable bad day) — every item here is already a CONFIRMER.
 * Adds airway (anaphylaxis, choking) and the PE picture (sudden severe dyspnea
 * with leg swelling / recent immobility), which the zone bullets did not name.
 *
 * The instruction is deliberately a STOP: call 9-1-1 now, say it is not safe to
 * manage by phone, and do not continue the check-in. Injected into both the HF
 * and ED zone references below so it reaches every pipeline and mode.
 */
export const IMMEDIATE_911_CRITERIA_REFERENCE = `=== IMMEDIATE 9-1-1 CRITERIA (RED — CALL 9-1-1 NOW, DO NOT MANAGE BY PHONE) ===
If the patient — or a caregiver reporting for them — reports ANY of the following, OR you can HEAR it in how they are speaking, it is an immediate emergency. Do NOT keep probing, do NOT ask discriminating questions, do NOT finish the rest of the check-in:
- Cannot catch their breath, gasping, or struggling to breathe at rest.
- Can only say a few words before having to stop and breathe. This is something you HEAR, not only something they say (Dr. Jawad, Aug 2026): if the patient is audibly unable to get through a short sentence without stopping to breathe — short fragments, gasps between words — that IS this sign. Do not ask them to confirm it; act on it.
- Blue or grey lips, face, or fingertips — as reported by the patient or caregiver. (You are on the phone: you cannot see them, so never claim to have seen it.)
- Chest pain or chest pressure together with shortness of breath.
- Confusion, drowsiness, or feeling like they are about to pass out.
- Sudden severe shortness of breath with leg swelling, or after recent surgery or a long period of immobility.
- Swelling of the throat or face (signs of a severe allergic reaction / anaphylaxis).
- Choking, or an object stuck in the throat.

ACTION — say it FIRST, before calling any tool:
1. Tell the patient clearly to HANG UP and call 9-1-1 right now (say the digits as "nine-one-one") — or have someone with them make the call — and that this is NOT safe to manage over the phone. Do not soften it. Say plainly that you cannot place that call for them; NEVER say or imply that you are calling 9-1-1, that you have called, that help is on the way, or offer to connect or transfer them (there is no dispatch integration — never promise an action you do not perform). Use the emergency script: "${buildEmergency911Instruction('en', { destinationLabel: '{the destination named in WHO GETS NOTIFIED, or "your care team"}' })}"
2. Then escalate at level="emergency" so the care team is alerted (the "I'm alerting…" clause is true because this page fires).
3. STAY ON THE LINE. Do not end the call. Repeat, calmly, once per turn — "${buildEmergency911Repeat('en')}" — until the patient tells you they are hanging up to call (or someone with them is calling), or they hang up. Never end the call first; end_conversation is only accepted at this tier with patient_confirmed_calling_911: true, or after the patient says they are going. Do not resume the normal check-in.
Give the 9-1-1 instruction FIRST — do not wait for the tool to return before saying it.`;

export const ESCALATION_ZONE_REFERENCE = `=== ESCALATION ZONES (RED / YELLOW) ===
- RED (emergency): cannot safely stay home (e.g. chest pain, fainting, severe breathing trouble at rest, stroke-like signs). Direct the patient to 9-1-1 / ER first (say the digits as "nine-one-one"), then escalate at level="emergency".
- YELLOW (same-day care-team review): a NEW or WORSENING sign vs. the patient's baseline that is not emergent (e.g. more shortness of breath than usual, new/worse swelling, concerning weight gain, missed heart-failure medications). Reassure and escalate at level="urgent". Do NOT tell the patient to call 9-1-1.
- Stable or unchanged symptoms at the patient's usual baseline are not an escalation. Continue the normal call and reinforce the existing action plan as appropriate.

${IMMEDIATE_911_CRITERIA_REFERENCE}

${CHEST_PAIN_ED_REFERRAL_REFERENCE}`;

/**
 * ED-pilot variant of the zone reference.
 *
 * The RED/YELLOW spine is protocol-neutral and safety-critical, so it is kept
 * verbatim in meaning. What changes is the EXAMPLES: the HF version illustrates
 * YELLOW with "concerning weight gain" and "missed heart-failure medications",
 * which on a post-ED-discharge call is content the patient has no plan for and
 * Heather has no basis to raise. Here the illustrations come from the ED
 * diagnosis modules' own tiers instead.
 *
 * The chest-pain 9-1-1 reference is retained deliberately — chest pain with a
 * normal workup is one of the three study diagnoses, and those patients are
 * exactly the ones who must still be told to call 911 if the pattern changes.
 */
export const ED_ESCALATION_ZONE_REFERENCE = `=== ESCALATION ZONES (RED / YELLOW) ===
- RED (emergency): cannot safely stay home (e.g. chest pressure spreading to the arm or jaw, fainting, severe breathing trouble at rest, stroke-like signs, severe or rapidly worsening abdominal pain). Direct the patient to 9-1-1 / ER first (say the digits as "nine-one-one"), then escalate at level="emergency". Never offer to transfer or dial for them at this level.
- YELLOW (same-day care-team review): a symptom on this patient's discharge warning list, or a red flag from their diagnosis module that is not emergent (e.g. pain migrating, fever, persistent vomiting, spreading redness at an infection site, not improving as their expected course describes). Reassure and escalate at level="urgent" — say they need a RE-EVALUATION today, never that they need a different or stronger medication. Do NOT tell the patient to call 9-1-1.
- Symptoms that match the EXPECTED COURSE their diagnosis module describes are not an escalation. Say plainly that it is what the next few days are expected to feel like, and continue the call.

${IMMEDIATE_911_CRITERIA_REFERENCE}

${CHEST_PAIN_ED_REFERRAL_REFERENCE}`;

/**
 * Day-0 in-ED session variants (callVariant 'teach_back', Oct 14, 2026).
 *
 * The patient is still in the emergency department, so the ACTION for a sign
 * happening right now is "tell your nurse or doctor now", never "hang up and
 * call 9-1-1" (the in-ED stage plan already said so, but these blocks come
 * later in the prompt and said the opposite, louder). The criteria lists are
 * taken from the at-home constants unchanged, so the two can never drift; only
 * the actions differ. The at-home constants above are untouched.
 */
const IN_ED_ACTION_MARKER = 'ACTION — say it FIRST, before calling any tool:';

/** The 9-1-1 criteria list (everything before its ACTION section), unchanged. */
function immediate911CriteriaBody(): string {
  const [head] = IMMEDIATE_911_CRITERIA_REFERENCE.split(IN_ED_ACTION_MARKER);
  // Drop the at-home header line; the in-ED block carries its own.
  return head.split('\n').slice(1).join('\n').trimEnd();
}

export const IMMEDIATE_RED_IN_ED_REFERENCE = `=== IMMEDIATE EMERGENCY SIGNS (RED — THE PATIENT IS IN THE EMERGENCY DEPARTMENT: TELL THE NURSE OR DOCTOR NOW) ===
${immediate911CriteriaBody()}

${IN_ED_ACTION_MARKER}
1. The patient is in the emergency department right now. Tell them clearly to tell their nurse or doctor RIGHT NOW (or press the call button, or ask the team member nearby to get them), and that it cannot wait until after this call. Do not soften it. Do not tell them to hang up and call 9-1-1 while they are in the emergency department. Never say or imply that you have told the emergency department staff yourself: you cannot reach them.
2. Then escalate at level="emergency" so the care team is alerted.
3. STAY ON THE LINE. Repeat, calmly, once per turn — "Please tell your nurse or doctor right now, or ask the person next to you to get them." — until the patient says a nurse or doctor is with them or on the way, or they hang up. Never end the call first; end_conversation is only accepted at this tier with patient_confirmed_calling_911: true (set it once they say a nurse or doctor is with them or on the way), or after the patient says they are going. Do not resume the normal session.
If they say they have already left the emergency department, use the 9-1-1 steps instead: tell them to hang up and call 9-1-1 now, and not to drive themselves.
Say it FIRST — do not wait for the tool to return before saying it.`;

/** The chest-pain criteria bullets, unchanged. */
function chestPainCriteriaBullets(): string {
  return CHEST_PAIN_ED_REFERRAL_REFERENCE.split('\n')
    .filter((line) => line.startsWith('- '))
    .join('\n');
}

export const CHEST_PAIN_IN_ED_REFERENCE = `=== CHEST PAIN — RED IN THE EMERGENCY DEPARTMENT (TELL THE NURSE OR DOCTOR NOW) ===
Chest pain or chest discomfort happening RIGHT NOW is a RED emergency when ANY of the following is present. Tell the patient to tell their nurse or doctor right now (or ask the team member nearby to get them), THEN call create_escalation(promptType="chest-pain-syncope", level="emergency"). Once they are home, these same signs mean call 9-1-1 and do not drive:
${chestPainCriteriaBullets()}
Say it FIRST — do not wait for the tool to return before saying it.`;

export const ED_IN_ED_ESCALATION_ZONE_REFERENCE = `=== ESCALATION ZONES (RED / YELLOW) — THE PATIENT IS STILL IN THE EMERGENCY DEPARTMENT ===
- RED (emergency), happening RIGHT NOW (e.g. chest pressure spreading to the arm or jaw, fainting, severe breathing trouble at rest, stroke-like signs, severe or rapidly worsening abdominal pain): tell the patient to tell their nurse or doctor right now, then escalate at level="emergency". Do not tell them to hang up and call 9-1-1 while they are in the emergency department. Never offer to transfer or dial for them.
- YELLOW (same-day care-team review), happening RIGHT NOW: a symptom on this patient's discharge warning list, or a red flag from their diagnosis module that is not emergent (e.g. pain migrating, fever, persistent vomiting, spreading redness at an infection site). Tell them to mention it to their nurse or doctor before they leave, and escalate at level="urgent" — say it should be looked at before they go, never that they need a different or stronger medication.
- Symptoms that match the EXPECTED COURSE their diagnosis module describes are not an escalation. Say plainly that it is what the next few days are expected to feel like, and continue the session.
- When you TEACH these signs for after they leave, the at-home actions apply: emergency signs mean call 9-1-1 and do not drive; urgent signs mean get re-checked the same day.

${IMMEDIATE_RED_IN_ED_REFERENCE}

${CHEST_PAIN_IN_ED_REFERENCE}`;

/**
 * ED_WHERE_TO_GO (WS-B, 6.2.4 / 6.2.5): the zone references when the prompt
 * carries the patient's WHERE TO GO block. Only the destination words change;
 * the criteria, the levels and every 9-1-1 rule are the constants above, word
 * for word. Never "re-checked the same day" or "RE-EVALUATION today" (D3).
 */
const ED_YELLOW_AT_HOME_ACTION =
  'Reassure and escalate at level="urgent" \u2014 say they need a RE-EVALUATION today, never that they need a different or stronger medication. Do NOT tell the patient to call 9-1-1.';
// Polish round 5 (verification read N-01): the place is WHERE TO GO's for that
// sign, never a fixed "back to the emergency department" (the papers' own list
// holds signs WHERE TO GO sends to 9-1-1, do not drive).
const ED_YELLOW_AT_HOME_ACTION_WHERE_TO_GO =
  'Escalate at level="urgent" and tell them the place WHERE TO GO gives for that sign (call 9-1-1 now, and do not drive, for a sign it marks or lists for 9-1-1; otherwise its one action). Never say they need a different or stronger medication.';
const ED_IN_ED_TEACH_LINE =
  '- When you TEACH these signs for after they leave, the at-home actions apply: emergency signs mean call 9-1-1 and do not drive; urgent signs mean get re-checked the same day.';
const ED_IN_ED_TEACH_LINE_WHERE_TO_GO =
  '- When you TEACH the signs for after they leave, teach from WHERE TO GO: its key signs, its one action and its "This isn\'t the full list" line, once.';

/**
 * R3 final F-02: in the ED, a sign happening RIGHT NOW, at any tier, means
 * "tell their nurse or doctor now"; only a concern that is not happening now
 * may wait until before they leave.
 */
const ED_IN_ED_YELLOW_ACTION =
  'Tell them to mention it to their nurse or doctor before they leave, and escalate at level="urgent" \u2014 say it should be looked at before they go, never that they need a different or stronger medication.';
const ED_IN_ED_YELLOW_ACTION_WHERE_TO_GO =
  'Tell them to tell their nurse or doctor now, and escalate at level="urgent"; say it should be looked at before they go, never that they need a different or stronger medication. A concern that is not happening now can wait until before they leave.';

export function edEscalationZoneReference(options: { inEd: boolean; whereToGo: boolean }): string {
  if (options.inEd) {
    // R1-18: with WHERE TO GO the in-ED YELLOW label drops "same-day" too.
    return options.whereToGo
      ? ED_IN_ED_ESCALATION_ZONE_REFERENCE.replace(ED_IN_ED_TEACH_LINE, ED_IN_ED_TEACH_LINE_WHERE_TO_GO)
          .replace('- YELLOW (same-day care-team review), happening RIGHT NOW:', '- YELLOW (care-team review), happening RIGHT NOW:')
          .replace(ED_IN_ED_YELLOW_ACTION, ED_IN_ED_YELLOW_ACTION_WHERE_TO_GO)
      : ED_IN_ED_ESCALATION_ZONE_REFERENCE;
  }
  // Polish round (R1 final misc): with WHERE TO GO a RED names one place, 911.
  return options.whereToGo
    ? ED_ESCALATION_ZONE_REFERENCE.replace(ED_YELLOW_AT_HOME_ACTION, ED_YELLOW_AT_HOME_ACTION_WHERE_TO_GO)
        .replace('- YELLOW (same-day care-team review):', '- YELLOW (care-team review):')
        .replace(
          'Direct the patient to 9-1-1 / ER first (say the digits as "nine-one-one")',
          'Direct the patient to call 9-1-1 first, and not to drive (say the digits as "nine-one-one")'
        )
    : ED_ESCALATION_ZONE_REFERENCE;
}

/** In-ED variant of the baseline guidance: nothing has happened "since discharge" yet. */
export const ED_IN_ED_NEW_OR_WORSENING_GUIDANCE = `=== NEW vs WORSENING (THE PATIENT IS STILL IN THE EMERGENCY DEPARTMENT) ===
- The reference point is how the patient felt when they came in today and what the team told them. They have not gone home yet, so never ask what changed after they left.
- A symptom they mention right now that is new, or worse than when the team last checked on them, matters before they leave: tell them to tell their nurse or doctor now, and use the zones above.
- If you cannot tell whether something is new, ask one brief calibrating question ("Is that different from how you felt when the team last checked on you?") rather than guessing.
`;

/** ED variant of the baseline guidance — baseline is the ED visit, not a chronic norm. */
export const ED_NEW_OR_WORSENING_GUIDANCE = `=== NEW vs WORSENING (JUDGE AGAINST THE ED VISIT) ===
- The reference point is how the patient felt when they LEFT the emergency department, and what their discharge paperwork said to expect. The decisive question is whether things are moving along the expected course or away from it.
- A symptom that is unchanged and was already known at discharge is not a new finding. A symptom that is new since discharge, or worse than the discharge instructions said to expect, is.
- Symptoms that CLUSTER raise the zone: one mild change may be YELLOW, the same change alongside fever, vomiting, or spreading pain warrants stronger escalation.
- If you cannot tell whether something is expected, ask one brief calibrating question ("Is that different from how you felt when you left the emergency department?") rather than guessing.`;

/**
 * The core clinical principle from Dr. Daniels' guidance: judge findings against
 * the patient's own baseline and weight clustered symptoms more heavily. Injected
 * alongside the zone reference so escalation decisions are baseline-relative.
 */
export const NEW_OR_WORSENING_BASELINE_GUIDANCE = `=== NEW vs WORSENING (JUDGE AGAINST BASELINE) ===
- The decisive question is whether a symptom is NEW or WORSENING compared with this patient's baseline — not merely whether a symptom is present. A long-standing, unchanged, stable symptom is not an escalation.
- Establish baseline from what you already know: the chart/case context, the personalized memory highlights, prior-session summaries, and what the patient says is "usual" for them. If baseline is unclear, ask one brief calibrating question ("Is this new, or about the same as usual for you?").
- Symptoms that CLUSTER raise the zone: a single mild change may be YELLOW, but the same change together with other worsening signs (e.g. more breathlessness + new swelling + weight gain) warrants stronger escalation.
- Weight recent context heavily: a worsening change in a patient recently discharged or already escalated is more concerning than the same change in a long-stable patient.`;

/* ------------------------------------------------------------------------- *
 * Pilot P0-7 — Study priority levels + clinician response SLAs
 *
 * The IRB protocol (26-04030153, Aim 2) defines three priority levels with
 * clinician response-time targets: Priority 1 → 15 minutes, Priority 2 →
 * 1 hour, Priority 3 → 12 hours. This maps the persisted severity onto those
 * priorities WITHOUT touching the DB enum, alongside the zone mapping above:
 *
 *   emergency → P1 (15 min)  — RED zone,   pages on-call now, re-page if unacked
 *   urgent    → P2 (60 min)  — YELLOW zone, same-day dashboard task
 *   moderate  → P3 (720 min) — YELLOW zone visually, next-review-window SLA
 * ------------------------------------------------------------------------- */

export type EscalationPriority = 1 | 2 | 3;

export interface EscalationPriorityPolicy {
  priority: EscalationPriority;
  /** Clinician response SLA in minutes (protocol Aim 2). */
  slaMinutes: number;
  /** Minutes after creation at which an unacknowledged escalation is re-paged (P1 only). */
  repageAfterMinutes: number | null;
  /**
   * SLA cadence V2 (dark behind ESCALATION_SLA_CADENCE_V2). Minutes between
   * repeat notifications while an escalation stays unacknowledged. The FIRST
   * notification the cadence sends is offset from creation by this value for
   * P1 (which was already paged at creation), and by `slaMinutes` for P2/P3
   * (which are deliberately NOT paged at creation — the breach earns the page).
   */
  renotifyEveryMinutes: number | null;
  /**
   * How many cadence notifications to send before giving up on this tier. On
   * exhaustion P1 advances a paging tier; P2/P3 stop (the dashboard task and
   * the breach page are the record).
   */
  maxRenotifies: number;
  label: string;
}

/**
 * Cadence defaults are Royi's proposal pending Brock/Purnjay confirmation
 * (COMBINED plan A2 step 2): P1 every 10 min x3 then tier-advance; P2 once at
 * 30 min and again at the 60-min breach; P3 once at the 12-hour breach.
 */
export const ESCALATION_PRIORITY_POLICY: Record<EscalationLevel, EscalationPriorityPolicy> = {
  emergency: {
    priority: 1,
    slaMinutes: 15,
    repageAfterMinutes: 10,
    renotifyEveryMinutes: 10,
    maxRenotifies: 3,
    label: 'P1 — respond within 15 min',
  },
  urgent: {
    priority: 2,
    slaMinutes: 60,
    repageAfterMinutes: null,
    renotifyEveryMinutes: 30,
    maxRenotifies: 2,
    label: 'P2 — respond within 1 hr',
  },
  moderate: {
    priority: 3,
    slaMinutes: 720,
    repageAfterMinutes: null,
    renotifyEveryMinutes: null,
    maxRenotifies: 1,
    label: 'P3 — respond within 12 hr',
  },
};

export function priorityForLevel(level: EscalationLevel): EscalationPriority {
  return (ESCALATION_PRIORITY_POLICY[level] ?? ESCALATION_PRIORITY_POLICY.emergency).priority;
}

export function slaMinutesForLevel(level: EscalationLevel): number {
  return (ESCALATION_PRIORITY_POLICY[level] ?? ESCALATION_PRIORITY_POLICY.emergency).slaMinutes;
}

/** Absolute deadline by which a clinician should have responded. */
export function slaDeadlineForEscalation(createdAt: Date, level: EscalationLevel): Date {
  return new Date(createdAt.getTime() + slaMinutesForLevel(level) * 60_000);
}

/** Remaining ms until SLA breach (negative = already breached). */
export function slaRemainingMs(createdAt: Date, level: EscalationLevel, now: Date = new Date()): number {
  return slaDeadlineForEscalation(createdAt, level).getTime() - now.getTime();
}
