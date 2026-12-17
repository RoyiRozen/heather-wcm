/**
 * Papers-first call plan (WS-D): the fixed patient-facing lines the plan and its
 * module carry (PLAN Appendix C). English is the study wording; Spanish carries
 * the same meaning (O11). Never generated, never filled from model output except
 * the `{clinic}` and `{number}` slots, which only take values the validator kept
 * from the pages. Pure.
 */
import type { LocalizedText } from '../where-to-go/types';
import type { CallPlan } from './types';
import { PCP_WORDS, hasAnyPhrase } from './words';

/** L5, D7: a question about a home (CONTINUE) medicine. */
export const HOME_MEDICINES_NOTE: LocalizedText = {
  en: 'Keep taking your usual medicines the way you were before, unless your papers say otherwise. Your primary care doctor is the right person for questions about them.',
  es: 'Siga tomando sus medicinas de siempre como lo hacía antes, a menos que sus papeles digan otra cosa. Su médico de cabecera es la persona indicada para sus preguntas sobre ellas.',
};

/** The in-ED addition to L5 (5.1). */
export const HOME_MEDICINES_IN_ED_ADDITION: LocalizedText = {
  en: 'Or ask your nurse before you leave.',
  es: 'O pregúntele a su enfermera antes de irse.',
};

/** L7, D6: the patient always hears to see their primary care doctor; this form when the papers list another visit. */
export const PCP_FOLLOW_UP_LINE: LocalizedText = {
  en: 'Please also follow up with your primary care doctor, even if you have other visits planned.',
  es: 'Por favor, haga también una cita de seguimiento con su médico de cabecera, aunque tenga otras citas planeadas.',
};

/** L7 with no other visit to point at: the papers list no other visit and no primary care line (R3 F-27). */
export const PCP_FOLLOW_UP_LINE_ALONE: LocalizedText = {
  en: 'Please follow up with your primary care doctor.',
  es: 'Por favor, haga una cita de seguimiento con su médico de cabecera.',
};

/** The papers list a visit other than the primary care doctor: a clinic referral, or an appointment with someone else. */
export function planListsOtherVisit(plan: Pick<CallPlan, 'followUp'>): boolean {
  if (plan.followUp.referrals.some((r) => r.kind === 'clinic')) return true;
  return plan.followUp.appointments.some((a) => !a.with || !hasAnyPhrase(a.with, PCP_WORDS));
}

/**
 * R3 F-27 (lead decision): the primary care line the plan says, or null. D6 holds
 * (the patient always hears to see their primary care doctor), but L7's "even if
 * you have other visits planned" only when the papers list another visit. When
 * the papers' own primary care line (or a primary care appointment) is there and
 * nothing else is, that line already says it. With neither, the short form.
 */
export function pcpFollowUpLineFor(plan: Pick<CallPlan, 'followUp'>, language: 'en' | 'es'): string | null {
  if (planListsOtherVisit(plan)) return PCP_FOLLOW_UP_LINE[language];
  const pcpOnPapers =
    Boolean(plan.followUp.pcp.when) || plan.followUp.appointments.some((a) => Boolean(a.with) && hasAnyPhrase(a.with!, PCP_WORDS));
  return pcpOnPapers ? null : PCP_FOLLOW_UP_LINE_ALONE[language];
}

/** L8, D6: only when a patient navigator order is on the papers. */
export const NAVIGATOR_LINE: LocalizedText = {
  en: "Your papers show a referral to a patient navigator. That's someone from the emergency department who will call you in the next few days to help you book the visit, so please pick up when they call.",
  es: 'Sus papeles muestran una remisión a un navegador de pacientes. Es una persona del departamento de emergencias que lo llamará en los próximos días para ayudarle a programar la cita, así que por favor conteste cuando le llamen.',
};

/** L9, D6: a clinic referral on the papers. `number` only when printed on the papers. */
export function clinicReferralLine(clinic: string, number: string | undefined, language: 'en' | 'es'): string {
  if (language === 'es') {
    return number
      ? `Sus papeles muestran una remisión a ${clinic}. Es posible que la clínica lo llame, y usted también puede llamarles al ${number}.`
      : `Sus papeles muestran una remisión a ${clinic}. Es posible que la clínica lo llame, y usted también puede llamarles.`;
  }
  return number
    ? `Your papers show a referral to ${clinic}. The clinic may call you, and you can also call them at ${number}.`
    : `Your papers show a referral to ${clinic}. The clinic may call you, and you can also call them.`;
}

/** D3 catch-all, used when the where-to-go table is not loaded (the table's own `catchAll` wins). */
export const CATCH_ALL_FALLBACK: LocalizedText = {
  en: "This isn't the full list. Your discharge paperwork has other reasons to come back, and any new or worrying symptom is a reason to come back.",
  es: 'Esta no es la lista completa. Sus papeles de alta tienen otras razones para regresar, y cualquier síntoma nuevo o que le preocupe es una razón para regresar.',
};

/** D3 action for every condition, used when the table is not loaded (the table's own action wins). */
export const ER_ACTION_FALLBACK: LocalizedText = {
  en: "Go back to the emergency department. Call 911 if it is severe or you can't get there safely.",
  es: 'Regrese al departamento de emergencias. Llame al 911 si es grave o si no puede llegar de forma segura.',
};

/** D3 action for chest pain, used when the table is not loaded. */
export const ER_ACTION_CHEST_FALLBACK: LocalizedText = {
  en: 'Call 911. Do not drive yourself.',
  es: 'Llame al 911. No maneje usted mismo.',
};

/** The label of a plan with no detectable condition (the generic module's own default). */
export const GENERIC_PLAN_LABEL = 'Discharge instructions';

/** "will call you", "will contact you", "reach out to you", "lo llamará", "se comunicará con usted". */
const CONTACT_STATEMENT =
  /\b(?:call|calls|contact|contacts|phone|reach(?:es)?\s+out\s+to|get\s+in\s+touch\s+with)\s+you\b|\b(?:lo|la|le)\s+llamar[aá]n?\b|\bse\s+comunicar[aá]n?\s+con\s+usted\b/i;

/**
 * R3 F-06 (D6): the plan carries the papers' own statement that someone will
 * contact the patient: the patient navigator line (L8), a clinic referral (L9),
 * or a key point from the papers ("the ED or your doctor will contact you if the
 * antibiotic needs to change"). The fixed "never say anyone will call" rule then
 * gets its one exception; without such a line the rule is unchanged.
 */
export function callPlanCarriesPapersContactStatement(plan: CallPlan | null | undefined): boolean {
  if (!plan) return false;
  if (plan.followUp.referrals.some((r) => r.kind === 'patient_navigator' || r.kind === 'clinic')) return true;
  return plan.teachBack.topics.some((t) => t.keyPoints.some((k) => CONTACT_STATEMENT.test(k.text)));
}

/** The exception the fixed own-doctor rule gets when the papers say someone will contact them. */
export const PAPERS_CONTACT_EXCEPTION: LocalizedText = {
  en: ", unless their papers say so; then say it once, in the papers' words.",
  es: ', salvo que sus papeles lo digan; entonces dilo una vez, con las palabras de sus papeles.',
};
