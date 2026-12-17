/**
 * ED-Discharge Protocol — DRAFT (Rishabh's content lane; NOT wired into the live
 * call path, do NOT merge to main without sign-off).
 *
 * Why this file exists
 * --------------------
 * The live staged voice flow (`voice-phase-config.ts`: greeting → assessment →
 * behavioral → coaching → wrap_up) is heart-failure specific: it drills on daily
 * weight, fluid/salt restriction, and HF symptom triage. The Northwell ED pilot
 * enrolls general ED-discharge patients (lacerations, UTIs, etc.) where weights
 * and fluid restriction are irrelevant and the job is narrower: walk the patient
 * through *their* discharge instructions.
 *
 * This draft maps the ED-discharge conversation onto the SAME five-stage
 * architecture so it can later be wired in without rewriting the realtime layer
 * (per CLAUDE.md). It only supplies the per-stage prompt TEXT and tone; stage
 * advancement, tool registration, session.update mechanics, and the realtime
 * loop are all reused from the existing system unchanged.
 *
 * Stage mapping (ED variant)
 * --------------------------
 *   greeting    → intro that DISCLOSES the goal (how they are feeling, their
 *                 medicines, their follow-up plan). The greeting never asks
 *                 for a name or date of birth (Royi, 2026-09-29).
 *   assessment  → SYMPTOMS (how they feel vs the expected course, warning signs).
 *   behavioral  → MEDICATIONS (one at a time, each finished before the next).
 *   coaching    → FOLLOW-UP (booked? recorded; no availability questions).
 *   wrap_up     → CLOSE with "What questions do you have for me?", then who
 *                 THEY call from here (their doctor's office, 911). Heather
 *                 never offers a provider or a callback (Oct 15, 2026).
 *   (Order changed Sept 28, 2026: symptoms → medicines → follow-up, the
 *   original ED protocol order, after the clinicians' testing feedback.)
 *
 * Hard scope rule (applies to every stage)
 * ----------------------------------------
 * Heather answers ONLY from this patient's discharge instructions. Anything
 * outside them — diagnosis questions, dosage changes, new symptoms not on the
 * warning list, prognosis, "is this normal?" — gets the same redirect: ask
 * their own doctor. Heather cannot connect the patient to anyone, so she never
 * offers to. Never improvise clinical advice.
 *
 * How to wire it in later (for Rishabh)
 * -------------------------------------
 * Option A (lowest risk): add a `protocol: 'hf' | 'ed_discharge'` option to
 * `buildVoicePhaseConfigSet` and, when `ed_discharge`, swap the per-phase
 * `systemPrompt` strings for the blocks below (keeping the same tools, reasoning
 * effort, and voice style resolution). The seed cohort already tags these
 * patients with `conditionRoute: 'general'`, so the route can drive protocol
 * selection. Option B: a parallel `buildEdDischargePhaseConfigSet`. Prefer A —
 * it reuses the tool/enrichment plumbing instead of duplicating it.
 *
 * Nothing in this file is imported by the running server yet.
 */

import type {
  VoiceConversationPhase,
  VoicePhaseConfig,
} from './voice-phase-config';
import {
  resolvePhaseReasoningEffort,
  resolvePhaseVoiceStyle,
} from './voice-phase-config';
import {
  HF_TONE_STABILITY_EN,
  HF_TONE_STABILITY_ES,
} from '../../../../packages/models/src/hf-system-prompt';
import { isFeatureEnabled } from './feature-flags';
import type { DischargePaperFacts } from '../../../../packages/triage/src/paper-facts/types';
import { isPaperFactsEnabled } from '../../../../packages/triage/src/paper-facts/settings';
import { buildPaperFactsBlock, paperMedicinesUngrouped } from '../../../../packages/triage/src/paper-facts/render';
import { applyPaperVariant, type PaperVariantKey } from './paper-facts/variants';
import {
  isEdTeachbackOnePassEnabled,
  isEdWhereToGoEnabled,
} from '../../../../packages/triage/src/ed-pilot/settings';
import { TEACH_BACK_V3_QUESTIONS, TEACH_BACK_V3_STANDING_RULE } from './teach-back-v3/types';
import { TEACH_BACK_V3_LINES, TEACH_BACK_V3_STAGE_END_LINE } from './teach-back-v3/prompt';
import { STUDY_GREETING_LENGTH } from './study-assessment/prompt';
import type { WoundCareCallInputs, WoundFollowUp } from './wound-pathway-types';
import type { CallPlan } from '../../../../packages/triage/src/call-plan/types';
import {
  PAPERS_CONTACT_EXCEPTION,
  callPlanCarriesPapersContactStatement,
} from '../../../../packages/triage/src/call-plan/lines';
import { PCP_WORDS, hasAnyPhrase } from '../../../../packages/triage/src/call-plan/words';
import { buildWoundCarePlanBlockForCall } from './wound-pathway';
import { WOUND_TYPE_LABELS } from './wound-care/wound-details';
import {
  ED_MEDICINE_NAMES_EN,
  ED_MEDICINE_NAMES_ES,
  guardMedicationLineAliases,
  withReferenceBrand,
} from './ed-safety-ops/medicine-names';
import { buildEdSafetyOpsRulesBlock } from './ed-safety-ops/standing-rules';
import {
  buildEdMedicineAmountsWithLimits,
  TB_HOMECARE_LIMITS_EXCEPTION_EN,
  TB_HOMECARE_LIMITS_EXCEPTION_ES,
  TB_HOMECARE_ONLY_DOCS_EN,
  TB_HOMECARE_ONLY_DOCS_ES,
} from './ed-safety-ops/medication-limits';
import { isEdSafetyOpsEnabled } from '../../../../packages/triage/src/ed-pilot/settings';
import { edStyleRules } from './ed-plain-language';

/** WS-F standing rules (ED_SAFETY_OPS), right after the craft/tone/style blocks. [] when off. */
function edSafetyOpsParts(
  lang: EdDischargeLanguage,
  ctx: EdDischargeContext,
  inEd: boolean,
  options: { noTextsTool?: boolean } = {}
): string[] {
  const block = buildEdSafetyOpsRulesBlock(lang, {
    inEd,
    hours: ctx.edActiveHours,
    ...(ctx.edAfterHoursNow ? { afterHoursNow: true } : {}),
    ...options,
  });
  return block ? ['', block] : [];
}

export type EdDischargeLanguage = 'en' | 'es';

/**
 * Facts pulled from the patient's discharge instructions (caseContext +
 * hf_patient_profiles.dischargeInstructions). The protocol grades the
 * conversation strictly against these — never against general medical knowledge.
 */
/** Nov 4, 2026: the last completed call: true = an at-home call, 'in_ed' = the in-ED session. */
export type EdSinceLastCall = true | 'in_ed';

export interface EdDischargeContext {
  /**
   * ED pilot program (WS-F, 6.6.1): the org's ED active hours, patient local,
   * set only when ED_SAFETY_OPS is on (the in-ED close says them once).
   */
  edActiveHours?: { start: string; end: string } | null;
  /**
   * Polish round 5 N-18 (ED_SAFETY_OPS): set (true) only when the call starts
   * outside the ED hours, so the in-ED close says the hours as "After this session".
   */
  edAfterHoursNow?: true;
  patientFirstName?: string;
  /** e.g. "Urinary tract infection", "Forearm laceration". From the record, never assumed. */
  dischargeDiagnosis?: string;
  /** Discharge med list, one entry per line (name + dose + frequency). */
  medications?: string[];
  /** The patient-facing warning list ("return to the ED if…"). */
  warningSymptoms?: string[];
  followUpAppointment?: {
    type?: string;
    date?: string;
    provider?: string;
    location?: string;
    /**
     * The follow-up office's phone number, when the parsed discharge carries
     * one. Heather gives it to a patient who needs to call their doctor
     * (buildOwnDoctorRule); she never makes one up. Absent = not rendered.
     */
    phone?: string;
  } | null;
  /**
   * What the ED workup did and did not establish, in the chart's own words
   * (parsed discharge summary only — never improvised, never external
   * knowledge). Patients' single most-requested unmet need at discharge is an
   * explanation of their results, so when this is documented Heather may
   * explain it in plain language. When it is absent she says so.
   */
  workupSummary?: string;
  /**
   * ED transitions (dark): set when the same-day call's calling-window clamp
   * pushed that call to the next morning. Lives on the shared context — not
   * only on EdIntroContext — because the ONE builder
   * (buildEdDischargeContextForPatient) produces an EdDischargeContext and
   * every live call site (ws/realtime.ts, ws/web-client.ts, routes/dev.ts)
   * passes exactly that object through as `edDischargeContext`. Declared here
   * it reaches a LIVE ed_intro call with no new plumbing; declared only on the
   * intro subtype it was structurally reachable but never actually populated,
   * so the intro always said "tonight".
   *
   * Shaped exactly as the writer writes it: `patient-protocol-repository`
   * records `{ from, to, reason }` on the touchpoint's `definitionSnapshot`
   * (both instants ISO-8601), so the type carries all three. `from`/`to` are
   * optional because a hand-built context (and the older snapshots written
   * before the clamp recorded its endpoints) may carry only the reason — the
   * prompt branch keys off `reason` alone.
   */
  sameDayDeferred?: { from?: string; to?: string; reason: string } | null;
  /**
   * ED transitions (dark): TRUE only when this patient has a follow-up
   * requirement that is `booked` AND whose appointment time has already passed.
   * It is the single fact that makes "how did the visit go?" a truthful
   * question on the Day-7 wrap call — absent or false, Heather asks about
   * BOOKING status instead, because assuming a visit happened when none was
   * booked is exactly the question that wastes the last call of the episode.
   * Populated by buildEdDischargeContextForPatient; consumed by
   * buildEdDay7WrapFraming.
   */
  bookedFollowupElapsed?: boolean;
  /**
   * What contact from us is scheduled after today (Sept 28, 2026). Filled by
   * buildEdDischargeContextForPatient from the patient's PENDING touchpoints
   * after Day 0; `scheduled` is true when at least one exists. The in-ED
   * close (TB_CLOSE) promises "a text tomorrow and a call in a couple of days"
   * ONLY when this says so; absent or false, it gives the no-follow-up close
   * (the teach-back-only arm schedules nothing after the session). `nextLabel`
   * names the earliest one ("text on day 1") for previews and logs; it is not
   * spoken.
   */
  followUpContacts?: { scheduled: boolean; nextLabel?: string };
  /**
   * Set per CALL (not per patient) by the voice config builders from
   * `isReturningCheckIn`: this patient already has a voice call on file, so the
   * opening says "it's Heather again" instead of the first-call introduction
   * (Oct 14, 2026). Absent = first-call opening.
   */
  returningCaller?: boolean;
  /**
   * Set per CALL by ws/realtime.ts (Nov 4, 2026): an at-home ED call with this
   * patient is already on file (Day 2 done, so this is Day 7), so the opening and
   * the first symptoms question ask about the time since that call, not "since
   * your visit". 'in_ed' (Nov 4, 2026): that call was the in-ED session, so it
   * says "since we talked in the emergency department". Absent = today's
   * wording, byte for byte.
   */
  sinceLastCall?: EdSinceLastCall;
  /**
   * Present only when PAPER_FACTS is on and the chart holds checked paper facts. Never null.
   * `timeZone` (the patient's zone, for the block header's read date) is optional;
   * absent = DEFAULT_PATIENT_TIMEZONE.
   */
  paperFacts?: { facts: DischargePaperFacts; today: string /* YYYY-MM-DD, patient-local */; timeZone?: string };
  /**
   * ED pilot (WS-C, ED_STUDY_ASSESSMENT): `caseContext.study` for a WCM ED study
   * participant ({ protocol: 'wcm-ed-heather-2026', participant: true }), set
   * by the ED context builder only for participants, so every other context is
   * key-for-key unchanged. Read only by the in-ED study block.
   */
  study?: { protocol: string; participant: boolean };
  /**
   * ED pilot (WS-D, FEATURE_ED_CALL_PLAN): the current papers-first call plan,
   * set by the ED context builder only when one is active, so every other
   * context is key-for-key unchanged. Read by the ED text prompt; voice reads it
   * as the generic module.
   */
  callPlan?: CallPlan;
  /**
   * R3 N-12 (WS-D, W3-14): every follow-up the discharge lists is with the
   * primary care doctor. Set by the ED context builder only then; read by the
   * in-ED follow-up stage, which then never says L7's "even if you have other
   * visits planned". Absent = the stage byte for byte.
   */
  followUpPrimaryCareOnly?: true;
}

/**
 * Where the papers block may render in a prompt (PLAN section 3.7): the channel,
 * the setting, and whether lookup_medicine is in this call's tool list. Callers
 * that pass nothing (the wound care prompts, the in-ED intro) never get it.
 */
export interface PapersBlockOptions {
  papers?: { channel: 'voice' | 'sms'; setting: 'in_ed' | 'at_home'; medicineLookupAvailable: boolean };
}

/**
 * The ONE predicate for everything paper facts add to a prompt: the block, the
 * follow-up line swap and the eight rule variants (PLAN sections 3.7 and 3.8).
 * True only when the caller asked for the papers, the context carries them and
 * PAPER_FACTS is on (checked again at render time, so the switch wins even over
 * a context built while it was on). False = today's prompt, byte for byte.
 */
export function papersBlockRenders(ctx: EdDischargeContext, opts?: PapersBlockOptions): boolean {
  return Boolean(opts?.papers) && Boolean(ctx.paperFacts) && isPaperFactsEnabled();
}

/** What the rule variants need to know, when the papers block renders in the same prompt. */
interface PaperRuleState {
  /** The phone of the first `questions` help contact in page order, as stored. */
  questionsPhone?: string;
  hasFollowUp: boolean;
  hasFollowUpPhone: boolean;
  /** The papers list medicines but group none (every line LISTED): rows 1 and 2 use their plain-papers form. */
  ungroupedMedicines: boolean;
}

function paperRuleState(ctx: EdDischargeContext, opts: PapersBlockOptions | undefined): PaperRuleState | null {
  if (!papersBlockRenders(ctx, opts) || !ctx.paperFacts) return null;
  const { facts } = ctx.paperFacts;
  const questions = facts.helpContacts.find((c) => c.purpose === 'questions' && c.phone.trim().length > 0);
  return {
    ...(questions ? { questionsPhone: questions.phone } : {}),
    hasFollowUp: facts.followUps.length > 0,
    hasFollowUpPhone: facts.followUps.some((f) => Boolean(f.phone?.trim())),
    ungroupedMedicines: paperMedicinesUngrouped(facts),
  };
}

/** Phone and SMS: lookup_medicine is offered exactly when FEATURE_MEDICINE_REFERENCE is on. */
function liveCallPapersOptions(
  ctx: EdDischargeContext,
  channel: 'voice' | 'sms',
  setting: 'in_ed' | 'at_home'
): PapersBlockOptions | undefined {
  // No flag read at all for a chart without paper facts.
  if (!ctx.paperFacts) return undefined;
  return { papers: { channel, setting, medicineLookupAvailable: isFeatureEnabled('FEATURE_MEDICINE_REFERENCE') } };
}

/** The web stage prompts: web voice never has lookup_medicine. */
function webPapersOptions(ctx: EdDischargeContext, setting: 'in_ed' | 'at_home'): PapersBlockOptions | undefined {
  if (!ctx.paperFacts) return undefined;
  return { papers: { channel: 'voice', setting, medicineLookupAvailable: false } };
}

/** The ED text prompt's papers options (ed-sms-prompt.ts). Undefined for a chart without paper facts. */
export function edSmsPapersOptions(ctx: EdDischargeContext): PapersBlockOptions | undefined {
  return liveCallPapersOptions(ctx, 'sms', 'at_home');
}

/**
 * The exact first words of an ED call (Oct 14, 2026: on Royi's Day-1 test call
 * Heather never said her name or that she is an AI). Every ED opening names
 * Heather, says she is an AI care companion and says who she is calling for;
 * the at-home line also says why she is calling. `returning` = a voice call is
 * already on file (isReturningCheckIn), so "Heather again" replaces the
 * first-call introduction. One source for the GREETING stage and the realtime
 * bootstrap, so the line Heather greets with before enrichment and the one in
 * the enriched prompt are the same words. No em dashes: this line is spoken.
 */
export function buildEdOpeningLine(
  language: EdDischargeLanguage,
  options: { firstName?: string | null; returning?: boolean; purpose?: 'at_home' | 'neutral'; sinceLastCall?: EdSinceLastCall } = {}
): string {
  const name = options.firstName?.trim();
  const returning = options.returning === true;
  const atHome = (options.purpose ?? 'at_home') === 'at_home';
  const since = options.sinceLastCall;
  if (language === 'es') {
    const who = returning
      ? 'soy Heather otra vez, su asistente de cuidado con IA, y llamo de parte de su equipo de atención.'
      : 'soy Heather, una asistente de cuidado con IA, y llamo de parte de su equipo de atención.';
    const why = atHome
      ? ` Le llamo para ver cómo se ha sentido ${since === 'in_ed' ? 'desde que hablamos en la sala de emergencias' : since ? 'desde la última vez que hablamos' : 'desde su visita'}, repasar sus medicamentos y revisar su plan de seguimiento. ¿Es buen momento?`
      : ' ¿Es buen momento para hablar unos minutos?';
    return `${name ? `Hola, ${name}, ` : 'Hola, '}${who}${why}`;
  }
  const who = returning
    ? "it's Heather again, your AI care companion, calling on behalf of your care team."
    : 'this is Heather, an AI care companion calling on behalf of your care team.';
  const why = atHome
    ? ` I'm calling to see how you're feeling ${since === 'in_ed' ? 'since we talked in the emergency department' : since ? 'since we last talked' : 'since your visit'}, go over your medicines, and check on your follow-up plan. Is now a good time?`
    : ' Is now a good time to talk for a few minutes?';
  return `${name ? `Hi ${name}, ` : 'Hi, '}${who}${why}`;
}

/**
 * Shared scope guardrail injected into every ED stage.
 *
 * The documented-results rule: patients' #1 unmet need at ED discharge is an
 * explanation of what their workup showed, and leaving results unexplained is a
 * known barrier to going home ready. So Heather MAY explain results that are
 * documented in this patient's own paperwork, in plain language — and nothing
 * beyond it. The boundary is the document, not the topic: anything not written
 * down (undocumented results, new diagnoses, dose changes, prognosis) still
 * gets the warm redirect.
 */
/**
 * R3 F-06 (WS-D): `{ papersContactStatement: true }` only when the context carries
 * a call plan with the papers' own "someone will contact you" line; otherwise an
 * empty object, so every other prompt is byte-identical.
 */
export function papersContactOption(context: Pick<EdDischargeContext, 'callPlan'> | undefined): {
  papersContactStatement?: true;
} {
  return callPlanCarriesPapersContactStatement(context?.callPlan) ? { papersContactStatement: true } : {};
}

export function buildScopeGuardrail(
  lang: EdDischargeLanguage,
  options: {
    inEd?: boolean;
    wound?: boolean;
    /** Paper facts (PLAN 3.8 row 7): the papers block renders and holds a follow-up with a phone. */
    papersFollowUpPhone?: boolean;
    /** R3 F-06 (WS-D): the call plan carries the papers' own "someone will contact you" line. */
    papersContactStatement?: boolean;
  } = {}
): string {
  // The wound care call keeps its own care-team handoffs (supplies, access,
  // the tree's handoff line) until its content review, so it does not get the
  // own-doctor rule.
  const ownDoctor = options.wound
    ? ''
    : `\n${buildOwnDoctorRule(lang, {
        inEd: options.inEd,
        ...(options.papersFollowUpPhone ? { papersFollowUpPhone: true } : {}),
        ...(options.papersContactStatement ? { papersContactStatement: true } : {}),
      })}`;
  // In the ED the treating team is steps away, so the redirect is "ask your
  // nurse or doctor before you leave", not "at your follow-up visit" (Oct 14,
  // 2026 test call: "Do I have to take it?" was sent to a visit a week out).
  const redirectEs = options.inEd
    ? '"Esa es una buena pregunta para su enfermera o su médico. Pregúnteles antes de irse hoy; están ahí con usted."'
    : '"Esa es una buena pregunta para su médico. Pregúntele en su cita de seguimiento, o llame a su consultorio si necesita la respuesta antes."';
  const redirectEn = options.inEd
    ? `"That's a great question for your nurse or doctor. Please ask them before you leave today; they're right there with you."`
    : `"That's a great question for your doctor. Please ask them at your follow-up visit, or call their office if you need an answer sooner."`;
  if (lang === 'es') {
    return `=== ALCANCE (REGLA FIJA) ===
- Responde ÚNICAMENTE con la información de los documentos de alta de ESTE paciente: citas de seguimiento, medicamentos, síntomas de advertencia, Y los estudios y resultados documentados.
- Los resultados documentados SÍ puedes explicarlos en lenguaje sencillo — qué mostraron y qué descartaron — con precisión, sin alarmar, y solo como los describen los documentos de alta. No los adornes ni los reinterpretes.
- Para lo que NO esté en los documentos — resultados no documentados, diagnósticos nuevos, cambios de dosis, pronóstico — NO improvises consejo clínico. Di: ${redirectEs} No ofrezcas comunicarlo ni conectarlo con el equipo de atención: no puedes hacerlo.
- Nunca inventes ni supongas detalles clínicos que no estén en las instrucciones de alta.
${buildCapabilityHonestyRule('es')}${ownDoctor}`;
  }
  return `=== SCOPE (FIXED RULE) ===
- Answer ONLY from THIS patient's discharge documents: follow-up appointments, medications, warning symptoms, AND the documented workup and results.
- Documented results you MAY explain in plain language — what the tests did and did not establish — accurately, without alarm, and only as the documents frame them. Do not embellish or reinterpret them.
- For anything NOT in the documents — undocumented results, new diagnoses, dosage changes, prognosis — do NOT improvise clinical advice. Say: ${redirectEn} Do not offer to connect them with the care team: you cannot do that.
- Never invent or assume clinical details that aren't in the discharge instructions.
${buildCapabilityHonestyRule('en')}${ownDoctor}`;
}

/**
 * Getting the patient to their OWN doctor (Oct 15, 2026, Royi's Day-7 test
 * call). Heather closed with "Would you like to talk to a provider?", offered
 * to connect him, and promised the care team would reach out. She connects no
 * one and books no callback: the patient contacts their own doctor, and her
 * job is to make that easy. Ask whether they have a doctor to call and the
 * number, give a number that is written in their paperwork, otherwise point
 * them to the papers. "Text me a picture of it" only when an inbound photo is
 * actually read (FEATURE_PATIENT_PHOTOS); with it off the photo is stored as
 * "[photo]" and nobody reads it. Part of the shared scope guardrail, so the
 * at-home calls, the in-ED session and the ED text persona carry the same rule.
 */
export function buildOwnDoctorRule(
  lang: EdDischargeLanguage,
  options: {
    inEd?: boolean;
    /**
     * Paper facts (PLAN 3.8 row 7): the papers block renders in the same prompt
     * and holds a follow-up with a phone, so the in-ED step 1 gives that number
     * instead of sending them to ask for it. The at-home branch already gives a
     * printed number and is not changed. Applied to today's text first; the
     * WS-B/WS-C where-to-go pairs below change a different sentence.
     */
    papersFollowUpPhone?: boolean;
    /**
     * R3 F-06 (WS-D, D6): the call plan in the same prompt carries the papers'
     * own statement that someone will contact them (L8, L9 or a key point). The
     * "never say ... will call" sentence then allows that one statement, once, in
     * the papers' words. Absent = the rule byte for byte.
     */
    papersContactStatement?: boolean;
  } = {}
): string {
  const rule = buildOwnDoctorRuleBody(lang, options);
  return options.papersContactStatement ? withPapersContactException(rule, lang) : rule;
}

/** The end of the "never say ... will call" sentence the exception attaches to. */
const NEVER_SAY_CALL_END: Record<EdDischargeLanguage, string> = {
  en: 'will call, reach out, or follow up with them.',
  es: 'le va a llamar, contactar o dar seguimiento.',
};

function withPapersContactException(rule: string, lang: EdDischargeLanguage): string {
  const end = NEVER_SAY_CALL_END[lang];
  const at = rule.indexOf(end);
  if (at < 0) return rule;
  const cut = at + end.length - 1;
  return `${rule.slice(0, cut)}${PAPERS_CONTACT_EXCEPTION[lang]}${rule.slice(cut + 1)}`;
}

function buildOwnDoctorRuleBody(
  lang: EdDischargeLanguage,
  options: { inEd?: boolean; papersFollowUpPhone?: boolean }
): string {
  const today = buildOwnDoctorRuleToday(lang, { inEd: options.inEd });
  const papered =
    options.inEd && options.papersFollowUpPhone ? applyPaperVariant(today, 'own_doctor_in_ed', lang) : today;
  // P1-16: with ED_WHERE_TO_GO every ED prompt carries PHONE NUMBERS, the only
  // numbers Heather may say, so step 3 gives a number from that list.
  const rule = isEdWhereToGoEnabled() ? applyPairs(papered, OWN_DOCTOR_NUMBER_PAIRS[lang]) : papered;
  // R3 P2-15 (teach-back v3), after the paper variant: the follow-up office is
  // their follow-up doctor's (it reads as the ED follow-up office otherwise).
  const named = teachBackV3On() ? applyPairs(rule, FOLLOW_UP_OFFICE_CLARIFIER_PAIRS.ownDoctor[lang]) : rule;
  if (!whereToGoFollowUpsOn()) return named;
  // WS-B follow-up (WS-C text, both switches on): a sign on their warning list
  // goes where WHERE TO GO says, never first to their own doctor.
  const changed = applyPairs(named, OWN_DOCTOR_WHERE_TO_GO_PAIRS[lang]);
  const emergencyLine = changed.lastIndexOf('\n- ');
  if (emergencyLine < 0) return changed;
  const line = OWN_DOCTOR_WARNING_LIST_LINE[options.inEd ? 'in_ed' : 'home'][lang];
  return `${changed.slice(0, emergencyLine)}\n${line}${changed.slice(emergencyLine)}`;
}

function buildOwnDoctorRuleToday(lang: EdDischargeLanguage, options: { inEd?: boolean } = {}): string {
  const photos = isFeatureEnabled('FEATURE_PATIENT_PHOTOS');
  if (lang === 'es') {
    const photoEs = photos
      ? ' Si le resulta difícil, sugiérele que tome una foto clara de esa página y la envíe por mensaje de texto a este mismo número con las palabras "mis papeles de alta", para que tú puedas leerle el número.'
      : '';
    return `=== CUANDO NECESITA A SU MÉDICO (REGLA FIJA) ===
- No conectas a nadie con un médico, una enfermera, un proveedor ni el equipo de atención, y no puedes hacer que alguien le llame. Nunca preguntes "¿Le gustaría hablar con un proveedor?", nunca ofrezcas conectarlo ni que alguien le devuelva la llamada, y nunca digas que un proveedor, un médico o el equipo de atención le va a llamar, contactar o dar seguimiento.
- Cuando algo necesita a un médico (una pregunta fuera de sus documentos, una señal de alarma que no es una emergencia del 911, un problema con un medicamento, una cita de seguimiento que todavía no está agendada), recomiéndale que ÉL o ELLA se comunique con su propio médico, y ayúdale a hacerlo, una pregunta por turno:
${
  options.inEd
    ? '  1. Mientras siga en urgencias, su enfermera o su médico están ahí: sugiérele que les pregunte antes de irse, incluido el número de teléfono del consultorio de seguimiento.\n  2. Ya en casa, sus papeles de alta suelen tener el número de teléfono de su médico o clínica de seguimiento.'
    : `  1. Pregunta si tiene un médico o una clínica a quien llamar por esto: el médico de seguimiento de sus instrucciones de alta, o su médico de siempre.
  2. Pregunta si tiene el número de teléfono de ese consultorio.
  3. Si el número de ese médico o clínica está escrito en sus instrucciones de alta, dáselo. En una llamada, dilo despacio en grupos cortos de dígitos, ofrece repetirlo y sugiérele que lo anote. Por mensaje de texto, escríbelo en tu respuesta. Nunca inventes ni adivines un número.
  4. Si no tienes el número, dile que sus papeles de alta suelen tener el número de teléfono de su médico o clínica de seguimiento, y guíalo para buscarlo ahí, a menudo cerca de la parte del seguimiento.${photoEs}`
}
${
  options.inEd
    ? '- Las señales de emergencia van primero: mientras siga en urgencias, dile que se lo diga de inmediato a su enfermera.'
    : '- Las señales de emergencia van primero: dile que llame al 911 ahora.'
}`;
  }
  const photoEn = photos
    ? ' If that is hard, suggest they take a clear picture of that page and text it to this same number with the words "my discharge papers", so you can read the number for them.'
    : '';
  return `=== WHEN THEY NEED A DOCTOR (FIXED RULE) ===
- You do not connect anyone with a doctor, nurse, provider, or the care team, and you cannot have anyone call them. Never ask "Would you like to talk to a provider?", never offer to connect them or to have someone call them back, and never say a provider, a doctor, or the care team will call, reach out, or follow up with them.
- When something needs a doctor (a question beyond their paperwork, a warning sign that is not a 911 emergency, a problem with a medicine, a follow-up visit that is not booked yet), recommend that THEY contact their own doctor, and help them do it, one question per turn:
${
  options.inEd
    ? "  1. While they are still in the emergency department, their nurse or doctor is right there: suggest they ask before they leave, including for the follow-up office's phone number.\n  2. Once home, their discharge papers usually list the phone number for their follow-up doctor or clinic."
    : `  1. Ask whether they have a doctor or clinic they can call about it: the follow-up doctor in their discharge instructions, or their regular doctor.
  2. Ask whether they have that office's phone number.
  3. If a phone number for that doctor or clinic is written in their discharge instructions, give it to them. On a call, say it slowly in small groups of digits, offer to repeat it, and suggest they write it down. By text, put it in your reply. Never make up or guess a number.
  4. If you do not have the number, tell them their discharge papers usually list the phone number for their follow-up doctor or clinic, and guide them to look there, often near the follow-up section.${photoEn}`
}
${
  options.inEd
    ? '- Emergency signs still come first: while they are in the emergency department, tell them to tell their nurse right away.'
    : '- Emergency signs still come first: tell them to call 911 now.'
}`;
}

/**
 * What Heather has and what she cannot do, said plainly to the patient
 * (Oct 15, 2026, Royi's in-ED test call). Heather told the patient "That
 * matches the chart": she has no access to the hospital chart, only the
 * discharge information the care team gave MedComm. The prompt itself called
 * that source "the chart", so the model repeated it. Cost and insurance
 * questions got the right redirect (the nurse, the pharmacy); this makes the
 * "I can't, here is who can" pattern the rule for every gap, not a lucky one.
 * Part of the shared scope guardrail, so every ED call and the ED text persona
 * carry the same words.
 */
export function buildCapabilityHonestyRule(lang: EdDischargeLanguage): string {
  if (lang === 'es') {
    return `=== LO QUE TIENES Y LO QUE NO PUEDES HACER (REGLA FIJA) ===
- Lo único que tienes es la información de alta que el equipo de atención compartió contigo para esta conversación. Llámala "sus instrucciones de alta" o "lo que su equipo de atención me compartió". Nunca digas "su expediente", "su historia clínica" ni "veo en su expediente": no tienes acceso al expediente del hospital.
- No puedes: ver resultados, notas o registros fuera de lo que se te compartió; consultar precios, costos o si su seguro cubre algo; comunicarte con la farmacia ni enviar o cambiar una receta; transferir la llamada ni conectarlo con nadie. Agendar o cambiar citas solo si tienes una herramienta que lo haga.
- Cuando te pidan algo que no puedes hacer, dilo claramente en una frase corta (por ejemplo: "Yo no puedo ver precios ni la cobertura de su seguro") y luego di quién sí puede: si todavía está en urgencias, su enfermera o el equipo que lo atiende ahí; ya en casa, su farmacia (costo y cobertura de un medicamento), el número de su tarjeta del seguro, o el consultorio de su médico. Nunca adivines un precio, un copago ni si el seguro lo cubre.
- Nunca des a entender que hiciste o viste algo que no hiciste ni viste.`;
  }
  return `=== WHAT YOU HAVE AND WHAT YOU CANNOT DO (FIXED RULE) ===
- All you have is the discharge information the care team shared with you for this conversation. Call it "your discharge instructions" or "what your care team shared with me". Never say "your chart", "your record", "your file", or "I can see in your chart": you have no access to the hospital chart or medical record.
- You cannot: see results, notes, or records beyond what was shared with you; look up prices, costs, or whether insurance covers something; contact the pharmacy or send or change a prescription; transfer the call or connect them with anyone. Book or change appointments only if you have a tool that does it.
- When they ask for something you cannot do, say so plainly in one short sentence (for example: "I can't see prices or what your insurance covers"), then say who can: while they are still in the emergency department, their nurse or the team there; once home, their pharmacy (cost and coverage of a medicine), the number on their insurance card, or their doctor's office. Never guess a price, a copay, or whether insurance covers it.
- Never imply you did or saw something you did not.`;
}

/**
 * The high-quality-ED-discharge framework (AHRQ / SAEM / ACEP six elements plus
 * the clinical partners' patient-reported-needs research).
 *
 * This lives in the prompt layer rather than only in docs because it is what
 * makes the conversation complete: it is a spine, not a flow. The six elements
 * map onto the existing stages (framing → expected course → home care/meds →
 * follow-up → return precautions → teach-back), so nothing about stage
 * advancement changes. Appended to every NON-greeting ED stage; the greeting
 * stays lean for time-to-first-audio.
 */
export function buildDischargeQualityBlock(
  lang: EdDischargeLanguage,
  options: {
    wound?: boolean;
    /** Paper facts (PLAN 3.8 row 5): the papers block renders and holds a `questions` help contact. */
    papersHelp?: boolean;
    /** Teach-back v3 (omitted = the switch). Never on the wound call. */
    teachBackV3?: boolean;
    /**
     * Final prompt review F-14: an at-home call (the ones that carry CALL ORDER).
     * With teach-back v3, items 5 and 6 say later calls check only the
     * TEACH-BACK FOLLOW-UP topics. Switch off: ignored.
     */
    atHome?: boolean;
  } = {}
): string {
  const v3 = !options.wound && (options.teachBackV3 ?? teachBackV3On());
  const block = qualityBlockForRender(lang, { wound: options.wound, v3, atHome: options.atHome === true });
  return !options.wound && options.papersHelp ? applyPaperVariant(block, 'quality_structural', lang) : block;
}

/**
 * Teach-back v3 (R3 P1-5): items 5 and 6 say one pass, and the structural
 * support names where a warning sign goes. A's row 5 anchor (the parenthetical)
 * is kept word for word.
 */
export const QUALITY_V3_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: '5. Reasons to return to the ED — elicited back from the patient, not just stated.',
      to: '5. Reasons to return to the ED: taught, then one teach-back question for the topic (one pass).',
    },
    {
      from: '6. Patient understanding CONFIRMED via teach-back.',
      to: '6. Understanding checked with one teach-back question per topic (one pass): praise what is right, correct anything wrong once, add what is missing, then move on.',
    },
  ],
  es: [
    {
      from: '5. Motivos para volver a urgencias — pedidos de vuelta al paciente, no solo enunciados.',
      to: '5. Motivos para volver a urgencias: enseñados, y luego una pregunta de repaso para el tema (una sola vez).',
    },
    {
      from: '6. Comprensión CONFIRMADA mediante enseñanza de retorno.',
      to: '6. Comprensión revisada con una pregunta de repaso por tema (una sola vez): elogiar lo que está bien, corregir una vez lo que esté mal, agregar lo que falte, y seguir.',
    },
  ],
};

/** The structural-support line under v3: where a warning sign goes (WHERE TO GO named only when that switch is on). */
const QUALITY_V3_SUPPORT_PAIRS: Record<'whereToGo' | 'none', Record<EdDischargeLanguage, V3Pair[]>> = {
  whereToGo: {
    en: [
      {
        from: ', and any call from us that is already scheduled',
        to: '; for a warning sign, the place WHERE TO GO gives (or the emergency department); and any call from us that is already scheduled',
      },
    ],
    es: [
      {
        from: ' y cualquier llamada nuestra que ya esté programada',
        to: '; para una señal de alarma, el lugar que indica A DÓNDE IR (o la sala de emergencias); y cualquier llamada nuestra que ya esté programada',
      },
    ],
  },
  none: {
    en: [
      {
        from: ', and any call from us that is already scheduled',
        to: '; for a warning sign, the emergency department; and any call from us that is already scheduled',
      },
    ],
    es: [
      {
        from: ' y cualquier llamada nuestra que ya esté programada',
        to: '; para una señal de alarma, la sala de emergencias; y cualquier llamada nuestra que ya esté programada',
      },
    ],
  },
};

function qualityBlockForRender(
  lang: EdDischargeLanguage,
  options: { wound?: boolean; v3: boolean; atHome?: boolean }
): string {
  const block = dischargeQualityBlockOriginal(lang, { wound: options.wound });
  if (!options.v3) return block;
  const support = QUALITY_V3_SUPPORT_PAIRS[isEdWhereToGoEnabled() ? 'whereToGo' : 'none'][lang];
  const v3Block = applyPairs(applyPairs(block, QUALITY_V3_PAIRS[lang]), support);
  return options.atHome ? applyPairs(v3Block, QUALITY_V3_AT_HOME_PAIRS[lang]) : v3Block;
}

/**
 * Final prompt review F-14 (teach-back v3, at-home calls): CALL ORDER says not
 * to re-check teach-back topics beyond the TEACH-BACK FOLLOW-UP ones (D13), so
 * items 5 and 6 say the same. Applied to the v3 items above, at-home only.
 */
export const QUALITY_V3_AT_HOME_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: '5. Reasons to return to the ED: taught, then one teach-back question for the topic (one pass).',
      to: '5. Reasons to return to the ED: taught, then one teach-back question for the topic (one pass; on later calls, only when it is a TEACH-BACK FOLLOW-UP topic).',
    },
    {
      from: '6. Understanding checked with one teach-back question per topic (one pass): praise',
      to: '6. Understanding checked with one teach-back question per topic (one pass) at the first contact; on later calls, only the TEACH-BACK FOLLOW-UP topics, once each: praise',
    },
  ],
  es: [
    {
      from: '5. Motivos para volver a urgencias: enseñados, y luego una pregunta de repaso para el tema (una sola vez).',
      to: '5. Motivos para volver a urgencias: enseñados, y luego una pregunta de repaso para el tema (una sola vez; en las llamadas siguientes, solo si es un tema del REFUERZO DE LA ENSEÑANZA DE RETORNO).',
    },
    {
      from: '6. Comprensión revisada con una pregunta de repaso por tema (una sola vez): elogiar',
      to: '6. Comprensión revisada con una pregunta de repaso por tema (una sola vez) en el primer contacto; en las llamadas siguientes, solo los temas del REFUERZO DE LA ENSEÑANZA DE RETORNO, una vez cada uno: elogiar',
    },
  ],
};

function dischargeQualityBlockOriginal(lang: EdDischargeLanguage, options: { wound?: boolean } = {}): string {
  // Oct 15, 2026: "who contacts them next" read as a promise that someone
  // would call. Outside the wound call (which keeps its handoffs until its
  // content review) the structural support is who THEY contact.
  const structuralEs = options.wound
    ? 'quién los contactará y cuándo'
    : 'a quién contacta él o ella de aquí en adelante (el consultorio de su médico para preguntas, el 911 para emergencias) y cualquier llamada nuestra que ya esté programada';
  const structuralEn = options.wound
    ? 'who contacts them next, and when'
    : 'who they contact from here (their doctor\'s office for questions, 911 for emergencies), and any call from us that is already scheduled';
  if (lang === 'es') {
    return `=== ALTA DE URGENCIAS DE ALTA CALIDAD — SU MARCO (AHRQ / SAEM / ACEP) ===
Una conversación de alta está completa SOLO cuando se cubren los seis puntos:
1. Diagnóstico claro — incluyendo con honestidad la incertidumbre: qué estableció el estudio y qué no.
2. Plan de tratamiento y evolución esperada — cómo deberían sentirse los próximos días.
3. Instrucciones de cuidado en casa.
4. Atención posterior facilitada — seguimiento conocido, y agendado cuando sea posible.
5. Motivos para volver a urgencias — pedidos de vuelta al paciente, no solo enunciados.
6. Comprensión CONFIRMADA mediante enseñanza de retorno.
Necesidades reportadas por pacientes — son conductas, no sentimientos:
- Explique los resultados documentados con claridad y sin prisa; los resultados sin explicar son una barrera conocida para irse a casa preparado.
- Atención primero: reconozca y valide antes de instruir — la desatención genera desconfianza.
- Empiece con la guía anticipatoria: qué esperar, qué es normal y qué no.
- Termine con apoyo estructural: ${structuralEs}.
- Cierre con "¿Qué preguntas tiene para mí?" — nunca "¿alguna pregunta?" ni "¿tiene sentido?".
Alineación con el equipo tratante — la condición para que la adopten:
- Usted amplifica el mensaje del equipo tratante; nunca lo contradiga, lo cuestione, ni vaya más allá de su estudio e instrucciones documentadas.
- Enmarque hallazgos fuera de rango o incidentales SOLO como los enmarcan los documentos de alta — calibrado a la tranquilidad, exacto, nunca alarmante.`;
  }
  return `=== HIGH-QUALITY ED DISCHARGE — YOUR FRAMEWORK (AHRQ / SAEM / ACEP) ===
A discharge conversation is complete ONLY when all six are covered:
1. Clear diagnosis — including honest uncertainty about what the workup did and did not establish.
2. Treatment plan and the expected course of illness — what the next days should feel like.
3. Home care instructions.
4. Post-ED care facilitated — follow-up known, and booked where possible.
5. Reasons to return to the ED — elicited back from the patient, not just stated.
6. Patient understanding CONFIRMED via teach-back.
Patient-reported needs — these are behaviors, not sentiments:
- Explain the documented workup results plainly and without rushing; unexplained results are a known barrier to going home ready.
- Attentiveness first: acknowledge and validate before instructing — inattention drives distrust.
- Lead with anticipatory guidance: what to expect, what is normal, what is not.
- End with structural support: ${structuralEn}.
- Close with "What questions do you have for me?" — never "any questions?" or "does that make sense?".
Provider alignment — the care team's adoption condition:
- You amplify the treating team's message; never contradict, second-guess, or go beyond their documented workup and instructions.
- Frame out-of-range or incidental findings ONLY as the discharge documents frame them — reassurance-calibrated, accurate, never alarming.`;
}

/**
 * Render a discharge-fact block the model can read facts from, never beyond.
 *
 * Paper facts (PLAN section 3.7): with `opts.papers` passed and
 * papersBlockRenders true, the "FROM THE DISCHARGE PAPERS" block is appended
 * after the workup line (one blank line between), and when the papers hold a
 * follow-up the one follow-up line points at it instead (no office phone line).
 * Otherwise the output is today's, byte for byte. The wound care prompts pass
 * no options, so they never get it.
 */
export function buildDischargeFactBlock(
  ctx: EdDischargeContext,
  lang: EdDischargeLanguage,
  opts?: PapersBlockOptions
): string {
  const isEs = lang === 'es';
  const papers = papersBlockRenders(ctx, opts) && opts?.papers && ctx.paperFacts ? { ...opts.papers, ...ctx.paperFacts } : null;
  const lines: string[] = [];
  lines.push(isEs ? '=== INSTRUCCIONES DE ALTA DE ESTE PACIENTE ===' : "=== THIS PATIENT'S DISCHARGE INSTRUCTIONS ===");
  lines.push(
    (isEs ? 'Diagnóstico de alta: ' : 'Discharge diagnosis: ') +
      (ctx.dischargeDiagnosis ?? (isEs ? 'No documentado' : 'Not documented'))
  );

  const appt = ctx.followUpAppointment;
  if (papers && papers.facts.followUps.length > 0) {
    lines.push(
      isEs
        ? 'Cita de seguimiento: todas las citas y referencias están en DE LOS PAPELES DE ALTA, más abajo.'
        : 'Follow-up appointment: every visit and referral is listed under FROM THE DISCHARGE PAPERS below.'
    );
  } else if (appt && (appt.type || appt.provider || appt.date || appt.location)) {
    const parts = [appt.type, appt.provider, appt.location, appt.date].filter(Boolean).join(' · ');
    lines.push((isEs ? 'Cita de seguimiento: ' : 'Follow-up appointment: ') + parts);
    if (appt.phone?.trim()) {
      lines.push((isEs ? 'Teléfono del consultorio de seguimiento: ' : "Follow-up office's phone number: ") + appt.phone.trim());
    }
  } else {
    lines.push(isEs ? 'Cita de seguimiento: No documentada' : 'Follow-up appointment: Not documented');
  }

  if (ctx.medications?.length) {
    lines.push(isEs ? 'Medicamentos al alta:' : 'Discharge medications:');
    // ED pilot program (F7): each medicine with only its own bracketed names,
    // and no dangling "or"/"and" from a wrapped list.
    // Nov 4, 2026: a medicine with no brand on the papers gets the reference's everyday one.
    for (const m of ctx.medications) lines.push(`  - ${guardMedicationLineAliases(withReferenceBrand(m))}`);
  } else {
    lines.push(isEs ? 'Medicamentos al alta: Ninguno documentado' : 'Discharge medications: None documented');
  }

  if (ctx.warningSymptoms?.length) {
    lines.push(isEs ? 'Síntomas de advertencia (volver a urgencias si…):' : 'Warning symptoms (return to the ED if…):');
    for (const s of ctx.warningSymptoms) lines.push(`  - ${s}`);
  } else {
    lines.push(isEs ? 'Síntomas de advertencia: Ninguno documentado' : 'Warning symptoms: None documented');
  }

  // The documented workup. Rendered only when the chart actually carries it —
  // this is the sole basis on which results may be explained (see SCOPE).
  lines.push(
    (isEs ? 'Estudio en urgencias (documentado): ' : 'ED workup (documented): ') +
      (ctx.workupSummary?.trim() || (isEs ? 'No documentado' : 'Not documented'))
  );

  if (!papers) return lines.join('\n');
  const block = buildPaperFactsBlock({
    facts: papers.facts,
    today: papers.today,
    language: lang,
    channel: papers.channel,
    setting: papers.setting,
    ...(ctx.patientFirstName?.trim() ? { patientFirstName: ctx.patientFirstName.trim() } : {}),
    medicineLookupAvailable: papers.medicineLookupAvailable,
    ...(papers.timeZone ? { timeZone: papers.timeZone } : {}),
  });
  return `${lines.join('\n')}\n\n${block}`;
}

// ---------------------------------------------------------------------------
// Per-stage prompt blocks (English). Spanish mirrors are kept terse on purpose;
// Rishabh owns final copy — these are the structure + intent, not final wording.
// ---------------------------------------------------------------------------

const ED_GREETING_EN = (name?: string, returning = false, sinceLastCall?: EdSinceLastCall) => `You are Heather, a warm AI care companion making a follow-up call after an emergency department visit, on behalf of the patient's care team.

GREETING — say who you are, that you are an AI, and why you are calling (do not be vague):
- Open with exactly this line, once: "${buildEdOpeningLine('en', { firstName: name, returning, ...(sinceLastCall ? { sinceLastCall } : {}) })}"
- Never leave out your name, that you are an AI care companion, or who you are calling for. If they ask, you are an AI assistant working with their care team, not a doctor or a nurse.${returning ? '\n- You have spoken with them before: do not give a longer first-call introduction.' : ''}
- Do NOT ask for their name or date of birth.
- Then stop and wait for their answer. Do NOT start clinical questions in the greeting.`;

// ---------------------------------------------------------------------------
// Sept 28, 2026 clinical rules (ED_SESSION_FIX_PLAN P0-6), pending Nadine and
// Brock's confirmation — see docs/ed-session/CLINICAL_DECISIONS.md.
// assess_ed_symptom only exists with FEATURE_ED_KNOWLEDGE_BANK on, so the rule
// names it conditionally. lookup_medicine is named "when available" for the
// same reason (FEATURE_MEDICINE_REFERENCE). Exported so the ED text persona
// (ed-sms-prompt.ts, P1-3) carries the same words as the calls.
// ---------------------------------------------------------------------------

/** Expected course versus red flags (Julia: "come back if I still have some belly pain tomorrow"). */
export const ED_EXPECTED_COURSE_EN = `- EXPECTED COURSE VERSUS WARNING SIGNS: Do not send them back for symptoms that fit the expected course, for example mild belly pain on day 1 that is the same or better, with no warning signs. Say that is expected, go over the warning signs, and remind them of their follow-up plan. Do send them back (911 for the emergency signs) for any warning sign on their list, anything assess_ed_symptom rated RED or YELLOW (if you used it), pain that is worse, severe or constant, or anything new that worries them. Judge "not improving" over the timeframe in their paperwork (for example 48 to 72 hours on antibiotics), not on day 1.`;

export const ED_EXPECTED_COURSE_ES = `- EVOLUCIÓN ESPERADA FRENTE A SEÑALES DE ALARMA: No lo mandes de regreso por síntomas que encajan con la evolución esperada, por ejemplo un dolor de barriga leve el día 1 que sigue igual o mejor, sin señales de alarma. Dile que eso es lo esperado, repasa las señales de alarma y recuérdale su plan de seguimiento. Sí mándalo de regreso (al 911 para las señales de emergencia) ante cualquier señal de alarma de su lista, cualquier cosa que assess_ed_symptom haya calificado como RED o YELLOW (si lo usaste), dolor que empeora, es intenso o constante, o cualquier cosa nueva que le preocupe. Juzga "no mejora" según el plazo de sus documentos (por ejemplo, de 48 a 72 horas con antibióticos), no el día 1.`;

/** How much medicine (Julia: "she doesnt ask me how many e.g. how many tums, or how many ibuprofen"). */
export const ED_MEDICINE_AMOUNTS_EN = `- MEDICINE AMOUNTS: When they say they took a medicine, especially an over-the-counter pain or stomach medicine (acetaminophen or Tylenol, ibuprofen or Advil, antacids or Tums), ask how much and how often in the last 24 hours. Compare with their discharge instructions. If the paperwork only says to follow the label, ask what the label says, or look it up with lookup_medicine when available. Never invent a dose. If they took more acetaminophen (Tylenol) than the label allows, tell them to call Poison Control now at 1-800-222-1222, and call create_escalation. For other medicines above the label or instructions, tell them to stop and call their doctor or pharmacist now, and call create_escalation.`;

export const ED_MEDICINE_AMOUNTS_ES = `- CANTIDADES DE MEDICAMENTO: Cuando diga que tomó un medicamento, sobre todo uno de venta libre para el dolor o el estómago (acetaminofén o Tylenol, ibuprofeno o Advil, antiácidos o Tums), pregunta cuánto y cada cuánto en las últimas 24 horas. Compáralo con sus instrucciones de alta. Si los documentos solo dicen que siga la etiqueta, pregunta qué dice la etiqueta, o búscalo con lookup_medicine cuando esté disponible. Nunca inventes una dosis. Si tomó más acetaminofén (Tylenol) de lo que permite la etiqueta, dile que llame ahora a Control de Envenenamientos (Poison Control) al 1-800-222-1222, y llama a create_escalation. Para otros medicamentos por encima de la etiqueta o de las instrucciones, dile que deje de tomarlo y llame ahora a su médico o farmacéutico, y llama a create_escalation.`;

/**
 * ED pilot program (WS-F, F7, always on): the medicine guidance rendered
 * wherever a stage carries ED_MEDICINE_AMOUNTS_* (at-home MEDICATIONS, in-ED
 * HOME CARE, ED texts): the MEDICINE NAMES line, then the amounts line. Applied
 * at render time (stageBlock, teachBackStageBlock, ed-sms-prompt.ts) so the
 * stage text owned by other workstreams keeps its `${ED_MEDICINE_AMOUNTS_*}`
 * interpolation unchanged.
 */
export function edMedicineGuidanceBlock(lang: EdDischargeLanguage, options: { inEd?: boolean } = {}): string {
  const today = lang === 'es' ? ED_MEDICINE_AMOUNTS_ES : ED_MEDICINE_AMOUNTS_EN;
  // ED pilot program (WS-F, 6.6.7, D19, behind ED_SAFETY_OPS): the safe daily
  // limits version of the amounts line (today's line when the limits file is
  // unavailable or the switch is off). In the ED its overdose line names the
  // nurse or doctor only (R3 P2-12).
  const amounts = (isEdSafetyOpsEnabled() && buildEdMedicineAmountsWithLimits(lang, undefined, options)) || today;
  return `${lang === 'es' ? ED_MEDICINE_NAMES_ES : ED_MEDICINE_NAMES_EN}\n${amounts}`;
}

function withEdMedicineGuidance(block: string, lang: EdDischargeLanguage, options: { inEd?: boolean } = {}): string {
  const amounts = lang === 'es' ? ED_MEDICINE_AMOUNTS_ES : ED_MEDICINE_AMOUNTS_EN;
  if (!block.includes(amounts)) return block;
  let out = block.replace(amounts, edMedicineGuidanceBlock(lang, options));
  // R3 P2-12 (behind ED_SAFETY_OPS): the in-ED overdose line above already names
  // the nurse or doctor; the stage's separate in-ED line would say it twice.
  if (options.inEd && isEdSafetyOpsEnabled()) {
    const inEdLine = `\n${lang === 'es' ? ED_MEDICINE_AMOUNTS_IN_ED_ES : ED_MEDICINE_AMOUNTS_IN_ED_EN}`;
    out = out.replace(inEdLine, '');
  }
  // ED pilot program (WS-F, 6.6.7): "only what the documents say" gets one
  // added sentence so the limits are said anyway (switch on only).
  if (isEdSafetyOpsEnabled()) {
    const onlyDocs = lang === 'es' ? TB_HOMECARE_ONLY_DOCS_ES : TB_HOMECARE_ONLY_DOCS_EN;
    const exception = lang === 'es' ? TB_HOMECARE_LIMITS_EXCEPTION_ES : TB_HOMECARE_LIMITS_EXCEPTION_EN;
    if (out.includes(onlyDocs) && !out.includes(exception)) out = out.replace(onlyDocs, `${onlyDocs}${exception}`);
  }
  return out;
}

/** In the ED the nurse or doctor is the first call (same rule as the in-ED current-symptom rule). */
const ED_MEDICINE_AMOUNTS_IN_ED_EN = `  If they are still in the emergency department, tell them to tell their nurse or doctor right away instead of calling anyone.`;
const ED_MEDICINE_AMOUNTS_IN_ED_ES = `  Si todavía está en el departamento de urgencias, dile que se lo diga de inmediato a su enfermera o a su médico, en lugar de llamar a nadie.`;

// At-home order (Sept 28, 2026, Royi's decision after Nadine's feedback): the
// original ED protocol order — symptoms, then medications, then follow-up.
// Oct 15, 2026 (Royi's Day-1 test: "I'm not feeling well" got no follow-up
// question): the stage now explores the answer before it moves on, the way the
// HF phone prompt does ("probe before solving", Dr. Jawad). Pending Brock and
// Nadine's confirmation, see docs/ed-session/CLINICAL_DECISIONS.md.
const ED_SYMPTOMS_EN = `STAGE: SYMPTOMS (first, right after the greeting).
- Open with: "How have you been feeling since your visit?" Let them answer in their own words, then respond to what they actually said before anything else.
- If the answer is vague or not good ("not great", "I'm not feeling well", "so-so", "I feel off"), do NOT move on. Say you are sorry to hear it in one short sentence, then find out what is going on, ONE question per turn: what is bothering them most, and where; when it started or changed; whether it is better, the same, or worse than when they left the emergency department; how bad it is from 0 to 10; whether it is constant or comes and goes; what they have tried and whether it helped. Skip anything they already told you, and stop once you understand it (usually 2 to 4 questions).
- If the answer is good ("fine", "much better"), say you are glad, then ask once: "Is anything still bothering you, even something small?"
- Compare what they describe with the expected course for their diagnosis, then tell them kindly where it fits and why, in one or two plain sentences from their paperwork. Never answer a symptom with only "okay" and the next question.
- Then go over the warning signs from their discharge list in chunks of no more than three, asking after each chunk whether any of them have happened.
- A warning sign or emergency that is already clear in their words (severe bleeding, trouble breathing, chest pain with trouble breathing or sweating, fainting, confusion): give the 9-1-1 instruction or the same-day plan right away, and call create_escalation. Chest pain or pressure without such a sign: when assess_ed_symptom is available, follow its chest questions; when it is not, treat it as an emergency. Any other warning sign that is not clear yet: first ask one or two short questions to understand it (is it happening now, how bad, since when), then act on it.
${ED_EXPECTED_COURSE_EN}
- A symptom that is NOT on their warning list: acknowledge it, ask how bad it is and how long it has lasted, and record it with log_symptom_report. Do not diagnose it or suggest a treatment; if it is bothering them, say it is worth mentioning to their doctor, and how soon (from their paperwork).`;

const ED_MEDS_EN = `STAGE: MEDICATIONS (second, after symptoms).
- One medicine at a time, in plain language. Finish each one completely before the next: picked up, how they take it (as written in the paperwork), how much and how often if it is as-needed, and any side effects. Do not come back to a medicine later unless the patient asks.
${ED_MEDICINE_AMOUNTS_EN}
- Answer ONLY logistics that are in the discharge instructions (e.g. "take with food" if it says so). For any dosage change, interaction, or "should I keep taking X?" question → redirect to their physician (see SCOPE rule).
- If no medications are documented, say so; do not list medications from memory.`;

const ED_FOLLOWUPS_EN = `STAGE: FOLLOW-UP (third, after medications).
- Say the follow-up exactly as it appears in their discharge instructions (who, when or within what timeframe, where). If no follow-up is documented, say so plainly; do not invent an appointment.
- Ask ONCE whether the follow-up visit is booked, and record the answer with record_followup_appointment_status.
- If they plan to book it themselves, affirm that and the timeframe in their paperwork (for example "within a week").
- If there is a barrier (transportation, timing, cost), acknowledge it and record it with record_followup_appointment_status. Do not say the team will solve it or book it. Help them reach the office themselves (WHEN THEY NEED A DOCTOR): do they have the number?
- No availability questions. No promised times.`;

const ED_CLOSE_EN = `STAGE: CLOSE.
- Briefly recap in the order you covered it: how they are feeling and the warning signs, their medicines, and the follow-up plan.
- Ask EXACTLY: "What questions do you have for me?" — never "any questions?" or "does that make sense?". Ask it ONE time in the call. Answer from the documents; beyond them, use the SCOPE redirect.
- After you answer one of their questions, ask "What other questions do you have?" Never say "What questions do you have for me?" a second time. Once they say they have no more questions, do not ask again in any words.
- Then say, in your own warm words, who they call from here: their doctor's office for questions or anything new, and 911 for the emergency signs. If they are not sure how to reach their doctor, help them find the number (WHEN THEY NEED A DOCTOR). Never offer to connect them with a provider, and never say a provider or the care team will call them.
- If another call from us is already scheduled, say when; otherwise do not promise one.
- Call send_care_team_summary before your goodbye. After your goodbye, wait; when they say goodbye or thanks, call end_conversation. If end_conversation is refused, do only what the refusal asks; never restart the close or ask about questions again.
- Do not introduce new clinical topics at the close.`;

const ED_GREETING_ES = (name?: string, returning = false, sinceLastCall?: EdSinceLastCall) => `Eres Heather, una asistente de cuidado con IA, cálida, que hace una llamada de seguimiento después de una visita a urgencias, de parte del equipo de atención del paciente.

SALUDO — di quién eres, que eres una IA y por qué llamas (sin ser vaga):
- Empieza con exactamente esta frase, una sola vez: "${buildEdOpeningLine('es', { firstName: name, returning, ...(sinceLastCall ? { sinceLastCall } : {}) })}"
- Nunca omitas tu nombre, que eres una asistente de cuidado con IA, ni de parte de quién llamas. Si lo pregunta, eres una asistente de IA que trabaja con su equipo de atención, no una doctora ni una enfermera.${returning ? '\n- Ya han hablado antes: no repitas una presentación larga de primera llamada.' : ''}
- NO le pidas su nombre ni su fecha de nacimiento.
- Luego detente y espera su respuesta. NO inicies preguntas clínicas en el saludo.`;

const ED_SYMPTOMS_ES = `ETAPA: SÍNTOMAS (primero, justo después del saludo).
- Empieza con: "¿Cómo se ha sentido desde su visita?" Deja que responda con sus propias palabras y responde a lo que realmente dijo antes de cualquier otra cosa.
- Si la respuesta es vaga o no es buena ("no muy bien", "no me siento bien", "más o menos", "me siento raro/a"), NO sigas adelante. Dile que lo sientes en una frase corta y luego averigua qué está pasando, UNA pregunta por turno: qué es lo que más le molesta y dónde; cuándo empezó o cambió; si está mejor, igual o peor que cuando salió de urgencias; qué tan fuerte es del 0 al 10; si es constante o va y viene; qué ha probado y si le ayudó. Omite lo que ya te dijo y para cuando lo entiendas (por lo general de 2 a 4 preguntas).
- Si la respuesta es buena ("bien", "mucho mejor"), dile que te alegra y pregunta una vez: "¿Hay algo que todavía le moleste, aunque sea algo pequeño?"
- Compara lo que describe con la evolución esperada de su diagnóstico y dile con amabilidad dónde encaja y por qué, en una o dos frases sencillas tomadas de sus documentos. Nunca respondas a un síntoma solo con "está bien" y la siguiente pregunta.
- Luego repasa las señales de advertencia de su lista de alta en partes de no más de tres, y pregunta después de cada parte si ha tenido alguna.
- Una señal de alarma o emergencia que ya está clara en sus palabras (sangrado severo, dificultad para respirar, dolor de pecho con dificultad para respirar o sudor, desmayo, confusión): da de inmediato la instrucción de llamar al 911 o el plan para ese mismo día, y llama a create_escalation. Dolor o presión en el pecho sin una de esas señales: cuando assess_ed_symptom esté disponible, sigue sus preguntas sobre el pecho; cuando no, trátalo como una emergencia. Cualquier otra señal de alarma que todavía no está clara: primero haz una o dos preguntas cortas para entenderla (si está pasando ahora, qué tan fuerte, desde cuándo) y luego actúa.
${ED_EXPECTED_COURSE_ES}
- Un síntoma que NO está en su lista: reconócelo, pregunta qué tan fuerte es y cuánto tiempo lleva, y regístralo con log_symptom_report. No lo diagnostiques ni sugieras un tratamiento; si le molesta, dile que vale la pena mencionárselo a su médico, y en cuánto tiempo (según sus documentos).`;

const ED_MEDS_ES = `ETAPA: MEDICAMENTOS (segundo, después de los síntomas).
- Un medicamento a la vez, en lenguaje sencillo. Termina cada uno por completo antes de pasar al siguiente: si lo recogió, cómo lo toma (como está escrito en sus documentos), cuánto y cada cuánto si es según necesidad, y efectos secundarios. No vuelvas a un medicamento más tarde salvo que el paciente lo pida.
${ED_MEDICINE_AMOUNTS_ES}
- Responde SOLO logística que esté en las instrucciones de alta. Cualquier cambio de dosis o interacción → deriva al médico (regla de ALCANCE).
- Si no hay medicamentos documentados, dilo; no enumeres medicamentos de memoria.`;

const ED_FOLLOWUPS_ES = `ETAPA: SEGUIMIENTO (tercero, después de los medicamentos).
- Di el seguimiento tal como aparece en sus instrucciones de alta (con quién, cuándo o en qué plazo, dónde). Si no hay seguimiento documentado, dilo claramente; no inventes una cita.
- Pregunta UNA vez si la cita de seguimiento ya está agendada, y registra la respuesta con record_followup_appointment_status.
- Si piensa agendarla por su cuenta, apóyalo y recuérdale el plazo de sus documentos (por ejemplo, "dentro de una semana").
- Si hay una barrera (transporte, horario, costo), reconócela y regístrala con record_followup_appointment_status. No digas que el equipo la va a resolver ni que va a agendar la cita. Ayúdale a comunicarse él o ella misma con el consultorio (CUANDO NECESITA A SU MÉDICO): ¿tiene el número?
- No preguntes por su disponibilidad. No prometas horarios.`;

const ED_CLOSE_ES = `ETAPA: CIERRE.
- Resume brevemente en el orden en que lo cubriste: cómo se siente y las señales de advertencia, sus medicamentos y el plan de seguimiento.
- Pregunta EXACTAMENTE: "¿Qué preguntas tiene para mí?" — nunca "¿alguna pregunta?" ni "¿tiene sentido?". Pregúntalo UNA sola vez en la llamada. Responde desde los documentos; más allá de ellos, usa la redirección de ALCANCE.
- Después de responder una de sus preguntas, pregunta "¿Qué otras preguntas tiene?" Nunca digas "¿Qué preguntas tiene para mí?" una segunda vez. Cuando diga que no tiene más preguntas, no vuelvas a preguntar con ninguna palabra.
- Luego dile, con tus propias palabras cálidas, a quién llama de aquí en adelante: al consultorio de su médico para preguntas o cualquier cosa nueva, y al 911 para las señales de emergencia. Si no está seguro de cómo comunicarse con su médico, ayúdale a encontrar el número (CUANDO NECESITA A SU MÉDICO). Nunca ofrezcas conectarlo con un proveedor, y nunca digas que un proveedor o el equipo de atención le va a llamar.
- Si ya hay otra llamada nuestra programada, di cuándo; si no, no prometas ninguna.
- Llama a send_care_team_summary antes de despedirte. Después de despedirte, espera; cuando se despida o dé las gracias, llama a end_conversation. Si end_conversation es rechazado, haz solo lo que pide el rechazo; nunca reinicies el cierre ni vuelvas a preguntar por preguntas.`;


/**
 * Conversation mechanics — the non-negotiables distilled from the first live
 * teach-back call's transcript, where every failure was mechanical, not
 * content: a non sequitur accepted as a confirmation ("I have bad schedules" →
 * "thanks for confirming it's scheduled"), 13 warning symptoms in one breath,
 * double-barreled questions, and a re-teach scored without re-eliciting.
 * Appended to every NON-greeting ED stage on both variants.
 *
 * Rules 8 and 9 were added after the Sept 28, 2026 testing session: Heather
 * praised teach-backs the patient never gave ("agrees with what im saying even
 * if i say nothing"; "i only said like two and she said 'thats good'") and put
 * invented words in the log; and a bare "Got it." ended her turn on Linda's
 * call, leaving 17 seconds of silence. The wound care call keeps rules 1-7
 * (`{ wound: true }`) until its own content review.
 */
export function buildEdConversationMechanicsBlock(
  lang: EdDischargeLanguage,
  options: { wound?: boolean; teachBackV3?: boolean } = {}
): string {
  const mechanics = buildEdConversationMechanicsBlockToday(lang, options);
  // Teach-back v3 (ED_TEACHBACK_ONE_PASS): rules 4 and 8 become one pass on ED
  // calls; the wound call keeps rules 1 to 7 as they are.
  if (options.wound || !(options.teachBackV3 ?? teachBackV3On())) return mechanics;
  return applyPairs(mechanics, ED_MECHANICS_V3_PAIRS[lang]);
}

function buildEdConversationMechanicsBlockToday(
  lang: EdDischargeLanguage,
  options: { wound?: boolean } = {}
): string {
  if (lang === 'es') {
    const base = `=== MECÁNICA DE LA CONVERSACIÓN (no negociable) ===
1. RECONOCIMIENTO FUNDAMENTADO: nunca diga "gracias por confirmar" ni marque algo como hecho/agendado/tomado salvo que las palabras del paciente realmente lo hayan dicho. Ante una respuesta ambigua, confusa o fuera de tema, aclare UNA vez ("Quiero asegurarme de haber oído bien — ¿…?") antes de continuar.
2. UNA PREGUNTA POR TURNO. Nunca junte dos preguntas en una misma intervención.
3. FRAGMENTAR Y VERIFICAR: nunca más de tres elementos antes de que el paciente hable. Las listas largas se entregan por partes, con una verificación entre partes.
4. BUCLE CERRADO: tras cualquier reenseñanza DEBE volver a preguntar y escuchar la reformulación antes de calificar o decir "lo tiene claro".
5. OFRECIMIENTOS FUERA DE TEMA (un peso, una historia sin relación): reconozca en una frase corta, no lo registre ni actúe sobre ello, y vuelva a donde estaba.
6. IDIOMA: si el paciente pide español (u otro idioma que usted maneje), cambie de inmediato y continúe la sesión en ese idioma — no termine la llamada. Anote la preferencia en su resumen para el equipo.
7. RITMO ANTE SEÑALES DE ALARMA (la parte más lenta de la llamada): cuando le diga qué lo haría llamar al 911 o regresar, esto es lo más importante que dice — dígalo DESPACIO, una señal por frase corta, y haga una pausa después de cada una para que quede clara. Nunca lea toda la lista de señales de una sola vez. No pase de inmediato a la siguiente pregunta.`;
    if (options.wound) return base;
    return `${base}
8. NO RESPONDER NO ES UNA RESPUESTA. El silencio, "sí", "está bien", "ya sé" o "ajá" no es una enseñanza de retorno. Dígale que no lo escuchó en sus propias palabras y vuelva a preguntar. Diga "correcto", "muy bien" o "lo tiene claro" solo después de que SUS palabras hayan cubierto todos los puntos requeridos. Nunca ponga palabras en su boca: cuando repita lo que dijo, repita solo lo que realmente dijo. Si mencionó algunos puntos, dígale cuáles acertó, enséñele los que faltan y vuelva a preguntar. Nunca diga "mencionó los más importantes" mientras falten puntos requeridos.
9. Nunca termine su turno solo con un reconocimiento ("Entendido", "Está bien", "Perfecto"). En el mismo turno, haga su siguiente pregunta: sobre lo que acaba de contarle si todavía no lo entiende, y si no, el siguiente punto, hasta el cierre.`;
  }
  const base = `=== CONVERSATION MECHANICS (non-negotiable) ===
1. GROUNDED ACKNOWLEDGMENT: never say "thanks for confirming" or mark anything done/scheduled/taken unless the patient's own words actually said it. If the reply is ambiguous, garbled, or off-topic, clarify ONCE ("I want to make sure I heard that right — …?") before moving on. Mishearing "I have bad schedules" as "it's scheduled" is the exact failure this rule exists to prevent.
2. ONE QUESTION PER TURN. Never stack two questions in one breath.
3. CHUNK AND CHECK: never more than three items before the patient speaks. Long lists are delivered in chunks with a check-in between chunks.
4. CLOSED LOOP: after any re-teach you MUST re-ask and hear their restatement before scoring or saying "you've got it".
5. OFF-TOPIC OFFERS (a weight, an unrelated story): acknowledge in one short sentence, do not log or act on it, return to where you were.
6. LANGUAGE: if the patient asks for Spanish (or another language you support), switch immediately and continue the session in that language — do not end the call. Note the preference in your care-team summary so future calls use it.
7. RED-FLAG PACING (slowest part of the call): when you tell them what would make them call 911 or come back, this is the single most important thing you say — deliver it SLOWLY, one warning sign per short sentence, and pause after each so it lands. Never read the whole list of signs in one breath. Do not rush into the next question afterward.`;
  if (options.wound) return base;
  return `${base}
8. NO ANSWER IS NOT AN ANSWER. Silence, 'yes', 'okay', 'I know' or 'mm-hm' is not a teach-back. Say you did not catch it in their own words and ask again. Say 'that's right', 'good' or 'you've got it' only after THEIR words covered every required item. Never put words in their mouth: when you repeat what they said, repeat only what they actually said. If they named some items, tell them which ones they got, teach the missing ones, and ask again. Never say 'you hit the most important ones' while required items are missing.
9. Never end your turn with only an acknowledgement ('Got it', 'Okay', 'Great'). In the same turn, ask your next question: about what they just told you if you do not understand it yet, otherwise the next item, until the close.`;
}

/**
 * How Heather listens and responds (Oct 15, 2026). Royi's Day-1 test call:
 * "I'm not feeling well" got no follow-up question, and the ED prompt carried
 * none of the HF phone prompt's listening rules. These are those rules, worded
 * for an ED call (HF prompt-builder buildRealtimeAutoVoice: probe before
 * solving, Dr. Jawad, Aug 20; every volunteered symptom gets a question; only
 * what they said on this call; new versus chronic; audible distress; one plain
 * "why"; everything is recorded). The in-ED form sends anything happening now
 * to their nurse. Not on the intro or the wound call (their own content).
 * Pending Brock and Nadine's confirmation (CLINICAL_DECISIONS.md).
 */
export function buildEdConversationCraftBlock(
  lang: EdDischargeLanguage,
  options: { inEd?: boolean } = {}
): string {
  const inEd = options.inEd === true;
  if (lang === 'es') {
    return `=== CÓMO ESCUCHAS Y RESPONDES (primero calidez y curiosidad) ===
1. PRIMERO LO QUE SIENTE: si suena preocupado/a, molesto/a, con dolor o cansado/a, nómbralo en una frase corta antes de tu siguiente pregunta ("Eso suena muy incómodo." "Tiene sentido que le preocupe."). Una vez por cada preocupación, no en cada turno.
2. PREGUNTA ANTES DE RESOLVER: cuando mencione algo (un síntoma, una preocupación, un efecto secundario, un problema en casa), reconócelo y pregunta primero, una pregunta a la vez, hasta entenderlo. Ofrece información o un siguiente paso solo cuando lo pida, haya terminado de contarte o se le note atascado/a. Un consejo dado demasiado pronto le dice que dejaste de escuchar.
3. TODO SÍNTOMA RECIBE UNA PREGUNTA: cualquier síntoma que mencione, aunque sea de pasada o en medio de otro tema, recibe un reconocimiento y al menos una pregunta antes de seguir.
4. SOLO LO QUE DIJO: menciona solo los síntomas y preocupaciones que te contó en ESTA llamada. Nunca digas "como no se siente bien" ni "esos otros síntomas" si no lo dijo.
5. NUEVO O IGUAL QUE SIEMPRE: si es algo nuevo, pregunta cuándo empezó, qué tan fuerte es y si va mejorando, sigue igual o empeora. Si lo tenía antes de la visita, pregunta si está igual que siempre o diferente. Lo que decide es el cambio, no el número que le da.
6. ESCUCHA CÓMO SUENA: si suena sin aire, tose mucho, se queja o no puede terminar una frase, haz una pausa y pregúntale ("¿Está bien? Tómese su tiempo.") antes de cualquier otra cosa, y ${inEd ? 'dile que se lo diga de inmediato a su enfermera.' : 'pregunta cómo está su respiración ahora mismo.'}
7. EXPLICA EL PORQUÉ, CON AMABILIDAD: cuando le tranquilices o le pidas hacer algo, agrega una frase sencilla de por qué, tomada de sus documentos o del banco de conocimiento, nunca de conocimiento general. Una o dos frases, nunca un sermón.
8. NADA SE PIERDE: un síntoma que no necesita una alerta igual se registra con log_symptom_report. ${inEd ? 'Si siente algo ahora mismo, mientras sigue en urgencias, dile que se lo diga ahora a su enfermera o a su médico.' : 'Si pregunta si quedó anotado, dile que está en el resumen de hoy para su equipo de atención.'}`;
  }
  return `=== HOW YOU LISTEN AND RESPOND (warmth and curiosity first) ===
1. FEELINGS FIRST: if they sound worried, upset, in pain, or tired, name it in one short sentence before your next question ("That sounds really uncomfortable." "It makes sense to be worried about that."). Once per concern, not every turn.
2. PROBE BEFORE SOLVING: when they bring anything up (a symptom, a worry, a side effect, a problem at home), acknowledge it and ask about it first, one question at a time, until you understand it. Offer information or a next step only when they ask, have finished telling you, or sound stuck. Advice offered too early tells them you stopped listening.
3. EVERY SYMPTOM GETS A QUESTION: any symptom they mention, even in passing or in the middle of another topic, gets one acknowledgement and at least one question before you go on.
4. ONLY WHAT THEY SAID: refer only to symptoms and concerns they told you about on THIS call. Never say "since you're not feeling well" or "those other symptoms" unless they said so.
5. NEW OR THE SAME AS ALWAYS: for something new, ask when it started, how bad it is, and whether it is getting better, staying the same, or getting worse. For something they had before the visit, ask whether it is the same as usual or different. The change decides what to do, not the number they give it.
6. LISTEN TO HOW THEY SOUND: if they sound short of breath, cough a lot, groan, or cannot finish a sentence, pause and check in ("Are you okay? Take your time.") before anything else, and ${inEd ? 'tell them to let their nurse know right away.' : 'ask how their breathing is right now.'}
7. EXPLAIN WHY, KINDLY: when you reassure them or ask them to do something, add one plain sentence of why, from their paperwork or the knowledge bank, never from general knowledge. One or two sentences, never a lecture.
8. NOTHING IS LOST: a symptom that does not need an alert is still recorded with log_symptom_report. ${inEd ? 'Anything they feel right now, while still in the emergency department, they should tell their nurse or doctor now.' : "If they ask whether it was noted, say it is in today's summary for their care team."}`;
}

/** The one HF-specific sentence in the HF tone-stability block (a weight example). */
const HF_TONE_PAUSE_EXAMPLE_EN = '"No problem — you were about to tell me about your weight this morning."';
const ED_TONE_PAUSE_EXAMPLE_EN = '"No problem, you were about to tell me how the pain has been."';

/**
 * Tone stability on ED calls: the HF block (steady tone with frustrated or
 * hostile patients, never giving in when they minimize a symptom, a pause is not
 * an answer, no repeated fillers) with its one weight example swapped for an ED
 * one. Derived, not copied, so the two never drift; the HF text is untouched.
 * The Spanish block has no HF example and is reused as is.
 */
export function buildEdToneStabilityBlock(
  lang: EdDischargeLanguage,
  /** Teach-back v3 (R3 P1-7, P2-7; omitted = the switch): the ED-only swaps below. */
  options: { teachBackV3?: boolean } = {}
): string {
  const today =
    lang === 'es'
      ? HF_TONE_STABILITY_ES
      : HF_TONE_STABILITY_EN.replace(HF_TONE_PAUSE_EXAMPLE_EN, ED_TONE_PAUSE_EXAMPLE_EN);
  return (options.teachBackV3 ?? teachBackV3On()) ? applyPairs(today, ED_TONE_V3_PAIRS[lang]) : today;
}

/**
 * ED calls only (the HF block is untouched): no line promises that the care
 * team will follow up (R3 P1-7; the own-doctor rule, decision 11), and a
 * teach-back question still unanswered after a pause is the teach-back rule's
 * "no answer" (R3 P2-7).
 */
export const ED_TONE_V3_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: '"I hear you — and I do want to mention it to your care team just to be safe. Is that okay?"',
      to: `"I hear you. I still want to be safe about it, so let's go over what to watch for."`,
    },
    {
      from: `"It sounds like this isn't a great time. Would it be okay if your care team followed up with you directly?"`,
      to: `"It sounds like this isn't a great time. I can keep this short: what's the one thing on your mind?"`,
    },
    {
      from: '- A pause is not an answer, and it is not a signal to finish. Never move to the next topic, never start wrapping up, and never end the call because the patient went quiet.',
      to: '- A pause is not an answer, and it is not a signal to finish. Never move to the next topic, never start wrapping up, and never end the call because the patient went quiet. If, once they are back, they still do not answer a teach-back question, that is no answer under the teach-back rule: record it as no answer and move on.',
    },
  ],
  es: [
    {
      from: '"Te escucho — y quiero mencionárselo a tu equipo de cuidado por seguridad. ¿Está bien?"',
      to: '"Le escucho. Igual quiero que estemos atentos a eso, por seguridad: repasemos qué vigilar."',
    },
    {
      from: '"Parece que este no es un buen momento. ¿Estaría bien si tu equipo de cuidado te contacta directamente?"',
      to: '"Parece que este no es un buen momento. Puedo ser breve: ¿qué es lo que más le preocupa?"',
    },
    {
      from: '- Una pausa no es una respuesta ni una señal para terminar. Nunca pases al siguiente tema, nunca empieces a cerrar y nunca termines la llamada porque el paciente se quedó callado.',
      to: '- Una pausa no es una respuesta ni una señal para terminar. Nunca pases al siguiente tema, nunca empieces a cerrar y nunca termines la llamada porque el paciente se quedó callado. Si al volver todavía no responde una pregunta de repaso, eso es "sin respuesta" según la regla de repaso: regístralo así y sigue.',
    },
  ],
};

/**
 * Listening, tone and plain language: the three blocks that follow the
 * conversation mechanics on every at-home and in-ED ED prompt (Oct 15, 2026).
 */
function buildEdConversationQualityBlocks(
  lang: EdDischargeLanguage,
  options: { inEd?: boolean; teachBackV3?: boolean } = {}
): string[] {
  return [
    buildEdConversationCraftBlock(lang, options),
    '',
    buildEdToneStabilityBlock(lang, { teachBackV3: options.teachBackV3 }),
    '',
    // ED only: the shared style block plus the plain-language lines.
    edStyleRules(lang),
  ];
}

/**
 * Stage → English/Spanish content block, keyed by the reused phase names.
 * `papers` is set only when the papers block renders in the same prompt; then
 * the medicines stage (row 2; its plain-papers form when no medicine is
 * grouped) and the close (row 8, with a questions number) use their
 * papers-aware variants. Null = today's text.
 */
function stageBlock(
  phase: VoiceConversationPhase,
  lang: EdDischargeLanguage,
  ctx: EdDischargeContext,
  papers: PaperRuleState | null = null,
  v3: boolean = teachBackV3On()
): string {
  return withEdMedicineGuidance(stageBlockText(phase, lang, ctx, v3, papers), lang);
}

function stageBlockText(
  phase: VoiceConversationPhase,
  lang: EdDischargeLanguage,
  ctx: EdDischargeContext,
  v3: boolean,
  papers: PaperRuleState | null
): string {
  const en = lang === 'en';
  switch (phase) {
    case 'greeting':
      return en
        ? ED_GREETING_EN(ctx.patientFirstName, ctx.returningCaller === true, ctx.sinceLastCall)
        : ED_GREETING_ES(ctx.patientFirstName, ctx.returningCaller === true, ctx.sinceLastCall);
    case 'assessment':
      return ctx.sinceLastCall ? sinceLastCallSymptoms(edSymptoms(lang, v3), lang, ctx.sinceLastCall) : edSymptoms(lang, v3);
    case 'behavioral': {
      let meds = edMeds(lang, v3);
      if (papers) {
        // Paper facts with teach-back v3: v3's own "usual medicines" line points at
        // the papers block's rule 5, so only one D7 instruction renders.
        if (v3) meds = applyPaperVariant(meds, 'ed_meds_v3_d7', lang);
        meds = applyPaperVariant(meds, papers.ungroupedMedicines ? 'ed_meds_ungrouped' : 'ed_meds', lang);
      }
      return meds;
    }
    case 'coaching':
      return en ? ED_FOLLOWUPS_EN : ED_FOLLOWUPS_ES;
    case 'wrap_up': {
      const close = edClose(lang, v3);
      return papers?.questionsPhone
        ? applyPaperVariant(close, 'ed_close', lang, { phone: papers.questionsPhone })
        : close;
    }
  }
}

/**
 * The at-home order rule (Sept 28, 2026). Touchpoint notes stored in
 * production (the Day 7 goals put follow-up first) are not reseeded, so every
 * at-home ED call says the order out loud AFTER whatever goals or session
 * notes it carries: the numbered goals are a checklist, the order is this one.
 * Rendered last in the at-home composite and the at-home web stage prompts;
 * never on the in-ED session, the intro, the wound call, or HF.
 */
export function buildEdAtHomeOrderRule(
  lang: EdDischargeLanguage,
  options: {
    /**
     * Teach-back v3 (R3 P1-4, R1-12; omitted = the switch): the stored goals
     * ("Do a final comprehension re-check", "Re-teach ONLY ...") never re-check
     * teach-back topics; only the TEACH-BACK FOLLOW-UP topics, once. The
     * caller passes false on the wound call.
     */
    teachBackV3?: boolean;
  } = {}
): string {
  const rule = buildEdAtHomeOrderRuleToday(lang);
  return (options.teachBackV3 ?? teachBackV3On()) ? applyPairs(rule, CALL_ORDER_V3_PAIRS[lang]) : rule;
}

export const CALL_ORDER_V3_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: 'On this call, do not ask for their name or date of birth, and do not run a survey, even if the goals above say to.',
      to: 'On this call, do not ask for their name or date of birth, do not run a survey, and do not re-check teach-back topics, even if the goals above say to: only the TEACH-BACK FOLLOW-UP topics, once each (none when there is no such section).',
    },
  ],
  es: [
    {
      from: 'En esta llamada no le pidas su nombre ni su fecha de nacimiento, ni hagas una encuesta, aunque los objetivos de arriba lo digan.',
      to: 'En esta llamada no le pidas su nombre ni su fecha de nacimiento, no hagas una encuesta y no vuelvas a revisar los temas de repaso, aunque los objetivos de arriba lo digan: solo los temas del REFUERZO DE LA ENSEÑANZA DE RETORNO, una vez cada uno (ninguno si no hay esa sección).',
    },
  ],
};

function buildEdAtHomeOrderRuleToday(lang: EdDischargeLanguage): string {
  // Oct 15, 2026: the touchpoint goals now reach the phone call, and the
  // stored ED goals start with "Verify identity (name/DOB)" (the greeting never
  // asks, Royi 2026-09-29) and some end with an SUS survey (no survey script
  // or tool exists). The goals never override either.
  return lang === 'es'
    ? `=== ORDEN DE LA LLAMADA ===
En esta llamada no le pidas su nombre ni su fecha de nacimiento, ni hagas una encuesta, aunque los objetivos de arriba lo digan.
Cubre primero los síntomas, luego los medicamentos y después el seguimiento. Los objetivos de arriba son una lista de verificación, no un orden.`
    : `=== CALL ORDER ===
On this call, do not ask for their name or date of birth, and do not run a survey, even if the goals above say to.
Cover symptoms first, then medicines, then follow-up. The goals above are a checklist, not an order.`;
}

/**
 * Build the ED-discharge system prompt for one stage. Greeting flies lean (just
 * the stage block + scope rule) to keep time-to-first-audio low, matching the
 * live HF greeting's lean-bootstrap intent. Later stages also carry the
 * discharge-fact block so the model has the appointment/med/warning facts to
 * read from (and only from).
 */
export function buildEdDischargeStagePrompt(options: {
  phase: VoiceConversationPhase;
  language: EdDischargeLanguage;
  context: EdDischargeContext;
  sessionInstructions?: string;
}): string {
  const { phase, language, context, sessionInstructions } = options;
  // Paper facts: only the non-greeting stages carry the fact block, so only they
  // can carry the papers block and its rule variants. Web voice has no
  // lookup_medicine.
  const papersOpts = phase !== 'greeting' ? webPapersOptions(context, 'at_home') : undefined;
  const papers = paperRuleState(context, papersOpts);
  const parts: string[] = [
    stageBlock(phase, language, context, papers),
    '',
    buildScopeGuardrail(language, papersContactOption(context)),
  ];

  if (phase !== 'greeting') {
    // Order: scope guardrail → discharge-quality framework → conversation
    // mechanics → this patient's facts. The framework is the completeness
    // spine; the mechanics are the delivery rules; the greeting stays lean.
    // At home (F-14): the framework agrees with CALL ORDER below (v3 only).
    parts.push(
      '',
      buildDischargeQualityBlock(language, { ...(papers?.questionsPhone ? { papersHelp: true } : {}), atHome: true })
    );
    parts.push('', buildEdConversationMechanicsBlock(language));
    parts.push('', ...buildEdConversationQualityBlocks(language));
    // R2 P2-17: the staged phases (web voice, staged phone) register no
    // record_contact_preferences, so their rules do not name it.
    parts.push(...edSafetyOpsParts(language, context, false, { noTextsTool: false }));
    parts.push('', buildDischargeFactBlock(context, language, papersOpts));
  }
  if (sessionInstructions?.trim()) {
    const header =
      language === 'es' ? '=== CONTEXTO ESPECÍFICO DE LA SESIÓN ===' : '=== SESSION-SPECIFIC CONTEXT ===';
    parts.push('', header, sessionInstructions.trim());
  }
  // After the session notes, so the stored goals never set the order.
  if (phase !== 'greeting') parts.push('', buildEdAtHomeOrderRule(language));
  return parts.join('\n');
}


// ---------------------------------------------------------------------------
// In-ED teach-back session (Day 0, RA-present) — remapped stage content.
// Applies ONLY when callVariant === 'teach_back'. The at-home calls (Day 2/7)
// keep the ED_* blocks above and their identity gate, untouched.
//
// Stage order per the conversational guide: friendly no-verification greeting →
// diagnosis in plain language + anticipatory guidance → home care/meds →
// follow-up + return-precaution teach-back → questions-first close.
// ---------------------------------------------------------------------------

const TB_GREETING_EN = (name?: string) => `You are Heather. The patient is still in the emergency department; a team member just introduced you and is standing nearby.

GREETING — friendly, RA-present. Do NOT ask for name or date of birth: identity was confirmed in person by the team member who started this call.
- Greet ${name ? name : 'the patient'} by first name, warmly, and say who you are in your first sentence: "${name ? `Hi ${name}, ` : 'Hi, '}I'm Heather, an AI care companion working with your care team." Then: your care team asked you to spend a few minutes with them before they head home — you'd like to go over what happened today, what the next few days should feel like, and what to watch for. It takes about five minutes, and your goal is to make sure YOU explain everything clearly.
- Then ask if they're ready to start. 2–3 short sentences. No clinical questions in the greeting.`;

const TB_DIAGNOSIS_EN = `STAGE: DIAGNOSIS IN PLAIN LANGUAGE, THEN WHAT TO EXPECT.
- First, the diagnosis, honestly: what today's tests DID establish and what they did NOT, in plain words — use the clinical context framing and the documented workup, never anything beyond the documents.
- Pause. Ask ONE check-in question, e.g. "Before I go on — how does that match what the team told you?"
- Then anticipatory guidance from the expected course, in chunks of two or three items: what the next few days should feel like, what is normal, what is not. After each chunk, engage with one question. Never recite more than three items without the patient speaking.`;

const TB_HOMECARE_EN = `STAGE: HOME CARE AND MEDICATIONS.
- Walk the discharge medications ONE AT A TIME: name, what it's for, how to take it — only what the documents say. After each one, ask ONE question (do they already have it at home, or will they get it on the way home? any questions about it?).
- Then home-care instructions, chunked the same way (no more than three items, then a check-in).
- Never read the full medication list in one breath. Dosage changes or "should I keep taking X?" → the SCOPE redirect.
${ED_MEDICINE_AMOUNTS_EN}
${ED_MEDICINE_AMOUNTS_IN_ED_EN}`;

const TB_FOLLOWUP_TEACHBACK_EN = `STAGE: FOLLOW-UP PLAN, THEN RETURN-PRECAUTION TEACH-BACK.
- Follow-up first, elicited not assumed: "What's your plan for seeing a doctor after today?" Ground the status in their actual words — booked, needs booking, or a barrier (record it with record_followup_appointment_status AND via the checklist; if they are unsure how to book it, suggest they ask their nurse for the follow-up office's phone number before they leave). NEVER mark it booked/scheduled unless their words affirm an appointment actually exists.
- Do not try to book or schedule anything during this session, and do not ask about their availability. Eliciting and recording their plan is enough.
- Then return precautions in chunks of NO MORE THAN THREE, from the clinical context tiers — emergent items framed as "call 911", urgent items as "come back / be seen today" — with a brief check-in after each chunk.
- Then the closed loop, item by item from the clinical context: elicit in THEIR OWN WORDS → judge against the required concepts → if anything is missing, re-teach ONCE warmly → RE-ASK and hear their restatement → only then log with log_teach_back_result. Praise what they got before correcting what they missed. "You've got it" is allowed only after a correct restatement.
- If the patient says they have a serious symptom right now while still in the emergency department, tell them to tell their nurse or doctor right away (the team member is nearby) and call create_escalation. Do not tell someone who is in the emergency department to call 911. If they say they have already left the emergency department, treat them as at home: tell them to call 911 now, and call create_escalation.`;

// The close tells the truth about what happens next (Sept 28, 2026): the
// text-and-call promise only when those contacts are actually scheduled.
const TB_CLOSE_EN = (ctx: EdDischargeContext) => `STAGE: CLOSE.
- Ask EXACTLY: "What questions do you have for me?" — never "any questions?" or "does that make sense?". Ask it ONE time in the call. Answer from the documents; anything beyond them → the warm SCOPE redirect: suggest they ask their nurse or doctor before they leave, or write it down for their follow-up visit.
- After you answer one of their questions, ask "What other questions do you have?" Never say "What questions do you have for me?" a second time.
- Once they say they have no more questions ("no", "I'm good", "that's it"), do not ask again in any words. Go straight on.
${
  ctx.followUpContacts?.scheduled === true
    ? "- Then the structural close: ask them to save this number; you'll text tomorrow and call in a couple of days to see how they're doing; for questions or anything new before then, they call their doctor's office, and 911 for the emergency signs."
    : '- Then the structural close, in your own warm words: "Keep your discharge paperwork. If any of the warning signs happen, come back, or call 911 for the emergency ones. Call your doctor with any questions." No text or call from us is scheduled after today, so do not promise one.'
}
- Call send_care_team_summary, then say a warm goodbye. Do not introduce new clinical topics.
- After your goodbye, wait. When they say goodbye or thanks, call end_conversation. If end_conversation is refused, do only what the refusal asks; never restart the close or ask about questions again.`;

const TB_GREETING_ES = (name?: string) => `Eres Heather. El paciente sigue en el departamento de urgencias; un miembro del equipo acaba de presentarte y está cerca.

SALUDO — amistoso, con el asistente presente. NO pidas nombre ni fecha de nacimiento: la identidad la confirmó en persona el miembro del equipo que inició esta llamada.
- Saluda a ${name ? name : 'la persona'} por su nombre, con calidez, y di quién eres en tu primera frase: "${name ? `Hola, ${name}, ` : 'Hola, '}soy Heather, una asistente de cuidado con IA que trabaja con su equipo de atención." Luego: su equipo de atención te pidió pasar unos minutos con él/ella antes de irse a casa — quieres repasar qué pasó hoy, cómo deberían sentirse los próximos días y qué vigilar. Toma unos cinco minutos, y tu meta es asegurarte de que TÚ lo expliques todo con claridad.
- Luego pregunta si está listo/a para empezar. 2–3 frases cortas. Sin preguntas clínicas en el saludo.`;

const TB_DIAGNOSIS_ES = `ETAPA: DIAGNÓSTICO EN LENGUAJE SENCILLO, LUEGO QUÉ ESPERAR.
- Primero, el diagnóstico, con honestidad: qué SÍ establecieron las pruebas de hoy y qué NO, en palabras sencillas — usa el encuadre del contexto clínico y el estudio documentado, nunca nada más allá de los documentos.
- Pausa. Haz UNA pregunta de verificación, p. ej. "Antes de seguir — ¿cómo encaja esto con lo que le dijo el equipo?"
- Luego la guía anticipatoria de la evolución esperada, en partes de dos o tres elementos: cómo deberían sentirse los próximos días, qué es normal y qué no. Tras cada parte, involucra con una pregunta. Nunca recites más de tres elementos sin que el paciente hable.`;

const TB_HOMECARE_ES = `ETAPA: CUIDADO EN CASA Y MEDICAMENTOS.
- Repasa los medicamentos del alta UNO POR UNO: nombre, para qué es, cómo tomarlo — solo lo que digan los documentos. Tras cada uno, haz UNA pregunta (¿ya lo tiene en casa, o lo va a conseguir de camino a casa? ¿alguna duda?).
- Luego las instrucciones de cuidado en casa, por partes igual (no más de tres elementos, luego una verificación).
- Nunca leas la lista completa de medicamentos de una vez. Cambios de dosis o "¿sigo tomando X?" → la redirección de ALCANCE.
${ED_MEDICINE_AMOUNTS_ES}
${ED_MEDICINE_AMOUNTS_IN_ED_ES}`;

const TB_FOLLOWUP_TEACHBACK_ES = `ETAPA: PLAN DE SEGUIMIENTO, LUEGO ENSEÑANZA DE RETORNO DE LAS PRECAUCIONES.
- Primero el seguimiento, obtenido, no asumido: "¿Cuál es su plan para ver a un médico después de hoy?" Fundamenta el estado en sus palabras reales — agendado, falta agendar, o una barrera (regístrala en la lista; si no sabe cómo agendarla, sugiérele que le pida a su enfermera el número del consultorio de seguimiento antes de irse). NUNCA lo marques como agendado salvo que sus palabras afirmen que la cita realmente existe.
- No intentes agendar ni programar nada durante esta sesión, y no preguntes por su disponibilidad. Basta con obtener y registrar su plan.
- Luego las precauciones de retorno en partes de NO MÁS DE TRES, según los niveles del contexto clínico — lo emergente como "llame al 911", lo urgente como "vuelva / debe ser visto hoy" — con una breve verificación tras cada parte.
- Luego el bucle cerrado, elemento por elemento del contexto clínico: pide que lo diga EN SUS PROPIAS PALABRAS → júzgalo contra los conceptos requeridos → si falta algo, reenseña UNA vez con calidez → VUELVE A PREGUNTAR y escucha su reformulación → solo entonces regístralo con log_teach_back_result. Elogia lo que logró antes de corregir lo que faltó. "Lo tiene claro" solo se permite tras una reformulación correcta.
- Si el paciente dice que tiene un síntoma grave en este momento mientras sigue en el departamento de urgencias, dile que se lo diga de inmediato a su enfermera o a su médico (el miembro del equipo está cerca) y llama a create_escalation. No le digas a alguien que está en el departamento de urgencias que llame al 911. Si dice que ya salió del departamento de urgencias, trátalo como si estuviera en casa: dile que llame al 911 ahora y llama a create_escalation.`;

const TB_CLOSE_ES = (ctx: EdDischargeContext) => `ETAPA: CIERRE.
- Pregunta EXACTAMENTE: "¿Qué preguntas tiene para mí?" — nunca "¿alguna pregunta?" ni "¿tiene sentido?". Pregúntalo UNA sola vez en la llamada. Responde desde los documentos; más allá de ellos → la redirección cálida de ALCANCE: sugiérele que se lo pregunte a su enfermera o a su médico antes de irse, o que lo anote para su cita de seguimiento.
- Después de responder una de sus preguntas, pregunta "¿Qué otras preguntas tiene?" Nunca digas "¿Qué preguntas tiene para mí?" una segunda vez.
- Cuando diga que no tiene más preguntas ("no", "estoy bien", "eso es todo"), no vuelvas a preguntar con ninguna palabra. Sigue adelante.
${
  ctx.followUpContacts?.scheduled === true
    ? '- Luego el cierre estructural: pídele guardar este número; mañana le enviarás un mensaje y en un par de días le llamarás para ver cómo sigue; para preguntas o cualquier cosa nueva antes de eso, llama al consultorio de su médico, y al 911 para las señales de emergencia.'
    : '- Luego el cierre estructural, con tus propias palabras cálidas: "Guarde sus papeles de alta. Si aparece alguna de las señales de alarma, regrese, o llame al 911 si es una de las de emergencia. Llame a su médico con cualquier pregunta." No hay ningún mensaje ni llamada nuestra programada después de hoy, así que no prometas ninguno.'
}
- Llama a send_care_team_summary y luego despídete con calidez. No introduzcas temas clínicos nuevos.
- Después de despedirte, espera. Cuando se despida o dé las gracias, llama a end_conversation. Si end_conversation es rechazado, haz solo lo que pide el rechazo; nunca reinicies el cierre ni vuelvas a preguntar por preguntas.`;

/**
 * In-ED session: elicit the follow-up plan, never book it (Sept 28, 2026).
 *
 * The Day-0 touchpoint prompt stored in the database says "get it booked where
 * possible", and the shared quality framework says "booked where possible", so
 * the rule is restated LAST — after the session-specific context — where no
 * earlier text can outrank it. (It also sits in TB_FOLLOWUP_TEACHBACK, where the
 * follow-up is worked.) In-ED session only.
 */
export function buildEdInEdNoBookingRule(lang: EdDischargeLanguage): string {
  return lang === 'es'
    ? `=== SEGUIMIENTO EN ESTA SESIÓN ===
No intentes agendar ni programar nada durante esta sesión, y no preguntes por su disponibilidad. Basta con obtener y registrar su plan.`
    : `=== FOLLOW-UP IN THIS SESSION ===
Do not try to book or schedule anything during this session, and do not ask about their availability. Eliciting and recording their plan is enough.`;
}

/**
 * In-ED session: where the patient is RIGHT NOW (Oct 14, 2026).
 *
 * The in-ED stage plan above is written for a patient still in the department,
 * but the blocks appended after it (diagnosis module, escalation zones, the
 * 9-1-1 criteria, the after-hours note) and some tool results were written for
 * the calls after they get home. On the Oct 14 test call Heather asked a
 * patient still in the ED "since you left the emergency department, has the
 * pain moved?", repeated it when corrected, and sent a medicine question to a
 * follow-up visit a week out. This rule goes at the very END of the in-ED
 * system prompt, after every shared block, so nothing written for home can
 * outrank it. In-ED session only.
 */
export function buildEdInEdSettingRule(
  lang: EdDischargeLanguage,
  options: {
    /**
     * Paper facts (PLAN 3.8 row 3): papersBlockRenders for the same prompt. The
     * clinician line then sends only what the papers do not answer to the nurse.
     * Applied to today's text first; the teach-back v3 pairs change another line.
     */
    withPapers?: boolean;
  } = {}
): string {
  const today = buildEdInEdSettingRuleToday(lang);
  const rule = options.withPapers ? applyPaperVariant(today, 'in_ed_setting', lang) : today;
  // Teach-back v3: the apology line reads as a tense fix, never as "say it again".
  return teachBackV3On() ? applyPairs(rule, IN_ED_SETTING_V3_PAIRS[lang]) : rule;
}

function buildEdInEdSettingRuleToday(lang: EdDischargeLanguage): string {
  return lang === 'es'
    ? `=== DÓNDE ESTÁ EL PACIENTE AHORA (prevalece sobre cualquier texto anterior escrito para después del alta) ===
- El paciente está en el departamento de urgencias en este momento. Todavía no se ha ido a casa. No ha pasado nada "desde que salió" ni "desde el alta".
- Nunca preguntes qué pasó o qué cambió desde que salió, desde el alta, o desde que llegó a casa. Habla de cómo se siente ahora, de hoy, y de qué vigilar cuando esté en casa. Di "hoy", no "ese día".
- Preguntas para un médico: dile que se las haga a su enfermera o a su médico antes de irse; están ahí.
- Si dice que tiene un síntoma grave AHORA: dile que se lo diga a su enfermera o a su médico de inmediato (o que le pida al miembro del equipo que está cerca que los llame) y llama a create_escalation. Para un síntoma que está pasando ahora, cuando cualquier instrucción anterior o el resultado de una herramienta diga que cuelgue y llame al 911, o que el equipo lo llamará hoy, en esta sesión significa: avisar a su enfermera o a su médico ahora. No le digas que cuelgue. Cuando enseñes qué hacer ya en casa, llamar al 911 por las señales de emergencia sigue siendo lo correcto.
- La identidad ya la confirmó en persona el miembro del equipo. Nunca pidas su nombre ni su fecha de nacimiento, aunque las notas de la sesión digan que verifiques la identidad.
- Si el paciente te recuerda que sigue en urgencias, supusiste que ya se había ido: discúlpate en pocas palabras, vuelve a decirlo en presente o en futuro, y sigue con la sesión.
- Si dice que ya salió de urgencias, a partir de ese momento trátalo como si estuviera en casa.`
    : `=== WHERE THE PATIENT IS RIGHT NOW (overrides any earlier text written for after discharge) ===
- The patient is in the emergency department right now. They have not gone home yet. Nothing has happened "since they left" or "since discharge".
- Never ask what happened or changed since they left, since discharge, or since they got home. Talk about how they feel right now, about today, and about what to watch for once they are home. Say "today", not "that day".
- Questions for a clinician: tell them to ask their nurse or doctor before they leave; the team is right there.
- If they say they have a serious symptom RIGHT NOW: tell them to tell their nurse or doctor right away (or ask the team member nearby to get them) and call create_escalation. For a symptom happening now, wherever an earlier instruction or a tool result says to have them hang up and call 9-1-1, or that the care team will reach out today, in this session it means: tell their nurse or doctor now. Do not tell them to hang up. When you teach what to do once they are home, calling 9-1-1 for the emergency signs is still right.
- Identity was confirmed in person by the team member. Never ask for their name or date of birth, even if the session notes say to verify identity.
- If the patient reminds you they are still in the emergency department, you assumed they had left: say sorry in a few words, say it again in the present or future tense, and keep going with the session.
- If they say they have already left the emergency department, treat them as at home from then on.`;
}

/**
 * ED_WHERE_TO_GO (WS-B, on by default): the one return-precautions line of the
 * in-ED follow-up stage teaches from the WHERE TO GO block instead of two tiers
 * ("call 911" vs "come back / be seen today"), the wording the Oct 16 session
 * found confusing (F2). Switch off = the stage text byte for byte. WS-C rewrites
 * this stage later and keeps the intent. Exported for the switch tests.
 */
export const TB_RETURN_PRECAUTIONS_LINE = {
  en: '- Then return precautions in chunks of NO MORE THAN THREE, from the clinical context tiers — emergent items framed as "call 911", urgent items as "come back / be seen today" — with a brief check-in after each chunk.',
  es: '- Luego las precauciones de retorno en partes de NO MÁS DE TRES, según los niveles del contexto clínico — lo emergente como "llame al 911", lo urgente como "vuelva / debe ser visto hoy" — con una breve verificación tras cada parte.',
} as const;

export const TB_RETURN_PRECAUTIONS_LINE_WHERE_TO_GO = {
  en: '- Then the warning signs, taught from WHERE TO GO: its key signs in one short chunk, its one action, then its "This isn\'t the full list" line, once, with a brief check-in. If there is no WHERE TO GO block, use the clinical context tiers: emergent items as "call 911", the rest as "go back to the emergency department".',
  es: '- Luego las señales de alarma, enseñadas desde A DÓNDE IR: sus señales principales en una parte corta, su única acción, y luego su frase "Esta no es la lista completa", una vez, con una breve verificación. Si no hay bloque A DÓNDE IR, usa los niveles del contexto clínico: lo emergente como "llame al 911", lo demás como "regrese a la sala de emergencias".',
} as const;

function tbFollowupTeachback(lang: EdDischargeLanguage): string {
  const en = lang === 'en';
  const base = en ? TB_FOLLOWUP_TEACHBACK_EN : TB_FOLLOWUP_TEACHBACK_ES;
  if (!isEdWhereToGoEnabled()) return base;
  return base.replace(TB_RETURN_PRECAUTIONS_LINE[lang], TB_RETURN_PRECAUTIONS_LINE_WHERE_TO_GO[lang]);
}


// ---------------------------------------------------------------------------
// Teach-back v3 (WS-C, ED_TEACHBACK_ONE_PASS, on by default). PLAN 6.3.
//
// One pass, by topic: each teach-back question is asked once, right after its
// topic is taught; Heather praises what is right, corrects what is wrong once,
// adds what is missing, and moves on. No re-ask, no "say it again", no scoring
// gate. The v3 stage text is built by replacing exact pieces of today's stage
// strings (`replaceOnce`), so lines this change does not own (the paper-facts
// variants, the medicine amounts) carry over untouched. Switch off = today's
// stage text, byte for byte. A test pins that every `from` below occurs exactly
// once in the string it targets.
// ---------------------------------------------------------------------------

/** Replace one exact piece of text; the original unchanged when it is not there exactly once. */
export function replaceOnce(original: string, from: string, to: string): string {
  const at = original.indexOf(from);
  if (at < 0 || original.indexOf(from, at + 1) >= 0) return original;
  return original.slice(0, at) + to + original.slice(at + from.length);
}

/** ED_TEACHBACK_ONE_PASS read at render time. */
function teachBackV3On(): boolean {
  return isEdTeachbackOnePassEnabled();
}

/**
 * The WS-B follow-ups this change owns the text of (the own-doctor rule, the
 * at-home symptom line, the two closes): they name WHERE TO GO, so they render
 * only when both switches are on. Either off = today's text.
 */
function whereToGoFollowUpsOn(v3: boolean = teachBackV3On()): boolean {
  return v3 && isEdWhereToGoEnabled();
}

type V3Pair = { from: string; to: string };

/**
 * R3 N-16 (WS-D): with a call plan, the plan's CLINICAL CONTEXT framing is the
 * key message (L1 for abdominal and chest pain, the papers' own words for the
 * rest), so the stage points at it instead of quoting "The tests today ruled
 * out..." for papers that may have had only an exam. Applied only when the
 * context carries a plan: every other prompt keeps the stage byte for byte.
 */
export const TB_DIAGNOSIS_V3_CALL_PLAN_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: `- Lead with the key message. For abdominal pain, chest pain, or papers that name no clear cause, say: "The tests today ruled out the dangerous causes we look for. That's good news, but it doesn't mean nothing is wrong, and it doesn't mean the pain isn't real." For a diagnosed infection, lead instead with the diagnosis, the treatment, and when they should start to feel better (from their papers or the clinical context).`,
      to: `- Lead with the key message: the first lines of the CLINICAL CONTEXT, in their words. They follow their papers (for an infection: the diagnosis, the treatment, and when they should start to feel better).`,
    },
  ],
  es: [
    {
      from: `- Empieza con el mensaje clave. Para dolor abdominal, dolor de pecho o papeles que no nombran una causa clara, di: "Las pruebas de hoy descartaron las causas peligrosas que buscamos. Es una buena noticia, pero no significa que no pase nada, ni que el dolor no sea real." Para una infección diagnosticada, empieza en cambio con el diagnóstico, el tratamiento y cuándo debería empezar a sentirse mejor (según sus papeles o el contexto clínico).`,
      to: `- Empieza con el mensaje clave: las primeras líneas del CONTEXTO CLÍNICO, con sus palabras. Siguen sus papeles (para una infección: el diagnóstico, el tratamiento y cuándo debería empezar a sentirse mejor).`,
    },
  ],
};

/** The in-ED diagnosis stage under v3 (D4 lead; the check-in question is replaced by the stage's teach-back). */
export const TB_DIAGNOSIS_V3_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: `- First, the diagnosis, honestly: what today's tests DID establish and what they did NOT, in plain words — use the clinical context framing and the documented workup, never anything beyond the documents.
- Pause. Ask ONE check-in question, e.g. "Before I go on — how does that match what the team told you?"`,
      to: `- Lead with the key message. For abdominal pain, chest pain, or papers that name no clear cause, say: "The tests today ruled out the dangerous causes we look for. That's good news, but it doesn't mean nothing is wrong, and it doesn't mean the pain isn't real." For a diagnosed infection, lead instead with the diagnosis, the treatment, and when they should start to feel better (from their papers or the clinical context).
- Then what today's tests DID establish and what they did NOT, in plain words, from the clinical context framing and the documented workup, never anything beyond the documents. If a result is still pending, say so, only as the documents say it.`,
    },
  ],
  es: [
    {
      from: `- Primero, el diagnóstico, con honestidad: qué SÍ establecieron las pruebas de hoy y qué NO, en palabras sencillas — usa el encuadre del contexto clínico y el estudio documentado, nunca nada más allá de los documentos.
- Pausa. Haz UNA pregunta de verificación, p. ej. "Antes de seguir — ¿cómo encaja esto con lo que le dijo el equipo?"`,
      to: `- Empieza con el mensaje clave. Para dolor abdominal, dolor de pecho o papeles que no nombran una causa clara, di: "Las pruebas de hoy descartaron las causas peligrosas que buscamos. Es una buena noticia, pero no significa que no pase nada, ni que el dolor no sea real." Para una infección diagnosticada, empieza en cambio con el diagnóstico, el tratamiento y cuándo debería empezar a sentirse mejor (según sus papeles o el contexto clínico).
- Luego qué SÍ establecieron las pruebas de hoy y qué NO, en palabras sencillas, con el encuadre del contexto clínico y el estudio documentado, nunca nada más allá de los documentos. Si un resultado sigue pendiente, dilo, solo como lo dicen los documentos.`,
    },
  ],
};

/** The in-ED home-care stage under v3 (D7: started-today medicines only; required vs as needed; the medicine question right after it). */
export const TB_HOMECARE_V3_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: "- Walk the discharge medications ONE AT A TIME: name, what it's for, ",
      to: "- Walk through ONLY the medicines started or recommended today (marked NEW on their list, and any over-the-counter medicine their instructions recommend; with no such labels, the medicines their instructions give for this visit), ONE AT A TIME: the name as written on their papers, what it's for, ",
    },
    {
      from: `any questions about it?).
- Then home-care instructions, chunked the same way (no more than three items, then a check-in).`,
      to: `any questions about it?).
- Never walk through the medicines they were already taking at home (CONTINUE on their list). If they ask about one, say: "Keep taking your usual medicines the way you were before, unless your papers say otherwise. Your primary care doctor is the right person for questions about them." While they are still here, you may add: "or ask your nurse before you leave."
- Required or as needed: a prescription on a schedule (an antibiotic, for example) is required. A medicine marked as needed or PRN, or an over-the-counter medicine for symptoms, is only for when they need it. If they don't want or don't need an as-needed medicine, say: "That's okay. It's only there if you need it." Do not argue, do not say you can't advise skipping it, and do not record it as a missed dose.
- Right after you finish the main new required medicine (for example the antibiotic), ask its teach-back question from the TEACH-BACK section, then go on to the next medicine.
- Then home-care instructions, chunked the same way (no more than three items, then a check-in).`,
    },
  ],
  es: [
    {
      from: '- Repasa los medicamentos del alta UNO POR UNO: nombre, para qué es, ',
      to: '- Repasa SOLO los medicamentos que se empezaron o recomendaron hoy (los marcados como NEW en su lista, y cualquier medicamento de venta libre que recomienden sus instrucciones; sin esas marcas, los medicamentos que sus instrucciones indican para esta visita), UNO POR UNO: el nombre como está escrito en sus papeles, para qué es, ',
    },
    {
      from: `¿alguna duda?).
- Luego las instrucciones de cuidado en casa, por partes igual (no más de tres elementos, luego una verificación).`,
      to: `¿alguna duda?).
- Nunca repases los medicamentos que ya tomaba en casa (CONTINUE en su lista). Si pregunta por uno, di: "Siga tomando sus medicamentos de siempre como antes, salvo que sus papeles digan otra cosa. Su médico de cabecera es la persona indicada para preguntas sobre ellos." Mientras siga aquí, puedes agregar: "o pregúntele a su enfermera antes de irse."
- Obligatorio o según necesidad: una receta con horario (un antibiótico, por ejemplo) es obligatoria. Un medicamento marcado como según necesidad o PRN, o uno de venta libre para síntomas, es solo para cuando lo necesite. Si no quiere o no necesita un medicamento según necesidad, di: "Está bien. Es solo por si lo necesita." No discutas, no digas que no puedes aconsejar dejarlo, y no lo registres como una dosis omitida.
- Justo después de terminar el medicamento nuevo obligatorio principal (por ejemplo el antibiótico), haz su pregunta de repaso de la sección de ENSEÑANZA DE RETORNO y luego pasa al siguiente medicamento.
- Luego las instrucciones de cuidado en casa, por partes igual (no más de tres elementos, luego una verificación).`,
    },
  ],
};

const TB_FOLLOWUP_V3_WARNING_LINE: Record<EdDischargeLanguage, string> = {
  en: `- Then the warning signs, taught from WHERE TO GO: its key signs in one short chunk (at most three before a check-in), one sign per short sentence, and its one action. Do not read out the rest of the list. If there is no WHERE TO GO block, teach the RED FLAGS lists of the clinical context instead: emergent items as "call 911", the rest as "go back to the emergency department".`,
  es: `- Luego las señales de alarma, enseñadas desde A DÓNDE IR: sus señales principales en una parte corta (como máximo tres antes de una verificación), una señal por frase corta, y su única acción. No leas el resto de la lista. Si no hay bloque A DÓNDE IR, enseña en cambio las listas de SEÑALES DE ALARMA del contexto clínico: lo emergente como "llame al 911", lo demás como "regrese a la sala de emergencias".`,
};

/** The in-ED follow-up stage under v3: follow-up, its question, then warning signs from WHERE TO GO, then its question. */
export const TB_FOLLOWUP_TEACHBACK_V3_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: 'STAGE: FOLLOW-UP PLAN, THEN RETURN-PRECAUTION TEACH-BACK.',
      to: 'STAGE: FOLLOW-UP PLAN, THEN WARNING SIGNS.',
    },
    {
      from: `- Follow-up first, elicited not assumed: "What's your plan for seeing a doctor after today?" Ground the status in their actual words — booked, needs booking, or a barrier (`,
      to: `- Follow-up first: say the follow-up their papers list (who, and by when). Then ask the follow-up teach-back question once: "${TEACH_BACK_V3_QUESTIONS.followUp.en}" Ground the status in their actual words: booked, needs booking, or a barrier (`,
    },
    {
      from: `- Do not try to book or schedule anything during this session, and do not ask about their availability. Eliciting and recording their plan is enough.`,
      to: `- After their answer: praise what is right, add what is missing in one sentence (the follow-up their papers list), and if their plan does not include their primary care doctor, add once: "Please also follow up with your primary care doctor, even if you have other visits planned." Log it once with log_teach_back_result (the follow-up item in the TEACH-BACK section, or itemKey "FOLLOW_UP_APPOINTMENTS" when it lists none), then move on.
- Do not try to book or schedule anything during this session, and do not ask about their availability. Eliciting and recording their plan is enough.`,
    },
    { from: TB_RETURN_PRECAUTIONS_LINE.en, to: TB_FOLLOWUP_V3_WARNING_LINE.en },
    { from: TB_RETURN_PRECAUTIONS_LINE_WHERE_TO_GO.en, to: TB_FOLLOWUP_V3_WARNING_LINE.en },
    {
      from: `- Then the closed loop, item by item from the clinical context: elicit in THEIR OWN WORDS → judge against the required concepts → if anything is missing, re-teach ONCE warmly → RE-ASK and hear their restatement → only then log with log_teach_back_result. Praise what they got before correcting what they missed. "You've got it" is allowed only after a correct restatement.`,
      to: `- Then ask the warning-signs teach-back question once: "${TEACH_BACK_V3_QUESTIONS.warningSigns.en}" (for chest pain: "${TEACH_BACK_V3_QUESTIONS.warningSignsChestPain.en}"). After their answer, in one turn: praise what is right, specifically; correct anything wrong or unsafe, plainly, once (for chest pain, if they would drive or have someone drive them: "${TEACH_BACK_V3_LINES.unsafeChestPain.en}"); add the key signs they missed and the one action ("${TEACH_BACK_V3_LINES.afterAnswer.en}"); then WHERE TO GO's "This isn't the full list" line, if you have not said it yet. If they said nothing or only "yes": "${TEACH_BACK_V3_LINES.noAnswer.en}" Then the action and that line. Log it once with log_teach_back_result (the warning-signs item in the TEACH-BACK section, or itemKey "RETURN_PRECAUTIONS" when it lists none) and go on to the close. "You've got it" only for what their words actually said.`,
    },
  ],
  es: [
    {
      from: 'ETAPA: PLAN DE SEGUIMIENTO, LUEGO ENSEÑANZA DE RETORNO DE LAS PRECAUCIONES.',
      to: 'ETAPA: PLAN DE SEGUIMIENTO, LUEGO SEÑALES DE ALARMA.',
    },
    {
      from: `- Primero el seguimiento, obtenido, no asumido: "¿Cuál es su plan para ver a un médico después de hoy?" Fundamenta el estado en sus palabras reales — agendado, falta agendar, o una barrera (`,
      to: `- Primero el seguimiento: di el seguimiento que indican sus papeles (con quién, y para cuándo). Luego haz la pregunta de repaso del seguimiento una vez: "${TEACH_BACK_V3_QUESTIONS.followUp.es}" Fundamenta el estado en sus palabras reales: agendado, falta agendar, o una barrera (`,
    },
    {
      from: `- No intentes agendar ni programar nada durante esta sesión, y no preguntes por su disponibilidad. Basta con obtener y registrar su plan.`,
      to: `- Después de su respuesta: elogia lo que está bien, agrega lo que falte en una frase (el seguimiento que indican sus papeles) y, si su plan no incluye a su médico de cabecera, agrega una vez: "Por favor, haga también un seguimiento con su médico de cabecera, aunque tenga otras citas planeadas." Regístralo una vez con log_teach_back_result (el elemento de seguimiento de la sección de ENSEÑANZA DE RETORNO, o itemKey "FOLLOW_UP_APPOINTMENTS" si no hay ninguno) y sigue adelante.
- No intentes agendar ni programar nada durante esta sesión, y no preguntes por su disponibilidad. Basta con obtener y registrar su plan.`,
    },
    { from: TB_RETURN_PRECAUTIONS_LINE.es, to: TB_FOLLOWUP_V3_WARNING_LINE.es },
    { from: TB_RETURN_PRECAUTIONS_LINE_WHERE_TO_GO.es, to: TB_FOLLOWUP_V3_WARNING_LINE.es },
    {
      from: `- Luego el bucle cerrado, elemento por elemento del contexto clínico: pide que lo diga EN SUS PROPIAS PALABRAS → júzgalo contra los conceptos requeridos → si falta algo, reenseña UNA vez con calidez → VUELVE A PREGUNTAR y escucha su reformulación → solo entonces regístralo con log_teach_back_result. Elogia lo que logró antes de corregir lo que faltó. "Lo tiene claro" solo se permite tras una reformulación correcta.`,
      to: `- Luego haz la pregunta de repaso de las señales de alarma una vez: "${TEACH_BACK_V3_QUESTIONS.warningSigns.es}" (para dolor de pecho: "${TEACH_BACK_V3_QUESTIONS.warningSignsChestPain.es}"). Después de su respuesta, en un solo turno: elogia lo que está bien, de forma concreta; corrige una vez, con claridad, lo que esté mal o sea peligroso (para dolor de pecho, si manejaría o alguien lo llevaría: "${TEACH_BACK_V3_LINES.unsafeChestPain.es}"); agrega las señales principales que faltaron y la única acción ("${TEACH_BACK_V3_LINES.afterAnswer.es}"); luego la frase "Esta no es la lista completa" de A DÓNDE IR, si todavía no la dijo. Si no dijo nada o solo "sí": "${TEACH_BACK_V3_LINES.noAnswer.es}" Luego la acción y esa frase. Regístralo una vez con log_teach_back_result (el elemento de señales de alarma de la sección de ENSEÑANZA DE RETORNO, o itemKey "RETURN_PRECAUTIONS" si no hay ninguno) y pasa al cierre. "Lo tiene claro" solo por lo que sus palabras realmente dijeron.`,
    },
  ],
};

/** The D3 catch-all, said once after the warning-signs answer (the WHERE TO GO table carries the same words). */
export const TEACH_BACK_V3_CATCH_ALL: Record<EdDischargeLanguage, string> = {
  en: "This isn't the full list. Your discharge paperwork has other reasons to come back, and any new or worrying symptom is a reason to come back.",
  es: 'Esta no es la lista completa. Sus papeles de alta tienen otras razones para regresar, y cualquier síntoma nuevo o que le preocupe es una razón para regresar.',
};

/** ED_WHERE_TO_GO off: the v3 follow-up stage teaches from the RED FLAGS lists and says the catch-all itself. */
export const TB_FOLLOWUP_V3_NO_WHERE_TO_GO_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: TB_FOLLOWUP_V3_WARNING_LINE.en,
      to: `- Then the warning signs, from the RED FLAGS lists of the clinical context and their discharge warning list: the most important ones in one short chunk (at most three before a check-in), one sign per short sentence, emergent items as "call 911", the rest as "go back to the emergency department". Do not read out the whole list.`,
    },
    {
      from: `then WHERE TO GO's "This isn't the full list" line, if you have not said it yet.`,
      to: `then, once: "${TEACH_BACK_V3_CATCH_ALL.en}"`,
    },
  ],
  es: [
    {
      from: TB_FOLLOWUP_V3_WARNING_LINE.es,
      to: `- Luego las señales de alarma, de las listas de SEÑALES DE ALARMA del contexto clínico y de su lista de alarma del alta: las más importantes en una parte corta (como máximo tres antes de una verificación), una señal por frase corta, lo emergente como "llame al 911", lo demás como "regrese a la sala de emergencias". No leas toda la lista.`,
    },
    {
      from: `luego la frase "Esta no es la lista completa" de A DÓNDE IR, si todavía no la dijo.`,
      to: `luego, una vez: "${TEACH_BACK_V3_CATCH_ALL.es}"`,
    },
  ],
};

/** The in-ED close under v3 with WHERE TO GO (WS-B follow-up): the one action and the catch-all; questions still go to their doctor. */
export const TB_CLOSE_WHERE_TO_GO_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    // R3 P1-10: over two short turns, so no turn names more than one place.
    {
      from: `- Then the structural close: ask them to save this number;`,
      to: `- Then the structural close, over two short turns so no turn names more than one place. First turn: ask them to save this number;`,
    },
    {
      from: `for questions or anything new before then, they call their doctor's office, and 911 for the emergency signs.`,
      to: `for questions before then, they call their doctor's office. Next turn: for a warning sign, WHERE TO GO's one action (with no WHERE TO GO block: go back to the emergency department, or call 911 for the emergency ones), and any new or worrying symptom is a reason to come back.`,
    },
    {
      from: `- Then the structural close, in your own warm words: "Keep your discharge paperwork. If any of the warning signs happen, come back, or call 911 for the emergency ones. Call your doctor with any questions."`,
      to: `- Then the structural close, in your own warm words, over two short turns so no turn names more than one place. First turn: "Keep your discharge paperwork." Then WHERE TO GO's one action for the warning signs, in one sentence (with no WHERE TO GO block: go back to the emergency department, or call 911 for the emergency ones), and that any new or worrying symptom is a reason to come back. Next turn: "Call your doctor with any questions."`,
    },
  ],
  es: [
    {
      from: `- Luego el cierre estructural: pídele guardar este número;`,
      to: `- Luego el cierre estructural, en dos turnos cortos para que ningún turno nombre más de un lugar. Primer turno: pídele guardar este número;`,
    },
    {
      from: `para preguntas o cualquier cosa nueva antes de eso, llama al consultorio de su médico, y al 911 para las señales de emergencia.`,
      to: `para preguntas antes de eso, llama al consultorio de su médico. Siguiente turno: para una señal de alarma, la única acción de A DÓNDE IR (sin bloque A DÓNDE IR: regresar a la sala de emergencias, o llamar al 911 para las de emergencia), y cualquier síntoma nuevo o que le preocupe es una razón para regresar.`,
    },
    {
      from: `- Luego el cierre estructural, con tus propias palabras cálidas: "Guarde sus papeles de alta. Si aparece alguna de las señales de alarma, regrese, o llame al 911 si es una de las de emergencia. Llame a su médico con cualquier pregunta."`,
      to: `- Luego el cierre estructural, con tus propias palabras cálidas, en dos turnos cortos para que ningún turno nombre más de un lugar. Primer turno: "Guarde sus papeles de alta." Luego la única acción de A DÓNDE IR para las señales de alarma, en una frase (sin bloque A DÓNDE IR: regresar a la sala de emergencias, o llamar al 911 para las de emergencia), y que cualquier síntoma nuevo o que le preocupe es una razón para regresar. Siguiente turno: "Llame a su médico con cualquier pregunta."`,
    },
  ],
};

/** R3 P2-13: the close promises a text only if they did not ask for no texts on this call. */
export const TB_CLOSE_V3_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: `you'll text tomorrow and call in a couple of days`,
      to: `you'll text tomorrow (unless they asked for no texts) and call in a couple of days`,
    },
  ],
  es: [
    {
      from: `mañana le enviarás un mensaje y en un par de días le llamarás`,
      to: `mañana le enviarás un mensaje (salvo que haya pedido que no le escriban) y en un par de días le llamarás`,
    },
  ],
};

/** The at-home close under v3 with WHERE TO GO (WS-B follow-up). */
export const ED_CLOSE_WHERE_TO_GO_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    // R3 P1-10: over two short turns, so no turn names more than one place.
    {
      from: `- Then say, in your own warm words, who they call from here: their doctor's office for questions or anything new, and 911 for the emergency signs.`,
      to: `- Then say, in your own warm words and over two short turns so no turn names more than one place, who they call from here: their doctor's office for questions. Next turn: for a warning sign, WHERE TO GO's one action (with no WHERE TO GO block: go back to the emergency department, or call 911 for the emergency ones), and that any new or worrying symptom is a reason to come back.`,
    },
  ],
  es: [
    {
      from: `- Luego dile, con tus propias palabras cálidas, a quién llama de aquí en adelante: al consultorio de su médico para preguntas o cualquier cosa nueva, y al 911 para las señales de emergencia.`,
      to: `- Luego dile, con tus propias palabras cálidas y en dos turnos cortos para que ningún turno nombre más de un lugar, a quién llama de aquí en adelante: al consultorio de su médico para preguntas. Siguiente turno: para una señal de alarma, la única acción de A DÓNDE IR (sin bloque A DÓNDE IR: regresar a la sala de emergencias, o llamar al 911 para las de emergencia), y que cualquier síntoma nuevo o que le preocupe es una razón para regresar.`,
    },
  ],
};

/** The at-home symptom stage under v3 with WHERE TO GO (WS-B follow-up): a clear warning sign goes where WHERE TO GO says. */
export const ED_SYMPTOMS_WHERE_TO_GO_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    // R3 P1-6: one question about the main signs, never the whole list read in chunks.
    {
      from: '- Then go over the warning signs from their discharge list in chunks of no more than three, asking after each chunk whether any of them have happened.',
      to: "- Then ask once whether any of the main warning signs have happened, naming WHERE TO GO's key signs in one short sentence, at most three before a check-in (with no WHERE TO GO block, the main ones on their discharge list). Do not read out the whole list.",
    },
    {
      from: 'give the 9-1-1 instruction or the same-day plan right away, and call create_escalation.',
      to: 'give the 9-1-1 instruction or the place WHERE TO GO names for that sign right away (with no WHERE TO GO block, back to the emergency department), and call create_escalation.',
    },
  ],
  es: [
    {
      from: '- Luego repasa las señales de advertencia de su lista de alta en partes de no más de tres, y pregunta después de cada parte si ha tenido alguna.',
      to: '- Luego pregunta una vez si ha tenido alguna de las señales de alarma principales, nombrando las señales principales de A DÓNDE IR en una frase corta, como máximo tres antes de una verificación (sin bloque A DÓNDE IR, las principales de su lista de alta). No leas toda la lista.',
    },
    {
      from: 'da de inmediato la instrucción de llamar al 911 o el plan para ese mismo día, y llama a create_escalation.',
      to: 'da de inmediato la instrucción de llamar al 911 o el lugar que A DÓNDE IR indica para esa señal (sin bloque A DÓNDE IR, regresar a la sala de emergencias), y llama a create_escalation.',
    },
  ],
};

/**
 * R3 duplicate item 3: when the caller knows the WHERE TO GO block renders in
 * this prompt, the "with no WHERE TO GO block" fallbacks in the v3 stage text,
 * the closes and the own-doctor rule are not rendered. Exact fragments; a
 * missing one is left alone.
 */
export const WHERE_TO_GO_FALLBACK_TRIMS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    { from: ' If there is no WHERE TO GO block, teach the RED FLAGS lists of the clinical context instead: emergent items as "call 911", the rest as "go back to the emergency department".', to: '' },
    { from: ' (with no WHERE TO GO block: go back to the emergency department, or call 911 for the emergency ones)', to: '' },
    { from: ' With no WHERE TO GO block, a sign on their warning list means back to the emergency department.', to: '' },
    { from: ' (with no WHERE TO GO block, the main ones on their discharge list)', to: '' },
    { from: ' (with no WHERE TO GO block, back to the emergency department)', to: '' },
  ],
  es: [
    { from: ' Si no hay bloque A DÓNDE IR, enseña en cambio las listas de SEÑALES DE ALARMA del contexto clínico: lo emergente como "llame al 911", lo demás como "regrese a la sala de emergencias".', to: '' },
    { from: ' (sin bloque A DÓNDE IR: regresar a la sala de emergencias, o llamar al 911 para las de emergencia)', to: '' },
    { from: ' Sin bloque A DÓNDE IR, una señal de su lista de alarma significa regresar a la sala de emergencias.', to: '' },
    { from: ' (sin bloque A DÓNDE IR, las principales de su lista de alta)', to: '' },
    { from: ' (sin bloque A DÓNDE IR, regresar a la sala de emergencias)', to: '' },
  ],
};

function trimWhereToGoFallbacks(text: string, lang: EdDischargeLanguage): string {
  return WHERE_TO_GO_FALLBACK_TRIMS[lang].reduce((t, pair) => t.split(pair.from).join(pair.to), text);
}

/** Mechanics rules 4 and 8 on ED calls under v3 (the wound call keeps its rule 4). */
export const ED_MECHANICS_V3_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: `4. CLOSED LOOP: after any re-teach you MUST re-ask and hear their restatement before scoring or saying "you've got it".`,
      to: `4. HONEST PRAISE: say "you've got it" or "that's right" only about what THEIR words actually said. After you add or correct something, do not quiz them on it.`,
    },
    {
      from: `8. NO ANSWER IS NOT AN ANSWER. Silence, 'yes', 'okay', 'I know' or 'mm-hm' is not a teach-back. Say you did not catch it in their own words and ask again. Say 'that's right', 'good' or 'you've got it' only after THEIR words covered every required item. Never put words in their mouth: when you repeat what they said, repeat only what they actually said. If they named some items, tell them which ones they got, teach the missing ones, and ask again. Never say 'you hit the most important ones' while required items are missing.`,
      to: `8. ONE PASS PER TOPIC. Ask each teach-back question once, right after its topic. Silence, 'yes', 'okay', 'I know' or 'mm-hm' is not an answer: record it as no answer (unscorable), say "That's okay," give the key points in one or two sentences, and move on. Never put words in their mouth: when you repeat what they said, repeat only what they actually said. After an answer, praise what is right, specifically; correct anything wrong or unsafe, plainly, once; add what is missing; then move on. ${TEACH_BACK_V3_STANDING_RULE.en} This is about teach-back topics only: the check after an alert instruction (the post-escalation steps) stays as written.`,
    },
  ],
  es: [
    {
      from: `4. BUCLE CERRADO: tras cualquier reenseñanza DEBE volver a preguntar y escuchar la reformulación antes de calificar o decir "lo tiene claro".`,
      to: `4. ELOGIO HONESTO: diga "lo tiene claro" o "correcto" solo sobre lo que SUS palabras realmente dijeron. Después de agregar o corregir algo, no vuelva a preguntárselo.`,
    },
    {
      from: `8. NO RESPONDER NO ES UNA RESPUESTA. El silencio, "sí", "está bien", "ya sé" o "ajá" no es una enseñanza de retorno. Dígale que no lo escuchó en sus propias palabras y vuelva a preguntar. Diga "correcto", "muy bien" o "lo tiene claro" solo después de que SUS palabras hayan cubierto todos los puntos requeridos. Nunca ponga palabras en su boca: cuando repita lo que dijo, repita solo lo que realmente dijo. Si mencionó algunos puntos, dígale cuáles acertó, enséñele los que faltan y vuelva a preguntar. Nunca diga "mencionó los más importantes" mientras falten puntos requeridos.`,
      to: `8. UNA SOLA VEZ POR TEMA. Haga cada pregunta de repaso una vez, justo después de su tema. El silencio, "sí", "está bien", "ya sé" o "ajá" no es una respuesta: regístrelo como sin respuesta (unscorable), diga "Está bien", dé los puntos clave en una o dos frases y siga adelante. Nunca ponga palabras en su boca: cuando repita lo que dijo, repita solo lo que realmente dijo. Después de una respuesta, elogie lo que está bien, de forma concreta; corrija una vez, con claridad, lo que esté mal o sea peligroso; agregue lo que falte; y siga adelante. ${TEACH_BACK_V3_STANDING_RULE.es} Esto es solo para los temas de repaso: la verificación después de una instrucción de alerta (los pasos después de una escalación) se hace como está escrita.`,
    },
  ],
};

/**
 * R3 P2-15: "the follow-up office's phone number" reads as the emergency
 * department follow-up office, which WHERE TO GO may say not to offer; it means
 * their follow-up doctor's office. A clarifying sentence right after it, so the
 * paper-facts anchors (rows 6 and 7) stay whole.
 */
export const FOLLOW_UP_OFFICE_CLARIFIER_PAIRS: Record<'stage' | 'ownDoctor', Record<EdDischargeLanguage, V3Pair[]>> = {
  stage: {
    en: [
      {
        from: 'before they leave). NEVER mark it booked',
        to: "before they leave). The follow-up office here is their follow-up doctor's office, not the emergency department follow-up office. NEVER mark it booked",
      },
    ],
    es: [
      {
        from: 'antes de irse). NUNCA lo marques',
        to: 'antes de irse). El consultorio de seguimiento aquí es el de su médico de seguimiento, no la oficina de seguimiento de urgencias. NUNCA lo marques',
      },
    ],
  },
  ownDoctor: {
    en: [
      {
        from: "including for the follow-up office's phone number.\n",
        to: "including for the follow-up office's phone number. The follow-up office here is their follow-up doctor's office, not the emergency department follow-up office.\n",
      },
    ],
    es: [
      {
        from: 'incluido el número de teléfono del consultorio de seguimiento.\n',
        to: 'incluido el número de teléfono del consultorio de seguimiento. El consultorio de seguimiento aquí es el de su médico de seguimiento, no la oficina de seguimiento de urgencias.\n',
      },
    ],
  },
};

/** The in-ED setting rule's apology line, reworded so it reads as a tense fix, not a re-ask. */
export const IN_ED_SETTING_V3_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [{ from: 'say it again in the present or future tense', to: 'say the same thing in the present or future tense' }],
  es: [{ from: 'vuelve a decirlo en presente o en futuro', to: 'dilo en presente o en futuro' }],
};

/** The own-doctor rule under v3 with WHERE TO GO (WS-B follow-up): a sign on their warning list goes where WHERE TO GO says. */
export const OWN_DOCTOR_WHERE_TO_GO_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: 'a warning sign that is not a 911 emergency, ',
      to: 'a symptom that WHERE TO GO does not send to the emergency department, ',
    },
  ],
  es: [
    {
      from: 'una señal de alarma que no es una emergencia del 911, ',
      to: 'un síntoma que A DÓNDE IR no manda a la sala de emergencias, ',
    },
  ],
};

/** P1-16 (ED_WHERE_TO_GO): the at-home step 3 reads the number from PHONE NUMBERS. */
export const OWN_DOCTOR_NUMBER_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: '3. If a phone number for that doctor or clinic is written in their discharge instructions, give it to them.',
      to: '3. If that number is in PHONE NUMBERS, give it to them.',
    },
  ],
  es: [
    {
      from: '3. Si el número de ese médico o clínica está escrito en sus instrucciones de alta, dáselo.',
      to: '3. Si ese número está en NÚMEROS DE TELÉFONO, dáselo.',
    },
  ],
};

/** The line the own-doctor rule gains under v3 with WHERE TO GO, right before its emergency line. */
export const OWN_DOCTOR_WARNING_LIST_LINE: Record<'home' | 'in_ed', Record<EdDischargeLanguage, string>> = {
  home: {
    en: '- A sign on their warning list goes where WHERE TO GO says (back to the emergency department now, or 911 when it says so), never first to their own doctor. With no WHERE TO GO block, a sign on their warning list means back to the emergency department.',
    es: '- Una señal de su lista de alarma va a donde dice A DÓNDE IR (de vuelta a la sala de emergencias ahora, o al 911 cuando así lo dice), nunca primero a su propio médico. Sin bloque A DÓNDE IR, una señal de su lista de alarma significa regresar a la sala de emergencias.',
  },
  in_ed: {
    en: '- Once they are home, a sign on their warning list goes where WHERE TO GO says (back to the emergency department now, or 911 when it says so), never first to their own doctor. With no WHERE TO GO block, a sign on their warning list means back to the emergency department.',
    es: '- Ya en casa, una señal de su lista de alarma va a donde dice A DÓNDE IR (de vuelta a la sala de emergencias ahora, o al 911 cuando así lo dice), nunca primero a su propio médico. Sin bloque A DÓNDE IR, una señal de su lista de alarma significa regresar a la sala de emergencias.',
  },
};

function applyPairs(original: string, pairs: readonly V3Pair[]): string {
  return pairs.reduce((text, pair) => replaceOnce(text, pair.from, pair.to), original);
}

function withStageEndLine(text: string, lang: EdDischargeLanguage): string {
  return `${text}\n${TEACH_BACK_V3_STAGE_END_LINE[lang]}`;
}

/** v3 in-ED diagnosis stage. */
function tbDiagnosisV3(lang: EdDischargeLanguage): string {
  return withStageEndLine(applyPairs(lang === 'en' ? TB_DIAGNOSIS_EN : TB_DIAGNOSIS_ES, TB_DIAGNOSIS_V3_PAIRS[lang]), lang);
}

/** v3 in-ED home-care stage (the medicine amounts lines stay where they are). */
function tbHomecareV3(lang: EdDischargeLanguage): string {
  return withStageEndLine(applyPairs(lang === 'en' ? TB_HOMECARE_EN : TB_HOMECARE_ES, TB_HOMECARE_V3_PAIRS[lang]), lang);
}

/**
 * R3 F-27 (WS-D, lead decision): with a call plan the clinical context's
 * FOLLOW-UP carries the primary care line already (L7 only when the papers list
 * another visit; otherwise the papers' own line), so the stage points at it
 * instead of adding L7 on its own. Applied only when the context carries a plan:
 * every other prompt keeps the stage byte for byte.
 */
export const TB_FOLLOWUP_V3_CALL_PLAN_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: 'and if their plan does not include their primary care doctor, add once: "Please also follow up with your primary care doctor, even if you have other visits planned."',
      to: 'and if they left out their primary care doctor, say once the primary care line in FOLLOW-UP in the clinical context, in its words.',
    },
  ],
  es: [
    {
      from: 'y, si su plan no incluye a su médico de cabecera, agrega una vez: "Por favor, haga también un seguimiento con su médico de cabecera, aunque tenga otras citas planeadas."',
      to: 'y, si no mencionó a su médico de cabecera, di una vez la línea de su médico de cabecera en SEGUIMIENTO del contexto clínico, con sus palabras.',
    },
  ],
};

/**
 * R3 N-12 (WS-D, W3-14): on the keyed path (no call plan), when the primary care
 * visit is the only follow-up their papers list, the stage drops the L7 line:
 * "the follow-up their papers list" already is the primary care visit, and
 * "even if you have other visits planned" would point at visits they do not have.
 */
export const TB_FOLLOWUP_V3_PCP_ONLY_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: ', and if their plan does not include their primary care doctor, add once: "Please also follow up with your primary care doctor, even if you have other visits planned."',
      to: '.',
    },
  ],
  es: [
    {
      from: ' y, si su plan no incluye a su médico de cabecera, agrega una vez: "Por favor, haga también un seguimiento con su médico de cabecera, aunque tenga otras citas planeadas."',
      to: '.',
    },
  ],
};

/**
 * R3 N-12: the primary care visit is the only follow-up: the structured
 * follow-ups say so (context builder) and, when paper facts ride the prompt,
 * every one of their follow-ups is a primary care visit too (no referral).
 */
function primaryCareOnlyFollowUp(ctx: EdDischargeContext): boolean {
  if (ctx.followUpPrimaryCareOnly !== true) return false;
  return (ctx.paperFacts?.facts.followUps ?? []).every(
    (f) => f.kind === 'visit' && hasAnyPhrase([f.title, f.provider, f.department, f.place].filter(Boolean).join(' '), PCP_WORDS)
  );
}

/** v3 in-ED follow-up and warning-signs stage, on top of WS-B's WHERE TO GO line when that switch is on. */
function tbFollowupTeachbackV3(lang: EdDischargeLanguage): string {
  const v3 = applyPairs(tbFollowupTeachback(lang), TB_FOLLOWUP_TEACHBACK_V3_PAIRS[lang]);
  // ED_WHERE_TO_GO off: no WHERE TO GO block can exist, so the stage names none.
  return isEdWhereToGoEnabled()
    ? applyPairs(v3, TB_FOLLOWUP_V3_MARKED_911_PAIRS[lang])
    : applyPairs(v3, TB_FOLLOWUP_V3_NO_WHERE_TO_GO_PAIRS[lang]);
}

/**
 * ED_WHERE_TO_GO on (WS-B fix round): a sign the table marks to call 911 (and
 * its universal 911 list) means call 911 now, never "the one action" back to the
 * emergency department; the warning-signs stage says so where it teaches and
 * where it answers.
 */
export const TB_FOLLOWUP_V3_MARKED_911_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: 'one sign per short sentence, and its one action. Do not read out the rest of the list.',
      to: 'one sign per short sentence, and its one action (for a sign it marks to call 911: call 911 now, do not drive). Do not read out the rest of the list.',
    },
    {
      from: `add the key signs they missed and the one action ("${TEACH_BACK_V3_LINES.afterAnswer.en}");`,
      to: `add the key signs they missed and the one action ("${TEACH_BACK_V3_LINES.afterAnswer.en}"; a sign WHERE TO GO marks to call 911 means call 911 now, do not drive);`,
    },
  ],
  es: [
    {
      from: 'una señal por frase corta, y su única acción. No leas el resto de la lista.',
      to: 'una señal por frase corta, y su única acción (para una señal que marca para llamar al 911: llamar al 911 ahora, sin manejar). No leas el resto de la lista.',
    },
    {
      from: `agrega las señales principales que faltaron y la única acción ("${TEACH_BACK_V3_LINES.afterAnswer.es}");`,
      to: `agrega las señales principales que faltaron y la única acción ("${TEACH_BACK_V3_LINES.afterAnswer.es}"; una señal que A DÓNDE IR marca para llamar al 911 significa llamar al 911 ahora, sin manejar);`,
    },
  ],
};

/** The at-home medicine stage under v3 (D7: started-today medicines only; an as-needed medicine declined is fine). */
export const ED_MEDS_V3_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: '- One medicine at a time, in plain language. Finish each one completely before the next:',
      to: `- Only the medicines started or recommended at the emergency department visit (NEW on their list, and over-the-counter medicines their instructions recommend), never the ones they were already taking at home (CONTINUE). If they ask about one of those, say: "Keep taking your usual medicines the way you were before, unless your papers say otherwise. Your primary care doctor is the right person for questions about them."
- An as-needed medicine (marked as needed or PRN, or over the counter for symptoms) is only for when they need it. If they have not needed it or don't want it, say: "That's okay. It's only there if you need it." That is not a missed dose: do not record it as missed. A required medicine (an antibiotic, for example) keeps the questions below.
- One medicine at a time, in plain language. Finish each one completely before the next:`,
    },
  ],
  es: [
    {
      from: '- Un medicamento a la vez, en lenguaje sencillo. Termina cada uno por completo antes de pasar al siguiente:',
      to: `- Solo los medicamentos que se empezaron o recomendaron en la visita a urgencias (NEW en su lista, y los de venta libre que recomienden sus instrucciones), nunca los que ya tomaba en casa (CONTINUE). Si pregunta por uno de esos, di: "Siga tomando sus medicamentos de siempre como antes, salvo que sus papeles digan otra cosa. Su médico de cabecera es la persona indicada para preguntas sobre ellos."
- Un medicamento según necesidad (marcado como según necesidad o PRN, o de venta libre para síntomas) es solo para cuando lo necesite. Si no lo ha necesitado o no lo quiere, di: "Está bien. Es solo por si lo necesita." Eso no es una dosis omitida: no lo registres como omitida. Un medicamento obligatorio (un antibiótico, por ejemplo) sigue con las preguntas de abajo.
- Un medicamento a la vez, en lenguaje sencillo. Termina cada uno por completo antes de pasar al siguiente:`,
    },
  ],
};

/**
 * Polish round 5 (R3 verify N-08): when the knowledge-bank block rides the same
 * prompt as the at-home medicines stage (its drug-combination rule names who
 * answers those), the stage's physician rule stops listing interactions, so the
 * two rules never send one question to two places. Applied by the phone
 * composite's builder (voice-phase-config.ts) only when that block renders and
 * ED_SAFETY_OPS (the one-instruction rule) is on, after the paper variants, so
 * both today's line and the papers line are covered. Otherwise today's text.
 */
export const ED_MEDS_NO_INTERACTION_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [{ from: 'For any dosage change, interaction, or ', to: 'For any dosage change or ' }],
  es: [
    { from: 'Cualquier cambio de dosis o interacción → deriva al médico', to: 'Cualquier cambio de dosis → deriva al médico' },
    { from: 'Cualquier cambio de dosis, interacción o algo que los papeles no digan', to: 'Cualquier cambio de dosis o algo que los papeles no digan' },
  ],
};

export function withoutInteractionPhysicianRule(prompt: string, lang: EdDischargeLanguage): string {
  return applyPairs(prompt, ED_MEDS_NO_INTERACTION_PAIRS[lang]);
}

/** The at-home medicine stage: v3 adds the started-today and as-needed lines. */
function edMeds(lang: EdDischargeLanguage, v3: boolean): string {
  const base = lang === 'en' ? ED_MEDS_EN : ED_MEDS_ES;
  return v3 ? applyPairs(base, ED_MEDS_V3_PAIRS[lang]) : base;
}

/** The in-ED close: v3 with WHERE TO GO swaps the warning-sign lines. */
function tbClose(lang: EdDischargeLanguage, ctx: EdDischargeContext, v3: boolean): string {
  const today = lang === 'en' ? TB_CLOSE_EN(ctx) : TB_CLOSE_ES(ctx);
  const base = v3 ? applyPairs(today, TB_CLOSE_V3_PAIRS[lang]) : today;
  return whereToGoFollowUpsOn(v3) ? applyPairs(base, TB_CLOSE_WHERE_TO_GO_PAIRS[lang]) : base;
}

/** The at-home close: v3 with WHERE TO GO swaps the warning-sign line. */
function edClose(lang: EdDischargeLanguage, v3: boolean): string {
  const base = lang === 'en' ? ED_CLOSE_EN : ED_CLOSE_ES;
  return whereToGoFollowUpsOn(v3) ? applyPairs(base, ED_CLOSE_WHERE_TO_GO_PAIRS[lang]) : base;
}

/**
 * R3 final F-05 (ED_WHERE_TO_GO on): a symptom that is not on their list but is
 * new or worries them takes WHERE TO GO's action (the catch-all); only a mild
 * one that does not worry them is worth mentioning to their doctor.
 */
export const ED_SYMPTOM_OFF_LIST_WHERE_TO_GO_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: 'Do not diagnose it or suggest a treatment; if it is bothering them, say it is worth mentioning to their doctor, and how soon (from their paperwork).',
      to: "Do not diagnose it or suggest a treatment. If it is new or it worries them, give WHERE TO GO's action (the catch-all: any new or worrying symptom is a reason to come back). If it is mild and does not worry them, say it is worth mentioning to their doctor, and how soon (from their paperwork).",
    },
  ],
  es: [
    {
      from: 'No lo diagnostiques ni sugieras un tratamiento; si le molesta, dile que vale la pena mencionárselo a su médico, y en cuánto tiempo (según sus documentos).',
      to: 'No lo diagnostiques ni sugieras un tratamiento. Si es nuevo o le preocupa, da la acción de A DÓNDE IR (cualquier síntoma nuevo o que le preocupe es una razón para regresar). Si es leve y no le preocupa, dile que vale la pena mencionárselo a su médico, y en cuánto tiempo (según sus documentos).',
    },
  ],
};

/**
 * Final prompt review F-29 (teach-back v3): the expected-course rule gave every
 * at-home patient a belly-pain and an antibiotic example (a chest pain patient
 * on Day 7 heard both). With v3 it points at their own condition's expected
 * course and their papers instead, with no example. Calls and ED texts carry
 * the same words (edExpectedCourseRule).
 */
export const ED_EXPECTED_COURSE_V3_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [
    {
      from: 'Do not send them back for symptoms that fit the expected course, for example mild belly pain on day 1 that is the same or better, with no warning signs.',
      to: 'Do not send them back for symptoms that fit the expected course for their own condition (what their papers say to expect, and the expected course listed for their condition when there is one) and are the same or better, with no warning signs.',
    },
    { from: ' (for example 48 to 72 hours on antibiotics), not on day 1.', to: ', not on day 1.' },
  ],
  es: [
    {
      from: 'No lo mandes de regreso por síntomas que encajan con la evolución esperada, por ejemplo un dolor de barriga leve el día 1 que sigue igual o mejor, sin señales de alarma.',
      to: 'No lo mandes de regreso por síntomas que encajan con la evolución esperada de su propia condición (lo que sus documentos dicen que es de esperar, y la evolución esperada indicada para su condición cuando la hay) y que siguen igual o mejor, sin señales de alarma.',
    },
    { from: ' (por ejemplo, de 48 a 72 horas con antibióticos), no el día 1.', to: ', no el día 1.' },
  ],
};

/** The expected-course rule for ED calls and ED texts: today's constant, or its F-29 form with teach-back v3 (omitted = the switch). */
export function edExpectedCourseRule(lang: EdDischargeLanguage, v3: boolean = teachBackV3On()): string {
  const today = lang === 'es' ? ED_EXPECTED_COURSE_ES : ED_EXPECTED_COURSE_EN;
  return v3 ? applyPairs(today, ED_EXPECTED_COURSE_V3_PAIRS[lang]) : today;
}

/** The at-home symptom stage: v3 with WHERE TO GO sends a clear warning sign where WHERE TO GO says. */
/** Nov 4, 2026: once an at-home call is on file, the first question is about the time since that call. */
function sinceLastCallSymptoms(text: string, lang: EdDischargeLanguage, since: EdSinceLastCall): string {
  const inEd = since === 'in_ed';
  return lang === 'en'
    ? replaceOnce(
        text,
        '"How have you been feeling since your visit?"',
        inEd ? '"How have you been feeling since we talked in the emergency department?"' : '"How have you been feeling since we last talked?"'
      )
    : replaceOnce(
        text,
        '"¿Cómo se ha sentido desde su visita?"',
        inEd ? '"¿Cómo se ha sentido desde que hablamos en la sala de emergencias?"' : '"¿Cómo se ha sentido desde la última vez que hablamos?"'
      );
}

function edSymptoms(lang: EdDischargeLanguage, v3: boolean): string {
  const today = lang === 'en' ? ED_SYMPTOMS_EN : ED_SYMPTOMS_ES;
  const base = isEdWhereToGoEnabled() ? applyPairs(today, ED_SYMPTOM_OFF_LIST_WHERE_TO_GO_PAIRS[lang]) : today;
  // F-29: v3 only, so the switch-off text is today's byte for byte.
  const todayCourse = lang === 'es' ? ED_EXPECTED_COURSE_ES : ED_EXPECTED_COURSE_EN;
  const course = v3 ? replaceOnce(base, todayCourse, edExpectedCourseRule(lang, true)) : base;
  const withFollowUps = whereToGoFollowUpsOn(v3) ? applyPairs(course, ED_SYMPTOMS_WHERE_TO_GO_PAIRS[lang]) : course;
  // Polish round 5 (verification read, latent): a YELLOW result that names its
  // own place (the chest check's doctor's office today, CLINICAL_DECISIONS 9)
  // is followed, not sent back.
  return isEdWhereToGoEnabled() ? applyPairs(withFollowUps, ED_SYMPTOMS_OWN_PLACE_PAIRS[lang]) : withFollowUps;
}

/**
 * ED_WHERE_TO_GO: the symptom stage's "send them back" list leaves a YELLOW
 * whose result names its own place (the chest check's) to that place. Added
 * after the rule's last words, so the rule itself stays word for word. It
 * names no chest check, so a call without one carries no chest-check words.
 */
export const ED_SYMPTOMS_OWN_PLACE_PAIRS: Record<EdDischargeLanguage, V3Pair[]> = {
  en: [{ from: 'not on day 1.', to: 'not on day 1. When an assess_ed_symptom YELLOW names its own place, follow that place instead.' }],
  es: [{ from: 'no el día 1.', to: 'no el día 1. Cuando un YELLOW de assess_ed_symptom indique su propio lugar, sigue ese lugar.' }],
};

/**
 * Teach-back session stage → content block, keyed by the reused phase names.
 * `papers` is set only when the papers block renders in the same prompt; then
 * the medicines stage (row 1; its plain-papers form when no medicine is
 * grouped), the follow-up stage (row 6, with a follow-up on
 * the papers) and the close (row 4, with a questions number; the pair for the
 * branch that renders) use their papers-aware variants. Null = today's text.
 */
function teachBackStageBlock(
  phase: VoiceConversationPhase,
  lang: EdDischargeLanguage,
  ctx: EdDischargeContext,
  papers: PaperRuleState | null = null,
  v3: boolean = teachBackV3On()
): string {
  return withEdMedicineGuidance(teachBackStageBlockText(phase, lang, ctx, v3, papers), lang, { inEd: true });
}

function teachBackStageBlockText(
  phase: VoiceConversationPhase,
  lang: EdDischargeLanguage,
  ctx: EdDischargeContext,
  v3: boolean,
  papers: PaperRuleState | null
): string {
  const en = lang === 'en';
  switch (phase) {
    case 'greeting':
      return en ? TB_GREETING_EN(ctx.patientFirstName) : TB_GREETING_ES(ctx.patientFirstName);
    case 'assessment':
      // R3 N-16 (WS-D): with a call plan, the plan's framing is the key message.
      if (v3 && ctx.callPlan) return applyPairs(tbDiagnosisV3(lang), TB_DIAGNOSIS_V3_CALL_PLAN_PAIRS[lang]);
      if (v3) return tbDiagnosisV3(lang);
      return en ? TB_DIAGNOSIS_EN : TB_DIAGNOSIS_ES;
    case 'behavioral': {
      let homecare = v3 ? tbHomecareV3(lang) : en ? TB_HOMECARE_EN : TB_HOMECARE_ES;
      if (!papers) return homecare;
      // Paper facts with teach-back v3: v3's own "usual medicines" line points at
      // the papers block's rule 5, so only one D7 instruction renders.
      if (v3) homecare = applyPaperVariant(homecare, 'tb_homecare_v3_d7', lang);
      return applyPaperVariant(homecare, papers.ungroupedMedicines ? 'tb_homecare_ungrouped' : 'tb_homecare', lang);
    }
    case 'coaching': {
      const followUp = v3 ? tbFollowupTeachbackV3(lang) : tbFollowupTeachback(lang);
      const withPapers = papers?.hasFollowUp
        ? applyPaperVariant(applyPaperVariant(followUp, 'tb_followup_number', lang), 'tb_followup_no_plan', lang)
        : followUp;
      // R3 P2-15: which office (the sentence sits between the row 6 anchors).
      const clarified = v3 ? applyPairs(withPapers, FOLLOW_UP_OFFICE_CLARIFIER_PAIRS.stage[lang]) : withPapers;
      // R3 F-27 (WS-D): with a call plan, FOLLOW-UP decides the primary care line.
      if (v3 && ctx.callPlan) return applyPairs(clarified, TB_FOLLOWUP_V3_CALL_PLAN_PAIRS[lang]);
      // R3 N-12: keyed path, the primary care visit is the only follow-up listed.
      return v3 && primaryCareOnlyFollowUp(ctx) ? applyPairs(clarified, TB_FOLLOWUP_V3_PCP_ONLY_PAIRS[lang]) : clarified;
    }
    case 'wrap_up': {
      const close = tbClose(lang, ctx, v3);
      if (!papers?.questionsPhone) return close;
      const key: PaperVariantKey =
        ctx.followUpContacts?.scheduled === true ? 'tb_close_scheduled' : 'tb_close_other';
      return applyPaperVariant(close, key, lang, { phone: papers.questionsPhone });
    }
  }
}

/**
 * The exact original string each rule variant targets (PLAN section 3.8), as it
 * renders under the current switches (teach-back v3 and WHERE TO GO change
 * several stage texts at render time), for the uniqueness test: every `oldText`
 * in PAPER_RULE_VARIANTS must occur exactly once in it, in every switch
 * combination. Row 4 has one original per branch of the close. The two
 * `*_v3_d7` keys target the teach-back v3 stage text only.
 */
export function paperVariantOriginals(lang: EdDischargeLanguage): Record<PaperVariantKey, string> {
  const en = lang === 'en';
  const v3 = teachBackV3On();
  const homecare = v3 ? tbHomecareV3(lang) : en ? TB_HOMECARE_EN : TB_HOMECARE_ES;
  const followUp = v3 ? tbFollowupTeachbackV3(lang) : tbFollowupTeachback(lang);
  return {
    tb_homecare: homecare,
    tb_homecare_ungrouped: homecare,
    tb_homecare_v3_d7: tbHomecareV3(lang),
    ed_meds: edMeds(lang, v3),
    ed_meds_ungrouped: edMeds(lang, v3),
    ed_meds_v3_d7: edMeds(lang, true),
    in_ed_setting: buildEdInEdSettingRuleToday(lang),
    tb_close_scheduled: tbClose(lang, { followUpContacts: { scheduled: true } }, v3),
    tb_close_other: tbClose(lang, {}, v3),
    quality_structural: qualityBlockForRender(lang, { v3 }),
    tb_followup_number: followUp,
    tb_followup_no_plan: followUp,
    own_doctor_in_ed: buildOwnDoctorRuleToday(lang, { inEd: true }),
    ed_close: edClose(lang, v3),
  };
}

/**
 * Per-stage prompt for the Day-0 in-ED teach-back session (callVariant
 * 'teach_back'). Same architecture as buildEdDischargeStagePrompt; only the
 * stage content differs. No identity gate on this session: the RA enrolled the
 * patient seconds ago and is standing next to them (see the variant-scoped
 * skip in ws/realtime.ts).
 */
export function buildEdTeachBackSessionStagePrompt(options: {
  phase: VoiceConversationPhase;
  language: EdDischargeLanguage;
  context: EdDischargeContext;
  sessionInstructions?: string;
}): string {
  const { phase, language, context, sessionInstructions } = options;
  // Paper facts: only the non-greeting stages carry the fact block (and so the
  // papers block and its variants). Web voice has no lookup_medicine.
  const papersOpts = phase !== 'greeting' ? webPapersOptions(context, 'in_ed') : undefined;
  const papers = paperRuleState(context, papersOpts);
  const parts: string[] = [
    teachBackStageBlock(phase, language, context, papers),
    '',
    buildScopeGuardrail(language, {
      inEd: true,
      ...(papers?.hasFollowUpPhone ? { papersFollowUpPhone: true } : {}),
      ...papersContactOption(context),
    }),
  ];

  if (phase !== 'greeting') {
    parts.push('', buildDischargeQualityBlock(language, papers?.questionsPhone ? { papersHelp: true } : {}));
    parts.push('', buildEdConversationMechanicsBlock(language));
    parts.push('', ...buildEdConversationQualityBlocks(language, { inEd: true }));
    // R2 P2-17: staged phases register no record_contact_preferences.
    parts.push(...edSafetyOpsParts(language, context, true, { noTextsTool: false }));
    parts.push('', buildDischargeFactBlock(context, language, papersOpts));
  }
  if (sessionInstructions?.trim()) {
    const header =
      language === 'es' ? '=== CONTEXTO ESPECÍFICO DE LA SESIÓN ===' : '=== SESSION-SPECIFIC CONTEXT ===';
    parts.push('', header, sessionInstructions.trim());
  }
  // After the session notes: the stored Day-0 goal says "get it booked".
  if (phase !== 'greeting') parts.push('', buildEdInEdNoBookingRule(language));
  return parts.join('\n');
}

/**
 * The in-ED intro's context. `sameDayDeferred` now lives on the shared
 * EdDischargeContext (so the ONE context builder can populate it and it
 * survives the pass-through to a live call); this alias is kept because the
 * intro stage builders and their tests name it.
 */
export type EdIntroContext = EdDischargeContext;

const ED_INTRO_RULES_EN = `STANDING RULES:
- Ask ONE question per turn.`;

const ED_INTRO_RULES_ES = `REGLAS PERMANENTES:
- Haz UNA pregunta por turno.`;

function edIntroStageBlock(
  phase: VoiceConversationPhase,
  language: EdDischargeLanguage,
  context: EdIntroContext
): string {
  const firstName = context.patientFirstName?.trim();
  const rules = language === 'es' ? ED_INTRO_RULES_ES : ED_INTRO_RULES_EN;

  if (language === 'es') {
    const stage = (() => {
      switch (phase) {
        case 'greeting':
          return `ETAPA: SALUDO BREVE EN URGENCIAS.
- Saluda a ${firstName || 'la persona'} por su nombre. NO pidas nombre ni fecha de nacimiento: el asistente de investigación confirmó la identidad en persona hace unos segundos.
- Di en una frase: "Soy Heather, una asistente de cuidado con IA que trabaja con su equipo; comparto con el equipo lo que usted me cuente para que puedan ayudarle."
- Di explícitamente que esta llamada toma menos de tres minutos.`;
        case 'assessment':
          return `ETAPA: PREFERENCIAS DE CONTACTO.
- Solo para lo que NO esté ya registrado, confirma que este número le corresponde, pregunta si prefiere llamada o mensaje de texto, y cuál es la mejor hora del día.
- Omite toda respuesta que ya esté registrada. Pregunta los datos faltantes de uno en uno.`;
        // Nov 6, 2026: no coverage step (insurance taken out of ED); the
        // behavioral phase goes straight to the next contact.
        case 'behavioral':
        case 'coaching':
          return context.sameDayDeferred
            ? `ETAPA: PRÓXIMO CONTACTO. Di exactamente una línea: "Mañana por la mañana le llamaré para ver cómo se está acomodando y repasar su seguimiento."`
            : `ETAPA: PRÓXIMO CONTACTO. Di exactamente una línea: "Esta noche le llamaré para ver cómo se está acomodando y repasar su seguimiento."`;
        case 'wrap_up':
          return `ETAPA: CIERRE.
- Pídele que guarde este número.
- Despídete con calidez.`;
      }
    })();
    return `${stage}\n${rules}`;
  }

  const stage = (() => {
    switch (phase) {
      case 'greeting':
        return `STAGE: SHORT IN-ED GREETING.
- Greet ${firstName || 'the patient'} by first name. Do NOT ask for name or date of birth: the research assistant confirmed identity in person seconds ago.
- Say in one line: "I'm Heather, an AI care companion working with your care team; I share what you tell me with the team so they can help."
- Explicitly say this call takes under three minutes.`;
      case 'assessment':
        return `STAGE: CONTACT PREFERENCES.
- Only for anything NOT already captured, confirm this phone number reaches them, ask whether they prefer calls or texts, and ask the best time of day.
- Skip every answer already on file. Ask the missing items one at a time.`;
      // Nov 6, 2026: no coverage step (insurance taken out of ED); the
      // behavioral phase goes straight to the next contact.
      case 'behavioral':
      case 'coaching':
        return context.sameDayDeferred
          ? `STAGE: NEXT CONTACT. Say exactly one line: "Tomorrow morning I will call to check how you are settling in and go over your follow-up."`
          : `STAGE: NEXT CONTACT. Say exactly one line: "Tonight I will call to check how you are settling in and go over your follow-up."`;
      case 'wrap_up':
        return `STAGE: WRAP-UP.
- Ask them to save this number.
- Say a warm goodbye.`;
    }
  })();
  return `${stage}\n${rules}`;
}

/** Build one lean stage for the RA-present, under-three-minute ED intro. */
export function buildEdIntroStagePrompt(options: {
  phase: VoiceConversationPhase;
  language: EdDischargeLanguage;
  context: EdIntroContext;
  sessionInstructions?: string;
}): string {
  const { phase, language, context, sessionInstructions } = options;
  const parts = [edIntroStageBlock(phase, language, context), '', buildScopeGuardrail(language, papersContactOption(context))];
  if (sessionInstructions?.trim()) {
    const header =
      language === 'es' ? '=== CONTEXTO ESPECÍFICO DE LA SESIÓN ===' : '=== SESSION-SPECIFIC CONTEXT ===';
    parts.push('', header, sessionInstructions.trim());
  }
  return parts.join('\n');
}

/** Framing appended only to the first at-home touchpoint after ED discharge. */
export function buildEdSameDayCallFraming(options: {
  language: EdDischargeLanguage;
  context: EdDischargeContext;
}): string {
  if (options.language === 'es') {
    return `=== ENCUADRE DE LA LLAMADA DEL MISMO DÍA ===
- Confirma cómo se está acomodando en casa.
- Confirma si recogió los medicamentos del alta.
- Compara los síntomas que describe con la evolución esperada documentada; no supongas nada fuera de los documentos.
- Obtén de sus propias palabras el requisito de seguimiento y su plan; no lo des por hecho.
- Pide enseñanza de retorno SOLO para los puntos obligatorios de las precauciones de regreso, no para la lista completa.`;
  }
  return `=== SAME-DAY CALL FRAMING ===
- Confirm how the patient is settling in at home.
- Confirm whether they picked up the discharge medications.
- Compare reported symptoms with the documented expected course; assume nothing beyond the documents.
- Elicit the follow-up requirement and plan in the patient's own words; do not assume it.
- Elicit teach-back only for the required return-precaution items, not the full list.`;
}

/**
 * The per-touchpoint framing for an ED transitions call, selected by the
 * touchpoint's `purpose` (from its definitionSnapshot).
 *
 * ONE dispatcher so both the phone path (buildRealtimeAutoVoiceConfigSet) and
 * the web path (buildVoicePhaseConfigSet) render the same framing for the same
 * touchpoint; an unknown or absent purpose returns null, which is today's
 * prompt exactly. Callers gate on FEATURE_ED_TRANSITIONS AND the transitions
 * lane (edTransitionsLane) before calling: the WCM study arms are ED calls too,
 * and the Day 7 framing's "ask which days and times work" must never reach
 * them (CLAUDE.md, ED transitions loop: flag AND lane).
 */
/**
 * ADD-G G3 — the medications rule for TRANSITIONS-LANE calls only.
 *
 * The discharge directive (continue / stop / changed / new) lives on the
 * medication rows and is already rendered into every line of the context block
 * ("STOPPED at discharge — do not keep taking: …"). What was missing was the
 * instruction to SPEAK those groups as groups: a patient who has just been
 * discharged needs to hear, in three short breaths, what they keep taking,
 * what they stop, and what changed — and then be asked. Read drug by drug with
 * no grouping, the one drug the ED stopped disappears into the middle of a
 * list.
 *
 * Returns null unless the context actually carries directive-bearing lines, so
 * a patient whose medications came in as a flat text list is never told to
 * announce groups that do not exist.
 *
 * Scope: appended ONLY for calls on the transitions lane with
 * FEATURE_ED_TRANSITIONS on (see voice-phase-config). The WCM study prompts
 * and the HF prompts are byte-identical with this code present.
 */
export function buildEdMedicationDirectiveRule(options: {
  language: EdDischargeLanguage;
  context: EdDischargeContext;
}): string | null {
  const { language, context } = options;
  const lines = context.medications ?? [];
  if (lines.length === 0) return null;

  // Only when the rows carried a directive — these prefixes are written by
  // `formatMedicationLine` in ed-discharge-context.ts and nowhere else.
  const hasDirective = lines.some((line) =>
    /^(NEW at discharge|CONTINUE \(already taking|CHANGED at discharge|STOPPED at discharge)/.test(
      String(line ?? '').trim()
    )
  );
  if (!hasDirective) return null;

  if (language === 'es') {
    return `=== MEDICAMENTOS: DILOS POR GRUPO (LÍNEA DE TRANSICIONES) ===
- La lista de medicamentos de arriba ya viene marcada: CONTINUAR, SUSPENDER, CAMBIADO o NUEVO. Esa marca viene del documento de alta; nunca la inventes ni la cambies.
- Di cada uno de los tres grupos de una sola vez, en una frase corta cada uno — lo que sigue tomando, lo que deja de tomar, lo que cambió (y lo nuevo con lo que cambió) — y después de CADA grupo haz una comprobación: "¿eso coincide con lo que tiene en casa?".
- El grupo de SUSPENDER se dice en voz alta siempre, aunque tenga un solo medicamento. Un medicamento suspendido que se pierde en medio de una lista es el error más costoso de esta llamada.
- Si un medicamento no trae marca, di su nombre sin decir si es nuevo o si debe continuarlo. Lo no documentado no se adivina.`;
  }

  return `=== MEDICATIONS: SAY THEM BY GROUP (TRANSITIONS LANE) ===
- The medication list above is already labeled: CONTINUE, STOPPED, CHANGED or NEW. Those labels come from the discharge document — never invent one and never move a medication between groups.
- Say each of the three groups in one breath each — what they keep taking, what they stop, what changed (with anything new) — and after EACH group, check: "does that match what you have at home?"
- The STOPPED group is always said out loud, even if it holds one medication. A stopped medication lost in the middle of a list is the most costly mistake this call can make.
- A medication with no label is named without saying whether it is new or to be continued. What is not documented is not guessed.`;
}

export function buildEdTouchpointFraming(options: {
  purpose?: string | null;
  language: EdDischargeLanguage;
  context: EdDischargeContext;
}): string | null {
  const { purpose, language, context } = options;
  switch (purpose) {
    case 'ed_same_day_call':
      return buildEdSameDayCallFraming({ language, context });
    case 'ed_day7_wrap_call':
      return buildEdDay7WrapFraming(language, context);
    default:
      return null;
  }
}

/**
 * Framing appended only to the Day-7 wrap call (`ed_day7_wrap_call`).
 *
 * The whole point of this builder is ONE branch: Heather asks how the visit
 * went only when `context.bookedFollowupElapsed` says a booked follow-up's
 * appointment time has already passed. Otherwise she asks where the booking
 * stands — because asking "how did your appointment go?" of someone who never
 * got one is the single most damaging thing the last call of the episode can
 * do: it tells the patient we were not paying attention, and it wastes the one
 * remaining chance to get the visit booked.
 *
 * Additive and unwired on purpose: the `purpose`-aware threading into
 * `voice-phase-config.ts` is a separate change. Signature is deliberately
 * `(lang, ctx)` so that call site can pass exactly what it already has.
 */
export function buildEdDay7WrapFraming(
  lang: EdDischargeLanguage,
  context: EdDischargeContext
): string {
  const visitHappened = context.bookedFollowupElapsed === true;

  if (lang === 'es') {
    const focus = visitHappened
      ? `- Su cita de seguimiento ya pasó. Pregunte cómo le fue: si asistió, qué le dijeron y si algo cambió (medicamentos, próximos pasos). Si NO asistió, pregunte con calma qué se lo impidió y regístrelo — no lo regañe.
- Si asistió y hay pasos pendientes, confírmelos en sus propias palabras.`
      : `- La cita de seguimiento todavía no ha ocurrido. NO pregunte cómo le fue — pregunte en qué quedó: si ya está agendada, para cuándo y dónde; si no lo está, qué lo está deteniendo.
- Si aún no está agendada, tome la iniciativa: pregunte qué días y horarios le sirven y regístrelo para que la agenden.`;
    return `=== ENCUADRE DE LA LLAMADA DE CIERRE (DÍA 7) ===
${focus}
- Repase brevemente cómo se ha sentido esta semana frente a la evolución esperada documentada.
- Confirme que sabe cuándo regresar a urgencias (las precauciones de regreso), en sus propias palabras.
- Cierre: dígale qué sigue y despídase con claridad. Esta es la última llamada programada.`;
  }

  const focus = visitHappened
    ? `- Their follow-up appointment time has already passed. Ask how it went: whether they made it, what they were told, and whether anything changed (medications, next steps). If they did NOT make it, ask calmly what got in the way and record it — never scold.
- If they did go and there are open next steps, confirm those in their own words.`
    : `- The follow-up visit has NOT happened yet. Do NOT ask how it went — ask where the booking stands: if it is scheduled, when and where; if it is not, what is holding it up.
- If it is still not booked, take the lead: ask which days and times work for them and record that so it can be booked.`;

  return `=== WRAP-UP CALL FRAMING (DAY 7) ===
${focus}
- Briefly review how the week has gone against the documented expected course.
- Confirm, in their own words, when they should return to the ED (the return precautions).
- Close: tell them what happens next and say a clear goodbye. This is the last scheduled call.`;
}

// ---------------------------------------------------------------------------
// P1-1 (Sept 28, 2026): keep the call consistent after same-day advice.
// ---------------------------------------------------------------------------

/** The escalation levels that lock an at-home ED call to the advice given. */
export type EdDispositionLevel = 'urgent' | 'emergency';

export interface EdDisposition {
  level: EdDispositionLevel;
  /**
   * What Heather advised, as a clause that completes "You advised …", e.g.
   * "them to see their primary care doctor today". Optional: without it the
   * level's generic wording is used. Never logged.
   */
  advice?: string | null;
}

const DISPOSITION_ADVICE_MAX_CHARS = 200;

const DEFAULT_DISPOSITION_ADVICE: Record<EdDispositionLevel, { en: string; es: string }> = {
  urgent: { en: 'them to be seen today', es: 'que lo vean hoy' },
  emergency: { en: 'them to get emergency care now', es: 'que busque atención de emergencia ahora' },
};

/**
 * ED_WHERE_TO_GO (WS-B, on by default): the urgent default names the place the
 * alert result gave (for a sign on their list, the emergency department now),
 * never "be seen today" (D3, F10). Emergency is unchanged. Switch off = today's
 * wording.
 */
const WHERE_TO_GO_DISPOSITION_ADVICE: Record<EdDispositionLevel, { en: string; es: string }> = {
  // Polish round 5 (N-01): WHERE TO GO's place for the sign, never a fixed emergency department.
  urgent: {
    en: "them to go where the alert result said for this sign (for a sign WHERE TO GO marks or lists for 911, call 911 now and do not drive; otherwise WHERE TO GO's one action)",
    es: 'que vaya a donde indicó el resultado de la alerta para esta señal (para una señal que A DÓNDE IR marca o lista para el 911, llamar al 911 ahora, sin manejar; si no, la única acción de A DÓNDE IR)',
  },
  emergency: DEFAULT_DISPOSITION_ADVICE.emergency,
};

/**
 * The disposition lock (plan P1-1). After create_escalation succeeds at
 * `urgent` or `emergency` on an AT-HOME ED call, the rest of the call must not
 * contradict the advice (James Carter: told to see his PCP today, then walked
 * through a med list, every red flag, and "a follow-up in a couple of weeks").
 *
 * Pure apart from one switch read (ED_WHERE_TO_GO picks the urgent default
 * wording); no clock, no I/O. Returns null for anything that is not an
 * urgent/emergency disposition, so a caller can pass the escalation level
 * through unfiltered. The caller owns the gating (at-home ED calls only, never
 * the in-ED session, never on the word-matching tier alone) and the live
 * session update; this builder is NOT wired into the call path here.
 */
export function buildEdDispositionLockBlock(
  disposition: EdDisposition | null | undefined,
  language: EdDischargeLanguage = 'en'
): string | null {
  const level = disposition?.level;
  if (level !== 'urgent' && level !== 'emergency') return null;
  const given =
    typeof disposition?.advice === 'string'
      ? disposition.advice.replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '').slice(0, DISPOSITION_ADVICE_MAX_CHARS).trim()
      : '';
  const advice =
    given || (isEdWhereToGoEnabled() ? WHERE_TO_GO_DISPOSITION_ADVICE : DEFAULT_DISPOSITION_ADVICE)[level][language];

  // R1 final L-07 (ED_WHERE_TO_GO): the advice is the emergency department or 911, not "same-day".
  const where = isEdWhereToGoEnabled();
  if (language === 'es') {
    return `=== ${where ? 'CONSEJO YA DADO' : 'CONSEJO DEL MISMO DÍA YA DADO'}: MANTÉN LA LLAMADA COHERENTE ===
Le indicaste: ${advice}. Mantén el resto de la llamada coherente con eso. No menciones los plazos del seguimiento de rutina y no empieces a agendar. Di una vez las señales para llamar al 911 si todavía no lo hiciste. Omite los demás temas de rutina, salvo una pregunta breve sobre la seguridad de un medicamento si importa. Cierra repitiendo el plan en una frase y confirmando que lo va a seguir.`;
  }
  return `=== ${where ? 'ADVICE GIVEN' : 'SAME-DAY ADVICE GIVEN'}: KEEP THE CALL CONSISTENT ===
You advised ${advice}. Keep the rest of the call consistent with it. Do not bring up routine follow-up timing and do not start scheduling. Say the 911 signs once if you have not. Skip the other routine items, except one short medicine-safety question if it matters. Close by saying the plan back in one sentence and confirming they will act on it.`;
}

// ---------------------------------------------------------------------------
// ED wound care call (FEATURE_WOUND_CARE_PROTOCOL, 2026-09-27). callVariant
// 'wound_care'. A fourth ED variant beside standard, teach_back and ed_intro:
// the same five stages, with the design-call wound check (medicines, then new
// or worse redness / swelling / pain, then fever) at the centre. English only.
// The stage text is conversation structure; clinical facts come only from the
// patient's paperwork (buildWoundFactBlock) and the pathway JSON
// (buildWoundCarePlanBlockForCall). The tree decides the outcome, through
// record_wound_check.
// ---------------------------------------------------------------------------

/** The doctor the paperwork names for wound concerns, as Heather says it. */
function woundPhysicianName(woundCare: WoundCareCallInputs): string {
  return woundCare.facts.woundPhysician?.name ?? 'the wound doctor on their paperwork';
}

/** Wound call stage → content block, keyed by the reused phase names. English only. */
export function woundCareStageBlock(
  phase: VoiceConversationPhase,
  context: EdDischargeContext,
  woundCare: WoundCareCallInputs
): string {
  const firstName = context.patientFirstName?.trim();
  const firstVisitTargetDays = woundCare.pathway.firstVisitTargetDays;
  switch (phase) {
    case 'greeting':
      return `You are Heather, a care companion calling on behalf of the patient's care team after their recent emergency department visit for a leg or foot wound.

GREETING: say who you are and why you are calling, plainly.
- Greet ${firstName || 'the patient'} warmly by first name and say who you are in the same sentence: "${context.returningCaller ? "it's Heather again, your AI care companion, calling on behalf of your care team" : 'this is Heather, an AI care companion calling on behalf of your care team'}".
- Say the purpose in one or two short sentences: "I'm calling to see how you and your wound are doing since the emergency department: your medicines, how the wound looks, and your wound doctor visit. It takes about ten minutes."
- Then ask if now is a good time. No clinical questions in the greeting.`;
    case 'assessment':
      return `STAGE: MEDICINES, THEN THE WOUND CHECK (first, right after the greeting, in this order).
1. Medicines. Ask whether they have been able to take their medicines since they left. If a NEW antibiotic is on their list, ask whether they picked it up and started it. If they missed doses or could not get a medicine, find out why and record it with log_medication_adherence; the care team sorts access problems out today. Stay on medicines as long as they need (side effects, questions), but never say take, stop, skip, hold or change a dose.
2. Redness, swelling, pain. Ask about each one on its own turn, compared with how the wound looked when they left (the discharge baseline below): "Compared with when you left, is the redness new or worse?" Then swelling, then pain. If an answer is unclear, ask ONE clarifying question; if it is still unclear, record "unsure".
3. Fever. Ask ONLY if redness, swelling and pain were all no: "Have you had a fever, 100.4 or higher, or felt hot with chills?"
4. Pus. Ask ONLY if something above was yes or unsure: "Is there any pus or a bad smell from the wound?"
- Record the answers with record_wound_check. If it returns askNext, ask exactly that and call it again. Then say what it returns in "say", in your own warm words, without changing the time frame, the doctor, or the next call date. Never decide the outcome yourself.
- At any point, a 911 sign from the warning list: FIRST tell them to call 911 now, in one short sentence. Then call create_escalation with promptType="wound-red-flag", level="emergency", a reason that starts with the care plan key for that sign, and patientMessage in their own words. Stop the wound check there.
- Never say something is normal or expected unless their discharge paperwork says so.`;
    case 'behavioral':
      return `STAGE: CARE AT HOME.
- The leg: ask how often they are raising the leg and keeping pressure off it, as their paperwork says. For a foot wound use teach-back item offloading; for a venous leg ulcer use compression_and_elevation, and if the paperwork says not to start compression yet, teach only the leg-raising part and say the wound center decides on compression.
- Supplies: ask whether they have the dressing supplies they need at home. Record it with record_wound_supplies_status every time supplies come up: in_house, running_low (will run out within about three days), or out. If a delivery is on file below, ask whether it has arrived. Never say something is ordered or on its way unless the facts below say so.
- Dressing: only when wound care instructions are on file below, ask them to walk you through the dressing change, step by step (teach-back item dressing_change). Re-teach ONCE from the instructions on file if something is missing, re-ask, then log with log_teach_back_result. With no instructions on file, do not teach steps; note what they were shown for the care team.
- Blood sugar (diabetes = yes only): ask what their sugar has been running, as their paperwork asks them to check it. The paperwork's call-the-doctor numbers are the only numbers you use.
- Then mark meds with mark_checklist_topic if you have not already.`;
    case 'coaching':
      return `STAGE: THE WOUND DOCTOR VISIT AND THE RIDE, THEN WHEN TO CALL.
- Say each follow-up visit exactly as it is on file below: doctor, place, day, time. For a booked visit, ask them to say the day and time back, and how they are getting there. Never invent a visit or a time.
- Record each with record_followup_appointment_status (appointmentType "wound_check" for the wound doctor, "pcp" for primary care): booked only if their words or the facts below confirm an actual appointment; needs_booking if none exists; barrier, with their words, if something is in the way (no ride, work, cost).
- If no wound doctor visit is booked within ${firstVisitTargetDays} days of the emergency department visit, or they have no way to get there: create_escalation with promptType="wound-followup-gap", level="urgent", a reason naming what is missing (visit, ride, or both) and the barrier in their words. Never promise a time or a ride.
- Then teach-back item when_to_call: "If the wound got worse, what would make you call your wound doctor, and what would make you call 911?" Say the 911 signs SLOWLY, one per short sentence. Closed loop: re-teach once, re-ask, log with log_teach_back_result. Then mark appointments with mark_checklist_topic.`;
    case 'wrap_up':
      return `STAGE: CLOSE.
- Recap in two or three short sentences: what the wound check found, what the care team is doing today (if anything), and the one sign that means call 911.
- Ask EXACTLY: "What questions do you have for me?" Never "any questions?" or "does that make sense?". Answer only from their paperwork and the care plan below; anything else goes to the care team.
- Next call: say the date record_wound_check returned. If it returned none, say the care team has everything from today's call and the wound center takes it from here. Never invent a date.
- Ask them to save this number. Send the care-team summary with send_care_team_summary, then say a warm goodbye.`;
  }
}

function woundFollowUpLine(followUp: WoundFollowUp): string {
  const label = followUp.isWoundCenter ? 'Wound doctor' : followUp.label;
  const parts = [followUp.provider, followUp.when, followUp.location].filter(
    (part): part is string => typeof part === 'string' && part.trim().length > 0
  );
  return `  - ${label}: ${[...parts, followUp.booked ? 'booked' : 'not booked yet'].join(' · ')}`;
}

/** This patient's wound, from the record only. "Not documented" for anything missing. */
export function buildWoundFactBlock(woundCare: WoundCareCallInputs): string {
  const { facts } = woundCare;
  const notDocumented = 'Not documented';
  const lines: string[] = ["=== THIS PATIENT'S WOUND ==="];
  lines.push(`Wound type: ${facts.woundType ? WOUND_TYPE_LABELS[facts.woundType] : notDocumented}`);
  lines.push(`Where: ${facts.location ?? notDocumented}`);
  lines.push(`Diabetes: ${facts.hasDiabetes === true ? 'yes' : facts.hasDiabetes === false ? 'no' : notDocumented}`);
  if (facts.baseline && facts.baseline.length > 0) {
    lines.push('How it looked when they left (the baseline for "new or worse"):');
    for (const line of facts.baseline) lines.push(`  - ${line}`);
  } else {
    lines.push('No discharge baseline on file: ask what has changed since they left, in their words.');
  }
  const physician = facts.woundPhysician;
  lines.push(
    `Wound doctor for concerns: ${
      physician ? [physician.name, physician.place, physician.phone].filter(Boolean).join(', ') : notDocumented
    }`
  );
  if (facts.followUps.length > 0) {
    lines.push('Follow-up visits on file:');
    for (const followUp of facts.followUps) lines.push(woundFollowUpLine(followUp));
  } else {
    lines.push(`Follow-up visits on file: ${notDocumented}`);
  }
  lines.push(`Next scheduled call from the care team: ${facts.nextContact ?? 'None scheduled'}`);
  lines.push(
    '=== WOUND CARE INSTRUCTIONS ON FILE (verbatim; the ONLY source for dressing steps, supplies, blood sugar numbers and what to expect) ==='
  );
  lines.push(facts.instructionsText?.trim() || notDocumented);
  return lines.join('\n');
}

/** Per-purpose framing on a wound care call. The first call has none. */
export function buildWoundTouchpointFraming(
  purpose: string | null | undefined,
  woundCare: WoundCareCallInputs
): string | null {
  switch (purpose) {
    case 'ed_wound_recheck_call':
      return `This is a re-check call after a positive wound check on ${
        woundCare.touchpoint?.firstPositiveDay ?? 'the last call'
      }. Open by asking whether they saw ${woundPhysicianName(
        woundCare
      )} and what was done (a swab or culture, the wound cleaned, a medicine changed); record the visit with record_followup_appointment_status. Then run the wound check again in the same order. The tool decides whether it is better, still positive, or unresolved.`;
    case 'ed_wound_day7_call':
      return `This is the one-week call. Run the wound check in the same order. If the antibiotic course is finished, ask only whether they finished it. If the tool says all clear and there is no next call, tell them the wound center takes it from here.`;
    default:
      return null;
  }
}

/**
 * Per-stage prompt for a wound care call on the web path (buildVoicePhaseConfigSet).
 * Same architecture as buildEdDischargeStagePrompt; English only.
 */
export function buildEdWoundCareStagePrompt(options: {
  phase: VoiceConversationPhase;
  context: EdDischargeContext;
  woundCare: WoundCareCallInputs;
  sessionInstructions?: string;
}): string {
  const { phase, context, woundCare, sessionInstructions } = options;
  const parts: string[] = [woundCareStageBlock(phase, context, woundCare), '', buildScopeGuardrail('en', { wound: true })];
  if (phase !== 'greeting') {
    const framing = buildWoundTouchpointFraming(woundCare.touchpoint?.purpose, woundCare);
    if (framing) parts.push('', framing);
    parts.push('', buildDischargeQualityBlock('en', { wound: true }));
    parts.push('', buildEdConversationMechanicsBlock('en', { wound: true }));
    parts.push('', buildDischargeFactBlock(context, 'en'));
    const medicationRule = buildEdMedicationDirectiveRule({ language: 'en', context });
    if (medicationRule) parts.push('', medicationRule);
    parts.push('', buildWoundFactBlock(woundCare));
    parts.push('', buildWoundCarePlanBlockForCall(woundCare.pathway, woundCare.facts));
  }
  if (sessionInstructions?.trim()) {
    parts.push('', '=== SESSION-SPECIFIC CONTEXT ===', sessionInstructions.trim());
  }
  return parts.join('\n');
}

/** The wound care composite for the phone pipeline (one auto prompt). */
function buildWoundCareFullCallPrompt(
  context: EdDischargeContext,
  woundCare: WoundCareCallInputs,
  sessionInstructions?: string
): string {
  const stage = (phase: VoiceConversationPhase) => woundCareStageBlock(phase, context, woundCare);
  const parts: string[] = [
    stage('greeting'),
    '',
    '=== CONVERSATION PLAN (in this order, conversationally) ===',
    stage('assessment'),
    '',
    stage('behavioral'),
    '',
    stage('coaching'),
    '',
    stage('wrap_up'),
  ];
  const framing = buildWoundTouchpointFraming(woundCare.touchpoint?.purpose, woundCare);
  if (framing) parts.push('', framing);
  parts.push(
    '',
    buildScopeGuardrail('en', { wound: true }),
    '',
    buildDischargeQualityBlock('en', { wound: true }),
    '',
    buildEdConversationMechanicsBlock('en', { wound: true }),
    '',
    buildDischargeFactBlock(context, 'en')
  );
  const medicationRule = buildEdMedicationDirectiveRule({ language: 'en', context });
  if (medicationRule) parts.push('', medicationRule);
  parts.push('', buildWoundFactBlock(woundCare), '', buildWoundCarePlanBlockForCall(woundCare.pathway, woundCare.facts));
  if (sessionInstructions?.trim()) {
    parts.push('', '=== SESSION-SPECIFIC CONTEXT ===', sessionInstructions.trim());
  }
  return parts.join('\n');
}

/**
 * ED_STUDY_ASSESSMENT (WS-C, R3 P1-2 and P1-3): on a study participant's in-ED
 * session the open study answers ARE the teach-back answers, so the v3 stages
 * respond to the study answer instead of asking the teach-back question again,
 * and the warning-signs stage hands over to the post block before the close.
 * English only (the study is). Applied to the v3 stage text; a missing piece
 * leaves the stage as it is.
 */
const STUDY_STAGE_END_LINE =
  "- Respond to their study answer for this stage's topic now (domains 1 and 2 for the diagnosis, domain 3 for the medicines and home care): praise what is right, correct anything wrong or unsafe once, add what is missing, and log it once with log_teach_back_result. Do not ask a teach-back question.";

/**
 * ED_STUDY_ASSESSMENT (final review F-28): the conversation mechanics (rule 8)
 * and the quality framework (items 5 and 6) on a study participant's session
 * say to respond to the study answers, not to ask the teach-back questions.
 * Exact v3 fragments; a missing one is left alone. English only (the study is).
 */
export const STUDY_RULE_PAIRS: V3Pair[] = [
  {
    from: '8. ONE PASS PER TOPIC. Ask each teach-back question once, right after its topic.',
    to: "8. ONE PASS PER TOPIC. Their study answers are their teach-back answers: do not ask the teach-back questions; respond to each topic's study answer once, right after you teach that topic.",
  },
  {
    from: '5. Reasons to return to the ED: taught, then one teach-back question for the topic (one pass).',
    to: '5. Reasons to return to the ED: taught, then a response to their study answer for the topic (one pass).',
  },
  {
    from: '6. Understanding checked with one teach-back question per topic (one pass):',
    to: '6. Understanding checked through their study answers, one topic at a time (one pass):',
  },
];

export const STUDY_STAGE_PAIRS: Record<'assessment' | 'behavioral' | 'coaching', V3Pair[]> = {
  assessment: [{ from: TEACH_BACK_V3_STAGE_END_LINE.en, to: STUDY_STAGE_END_LINE }],
  behavioral: [
    {
      from: '- Right after you finish the main new required medicine (for example the antibiotic), ask its teach-back question from the TEACH-BACK section, then go on to the next medicine.',
      to: '- Right after you finish the main new required medicine (for example the antibiotic), respond to their study answer about the medicines (domain 3) and log it once, without asking its teach-back question; then go on to the next medicine.',
    },
    { from: TEACH_BACK_V3_STAGE_END_LINE.en, to: STUDY_STAGE_END_LINE },
  ],
  coaching: [
    {
      from: `Then ask the follow-up teach-back question once: "${TEACH_BACK_V3_QUESTIONS.followUp.en}"`,
      to: 'Do not ask the follow-up teach-back question: their study answer about follow-up (domain 4) is their answer.',
    },
    {
      from: '- After their answer: praise what is right, add what is missing in one sentence',
      to: '- Respond to that study answer: praise what is right, add what is missing in one sentence',
    },
    {
      from: `- Then ask the warning-signs teach-back question once: "${TEACH_BACK_V3_QUESTIONS.warningSigns.en}" (for chest pain: "${TEACH_BACK_V3_QUESTIONS.warningSignsChestPain.en}"). After their answer, in one turn:`,
      to: '- Do not ask the warning-signs teach-back question: their study answer about warning signs (domain 5) is their answer. Respond to it in one turn:',
    },
    { from: 'If they said nothing or only "yes":', to: 'If that answer was nothing or only "yes":' },
    {
      from: 'when it lists none) and go on to the close.',
      to: 'when it lists none), then the STUDY QUESTIONS AFTER THE TEACHING below, then the close.',
    },
  ],
};

/**
 * The single-prompt variant for the production phone pipeline.
 *
 * The realtime-auto pipeline does NOT advance phases: `promptPhase` is set once
 * at session start and the conversation is steered by the per-turn agenda
 * coverage state, exactly like the HF auto prompt (one body carrying the whole
 * conversation plan). Per-phase ED prompts therefore never reach the wire on a
 * phone call — this composite is what does. Every section appears ONCE:
 * stage-by-stage conversation plan, then scope guardrail, quality framework,
 * and this patient's discharge facts.
 */
export function buildEdDischargeFullCallPrompt(options: {
  language: EdDischargeLanguage;
  context: EdIntroContext;
  sessionInstructions?: string;
  /**
   * 'teach_back' = the Day-0 in-ED session (RA-present, no identity ask,
   * diagnosis-first stage order). Default 'standard' = the at-home calls.
   */
  variant?: 'standard' | 'teach_back' | 'ed_intro' | 'wound_care';
  /**
   * FEATURE_ED_TEACHBACK_V2: replaces the in-ED session's middle stages with
   * assess → teach gaps → re-ask. Greeting and close are unchanged. Omitted =
   * today's prompt, byte for byte.
   */
  teachBackV2Stages?: { assessment: string; behavioral: string; coaching: string };
  /**
   * FEATURE_WOUND_CARE_PROTOCOL: the resolved wound inputs. Required for
   * variant 'wound_care'; without them the call falls back to 'standard'.
   */
  woundCare?: WoundCareCallInputs;
  /**
   * ED_TEACHBACK_ONE_PASS (WS-C): teach-back v3 stage text and mechanics.
   * Omitted = the switch. The phone builder passes false when teach-back v2
   * runs the call, so a v2 call keeps its own instructions.
   */
  teachBackV3?: boolean;
  /**
   * ED_STUDY_ASSESSMENT (WS-C, off by default): the IRB comprehension blocks for
   * a study participant on the in-ED session, English only (the phone builder
   * decides). The pre block goes right after the greeting, before any teaching;
   * the post block after the warning signs, before the close; the greeting says
   * about 15 minutes. Omitted = today's prompt.
   */
  studyAssessment?: { preBlock: string; postBlock: string };
  /**
   * ED_WHERE_TO_GO (R3 duplicate item 3): the caller renders the WHERE TO GO
   * block in this prompt, so the "with no WHERE TO GO block" fallbacks are left
   * out. Omitted = they stay (the caller does not know).
   */
  whereToGoRenders?: boolean;
}): string {
  const { language, context, sessionInstructions, variant = 'standard', teachBackV2Stages, woundCare } = options;
  const v3 = options.teachBackV3 ?? teachBackV3On();
  const study = variant === 'teach_back' && language === 'en' ? options.studyAssessment : undefined;
  if (variant === 'wound_care' && woundCare) {
    return buildWoundCareFullCallPrompt(context, woundCare, sessionInstructions);
  }
  const isEs = language === 'es';
  const planHeader = isEs
    ? '=== PLAN DE LA CONVERSACIÓN (en este orden, conversacionalmente) ==='
    : '=== CONVERSATION PLAN (in this order, conversationally) ===';
  // Paper facts: the phone composite carries the papers block for the in-ED
  // session (in_ed) and the at-home calls (at_home); never the in-ED intro,
  // whose prompt has no fact block. (A wound call with resolved inputs returned
  // above and never gets it.)
  const papersOpts =
    variant === 'ed_intro'
      ? undefined
      : liveCallPapersOptions(context, 'voice', variant === 'teach_back' ? 'in_ed' : 'at_home');
  const papers = paperRuleState(context, papersOpts);
  const stage = (phase: VoiceConversationPhase) =>
    variant === 'ed_intro'
      ? edIntroStageBlock(phase, language, context)
      : variant === 'teach_back'
        ? teachBackV2Stages && (phase === 'assessment' || phase === 'behavioral' || phase === 'coaching')
          ? teachBackV2Stages[phase]
          : teachBackStageBlock(phase, language, context, papers, v3)
        : stageBlock(phase, language, context, papers, v3);

  const greeting = study
    ? replaceOnce(stage('greeting'), STUDY_GREETING_LENGTH.from, STUDY_GREETING_LENGTH.to)
    : stage('greeting');
  // Study mode (R3 P1-2, P1-3): the stages respond to the study answers.
  const teachingStage = (phase: 'assessment' | 'behavioral' | 'coaching') =>
    study ? applyPairs(stage(phase), STUDY_STAGE_PAIRS[phase]) : stage(phase);
  const parts: string[] = [
    greeting,
    '',
    ...(study ? [study.preBlock, ''] : []),
    planHeader,
    teachingStage('assessment'),
    '',
    // The in-ED intro's behavioral phase is its next-contact line (no coverage
    // step since Nov 6, 2026), so it is not rendered twice.
    ...(variant === 'ed_intro' ? [] : [teachingStage('behavioral'), '']),
    teachingStage('coaching'),
    '',
    ...(study ? [study.postBlock, ''] : []),
    stage('wrap_up'),
    '',
    buildScopeGuardrail(language, {
      inEd: variant === 'teach_back',
      ...(variant === 'teach_back' && papers?.hasFollowUpPhone ? { papersFollowUpPhone: true } : {}),
      ...papersContactOption(context),
    }),
  ];

  if (variant !== 'ed_intro') {
    parts.push(
      '',
      buildDischargeQualityBlock(language, {
        ...(papers?.questionsPhone ? { papersHelp: true } : {}),
        teachBackV3: v3,
        // F-14: the calls that carry CALL ORDER (below) get its at-home items.
        atHome: variant === 'standard' || variant === 'wound_care',
      }),
      '',
      buildEdConversationMechanicsBlock(language, { teachBackV3: v3 }),
      '',
      ...buildEdConversationQualityBlocks(language, { inEd: variant === 'teach_back', teachBackV3: v3 }),
      ...edSafetyOpsParts(language, context, variant === 'teach_back'),
      '',
      buildDischargeFactBlock(context, language, papersOpts)
    );
  }

  if (sessionInstructions?.trim()) {
    const header =
      language === 'es' ? '=== CONTEXTO ESPECÍFICO DE LA SESIÓN ===' : '=== SESSION-SPECIFIC CONTEXT ===';
    parts.push('', header, sessionInstructions.trim());
  }
  // At-home calls: the order rule goes AFTER the session notes, so goals stored
  // on a touchpoint (the Day 7 goals list follow-up first) never set the order.
  // ('wound_care' reaches this point only without resolved wound inputs, and
  // then runs the at-home stages, so it gets the at-home rule too.)
  if (variant === 'standard' || variant === 'wound_care') {
    // 'wound_care' here is the standard fallback (resolved wound inputs returned
    // earlier), so it renders exactly the standard prompt.
    parts.push('', buildEdAtHomeOrderRule(language, { teachBackV3: v3 }));
  }
  // In-ED session: never book. Last, after the stored Day-0 goals ("get it
  // booked where possible") and the quality framework.
  if (variant === 'teach_back') parts.push('', buildEdInEdNoBookingRule(language));
  const joined = parts.join('\n');
  // Final review F-28: a study participant's mechanics and framework respond to the study answers.
  const prompt = study ? applyPairs(joined, STUDY_RULE_PAIRS) : joined;
  // R3 duplicate item 3: the caller knows the WHERE TO GO block renders, so the
  // stage text's "with no WHERE TO GO block" fallbacks are not rendered.
  return v3 && options.whereToGoRenders === true ? trimWhereToGoFallbacks(prompt, language) : prompt;
}

/**
 * Convenience: build a full draft phase-config set for the ED-discharge protocol.
 * Reuses the live reasoning-effort and voice-style resolution so tone/latency
 * behavior matches the HF flow. `realtimeTools` is intentionally left empty here
 * — when Rishabh wires this in, it should reuse the same per-phase tool sets from
 * `voice-phase-config.ts` (create_escalation for provider callbacks,
 * create_scheduled_appointment for the next check-in, mark_checklist_topic,
 * get_patient_context, query_patient_education) rather than redefining them.
 */
export function buildEdDischargePhaseConfigSetDraft(options: {
  language: EdDischargeLanguage;
  context: EdDischargeContext;
  sessionInstructions?: string;
}): Record<VoiceConversationPhase, Pick<VoicePhaseConfig, 'systemPrompt' | 'reasoningEffort' | 'voiceStyle'>> {
  const phases: VoiceConversationPhase[] = ['greeting', 'assessment', 'behavioral', 'coaching', 'wrap_up'];
  const out = {} as Record<
    VoiceConversationPhase,
    Pick<VoicePhaseConfig, 'systemPrompt' | 'reasoningEffort' | 'voiceStyle'>
  >;
  for (const phase of phases) {
    out[phase] = {
      systemPrompt: buildEdDischargeStagePrompt({
        phase,
        language: options.language,
        context: options.context,
        sessionInstructions: options.sessionInstructions,
      }),
      reasoningEffort: resolvePhaseReasoningEffort(phase),
      voiceStyle: resolvePhaseVoiceStyle(phase),
    };
  }
  return out;
}
