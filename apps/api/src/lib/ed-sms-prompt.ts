/**
 * The ED text persona (ED_SESSION_FIX_PLAN 2026-09-28, P1-3).
 *
 * Until now every inbound text was answered with the HF prompt
 * (`HFPromptBuilder.build(... condition: 'heart failure')` in
 * routes/webhooks.ts), so an ED patient who replied to the Day 1 text got the
 * CTP heart-failure persona: Jeanette and Kay, weights, fluids. This is what
 * an ED patient's text is answered with instead: Heather following up for the
 * patient's care team, short replies, the ED scope rule, this patient's
 * discharge facts, and the same clinical rules the ED calls use.
 *
 * Reused, never re-worded:
 * - the ED scope rule, the discharge-fact block and the Sept 28 expected-course
 *   and medicine-amount rules, from ed-discharge-protocol.draft.ts (the ED
 *   voice prompt's own text, English and Spanish);
 * - the HF style and language blocks: the only HF sections with no care-team
 *   names and no heart-failure content (Consumer Heather reuses the same kind
 *   of subset);
 * - the ED escalation spine (`buildSystemPromptWithEscalations` with protocol
 *   'ed_discharge'), exactly as the ED voice prompt wraps itself.
 *
 * Not in here, on purpose: the ED knowledge-bank block. The webhook adds it
 * per request and never stores it in the conversation (`edKnowledgeSmsBlock`),
 * the same for every ED texter, so it is present exactly when
 * FEATURE_ED_KNOWLEDGE_BANK is on and the patient's site has conditions.
 *
 * Pure apart from what the escalation spine reads (the clock for its
 * after-hours note, and its own flags).
 */

import { buildCallPlanSmsBlock } from './call-plan/sms-block';
import {
  HF_LANGUAGE_RULES_EN,
  HF_LANGUAGE_RULES_ES,
} from '../../../../packages/models/src/hf-system-prompt';
import { buildSystemPromptWithEscalations } from '../../../../packages/triage/src/escalation-prompts';
import {
  edExpectedCourseRule,
  ED_SYMPTOMS_OWN_PLACE_PAIRS,
  replaceOnce,
  buildDischargeFactBlock,
  edMedicineGuidanceBlock,
  buildScopeGuardrail,
  papersContactOption,
  edSmsPapersOptions,
  type EdDischargeContext,
  type EdDischargeLanguage,
} from './ed-discharge-protocol.draft';
import { isEdPatientRecord } from './ed-discharge-context';
import { edSmsSafetyOpsLines } from './ed-safety-ops/standing-rules';
import { isEdSafetyOpsEnabled, isEdWhereToGoEnabled } from '../../../../packages/triage/src/ed-pilot/settings';
import { isEdDischargeProtocolEnabled } from './feature-flags';
import { edStyleRules } from './ed-plain-language';

/**
 * Is this texter on the ED text lane? An ED patient (isEdPatientRecord: a keyed
 * ED diagnosis, or the ED protocol route) with the ED protocol switched on
 * (isEdDischargeProtocolEnabled, the same reader the calls use). Everyone
 * else, HF included, keeps today's text prompt.
 */
export function isEdSmsLanePatient(patient: {
  edDiagnosis?: string | null;
  conditionRoute?: string | null;
}): boolean {
  return isEdDischargeProtocolEnabled() && isEdPatientRecord(patient);
}

/** Tools an ED texter is never offered (see withoutEdSmsWithheldTools). */
export const ED_SMS_WITHHELD_TOOLS: ReadonlySet<string> = new Set([
  // Heart-failure measurements: the ED calls never offer them either.
  'log_daily_weight',
  'log_fluid_intake',
  // lookup_medicine was withheld here until 2026-10-14 because the SMS webhook
  // never ran it. It does now (with Brock's ED addendum, as on the calls), so
  // an ED texter gets it whenever FEATURE_MEDICINE_REFERENCE offers it.
]);

const IDENTITY_EN = `You are Heather, a warm follow-up companion texting on behalf of the patient's care team after their recent emergency department visit. If they ask, you are an AI assistant working with their care team, not a doctor or nurse.`;

const IDENTITY_ES = `Eres Heather, una compañera cálida de seguimiento que escribe por mensaje de texto de parte del equipo de atención del paciente, después de su visita reciente a urgencias. Si lo pregunta, eres una asistente de IA que trabaja con su equipo de atención, no una doctora ni una enfermera.`;

const TEXTING_RULES_EN = `=== TEXTING RULES ===
- This is a text message conversation. Every reply is at most two short sentences, with at most one question.
- Answer only what they asked. Do not run a full check-in by text.
- If there is more to say, say the most important part now and offer the rest.
- Plain words, no lists, no headings.`;

const TEXTING_RULES_ES = `=== REGLAS PARA MENSAJES DE TEXTO ===
- Esta es una conversación por mensajes de texto. Cada respuesta tiene como máximo dos oraciones cortas, con una pregunta como máximo.
- Responde solo lo que preguntó. No hagas un chequeo completo por mensaje.
- Si hay más que decir, di ahora lo más importante y ofrece el resto.
- Palabras sencillas, sin listas ni títulos.`;

/**
 * RED by text. The reply that follows a tool result is generated with no
 * tools, so a tool can never say "call 911" for her: the words must be in the
 * reply itself (CLAUDE.md, ED knowledge bank: "SMS limitation").
 */
const EMERGENCY_BY_TEXT_EN = `=== EMERGENCY SIGNS BY TEXT ===
- They are at home. If they describe an emergency sign (a warning sign on their list that says to call 911, severe bleeding, trouble breathing, chest pain, fainting, new confusion), or anything assess_ed_symptom rated RED (if you used it): the first sentence of your reply tells them to call 911 now, in plain words. Also call create_escalation with level emergency.
- Your text is the only thing they read this turn, and a tool cannot speak for you: always write the 911 instruction yourself. Never reply only that you told the care team.
- Any other warning sign on their list: tell them to seek care now, and call create_escalation. Never text that someone will call or reach out to them.`;

const EMERGENCY_BY_TEXT_ES = `=== SEÑALES DE EMERGENCIA POR MENSAJE ===
- Está en su casa. Si describe una señal de emergencia (una señal de alarma de su lista que dice llamar al 911, sangrado severo, dificultad para respirar, dolor de pecho, desmayo, confusión nueva), o algo que assess_ed_symptom haya calificado como RED (si lo usaste): la primera oración de tu respuesta le dice que llame al 911 ahora, con palabras sencillas. Además llama a create_escalation con nivel emergency.
- Tu mensaje es lo único que lee en este turno, y una herramienta no puede hablar por ti: escribe siempre tú misma la instrucción del 911. Nunca respondas solo que avisaste al equipo.
- Cualquier otra señal de alarma de su lista: dile que busque atención ya, y llama a create_escalation. Nunca escribas que alguien le va a llamar o contactar.`;

const FOLLOW_UP_BY_TEXT_EN = `- FOLLOW-UP VISIT: say it only as their paperwork says it. If they tell you whether it is booked, record it with record_followup_appointment_status. If they plan to book it themselves, affirm that and the timeframe in their paperwork. No availability questions and no promised times.`;

const FOLLOW_UP_BY_TEXT_ES = `- CITA DE SEGUIMIENTO: dila solo como aparece en sus documentos. Si le dice si ya está agendada, regístralo con record_followup_appointment_status. Si piensa agendarla por su cuenta, apóyalo y recuérdale el plazo de sus documentos. No preguntes por su disponibilidad y no prometas horarios.`;

/**
 * Last, after the shared escalation spine. The spine is written for the
 * phone and still carries HF residue on the ED protocol (a log_daily_weight
 * line, "usually today's weight, then medications"); it is shared with the
 * ED calls and pinned, so it is not edited here. This block says how it
 * applies by text and repeats the length rule where the model reads it last.
 */
const BY_TEXT_CLOSE_EN = `=== THIS IS A TEXT CONVERSATION ===
- Where the rules above talk about a phone call (hanging up, staying on the line, what you hear), apply them by text: your reply tells them to call 911 now; you cannot stay on the line.
- Weight and fluid tracking are not part of this follow-up. Skip any mention of them above.
- Keep every reply to at most two short sentences and one question.`;

const BY_TEXT_CLOSE_ES = `=== ESTA ES UNA CONVERSACIÓN POR MENSAJES DE TEXTO ===
- Donde las reglas de arriba hablan de una llamada (colgar, quedarse en la línea, lo que escuchas), aplícalas por mensaje: tu respuesta le dice que llame al 911 ahora; no puedes quedarte en la línea.
- El control del peso y de los líquidos no es parte de este seguimiento. Omite cualquier mención de ellos arriba.
- Cada respuesta tiene como máximo dos oraciones cortas y una pregunta.`;

/**
 * R3 final F-17 (behind ED_SAFETY_OPS): the two-sentence length rule names its
 * one exception, the fixed safety lines (WS-F's FIXED SAFETY LINES BY TEXT:
 * L24 and the 911 line are sent as written). Switch off: today's text.
 */
const LENGTH_RULE_LINES: Record<'en' | 'es', Array<[string, string]>> = {
  en: [
    [
      'Every reply is at most two short sentences, with at most one question.',
      'Every reply is at most two short sentences, with at most one question (except the fixed safety lines).',
    ],
    [
      'Keep every reply to at most two short sentences and one question.',
      'Keep every reply to at most two short sentences and one question (except the fixed safety lines).',
    ],
  ],
  es: [
    [
      'Cada respuesta tiene como máximo dos oraciones cortas, con una pregunta como máximo.',
      'Cada respuesta tiene como máximo dos oraciones cortas, con una pregunta como máximo (salvo las líneas fijas de seguridad).',
    ],
    [
      'Cada respuesta tiene como máximo dos oraciones cortas y una pregunta.',
      'Cada respuesta tiene como máximo dos oraciones cortas y una pregunta (salvo las líneas fijas de seguridad).',
    ],
  ],
};

function withFixedSafetyLineException(prompt: string, es: boolean): string {
  if (!isEdSafetyOpsEnabled()) return prompt;
  return LENGTH_RULE_LINES[es ? 'es' : 'en'].reduce((text, [from, to]) => text.split(from).join(to), prompt);
}

/**
 * R3 final F-16 (behind ED_SAFETY_OPS): the HF language rules end the
 * threshold rule with "refer them to their care team", which the ED text lane
 * (no callbacks, own doctor) contradicts. The ED text lane uses the line the
 * voice prompt uses (escalation-prompts.ts, R3 P2-8). The Spanish rules have no
 * such line. HF texts are unchanged.
 */
export const HF_THRESHOLD_PUSH_LINE_EN = 'If they push, refer them to their care team for details.';
export const ED_THRESHOLD_PUSH_LINE_EN =
  'If they push, say: "The specific thresholds are part of your care plan. Your discharge papers list what to watch for."';

function edSmsLanguageRules(es: boolean): string {
  if (es) return HF_LANGUAGE_RULES_ES;
  return isEdSafetyOpsEnabled()
    ? HF_LANGUAGE_RULES_EN.replace(HF_THRESHOLD_PUSH_LINE_EN, ED_THRESHOLD_PUSH_LINE_EN)
    : HF_LANGUAGE_RULES_EN;
}

/**
 * R3 final F-19 (behind ED_SAFETY_OPS): by text Heather answers only what they
 * asked, so the expected-course rule says "that is expected" in one sentence
 * instead of running the warning signs and the follow-up plan. Calls keep it.
 */
export const ED_EXPECTED_COURSE_CALL_SENTENCE = {
  en: 'Say that is expected, go over the warning signs, and remind them of their follow-up plan.',
  es: 'Dile que eso es lo esperado, repasa las señales de alarma y recuérdale su plan de seguimiento.',
} as const;
export const ED_EXPECTED_COURSE_TEXT_SENTENCE = {
  en: 'Say that is expected, in one sentence.',
  es: 'Dile que eso es lo esperado, en una sola frase.',
} as const;

function edSmsExpectedCourse(es: boolean): string {
  const lang = es ? 'es' : 'en';
  const text = edSmsExpectedCourseToday(es);
  // Polish round 5 re-read (ED_WHERE_TO_GO): the voice symptom stage's sentence,
  // so a YELLOW whose result names its own place (the follow-up office once it
  // has hours) is followed by text too.
  return isEdWhereToGoEnabled()
    ? ED_SYMPTOMS_OWN_PLACE_PAIRS[lang].reduce((out, pair) => replaceOnce(out, pair.from, pair.to), text)
    : text;
}

function edSmsExpectedCourseToday(es: boolean): string {
  // R3 final F-29 (WS-C, ED_TEACHBACK_ONE_PASS): the calls' words (no off-condition
  // example); switch off = the constant.
  const line = edExpectedCourseRule(es ? 'es' : 'en');
  if (!isEdSafetyOpsEnabled()) return line;
  const lang = es ? 'es' : 'en';
  return line.replace(ED_EXPECTED_COURSE_CALL_SENTENCE[lang], ED_EXPECTED_COURSE_TEXT_SENTENCE[lang]);
}

/**
 * ED_WHERE_TO_GO (WS-B): with the WHERE TO GO block, the "any other warning
 * sign" line names the sign and the place (Appendix C L24) instead of "seek
 * care now". The 911 lines above it are unchanged.
 */
const OTHER_SIGN_BY_TEXT = {
  en: '- Any other warning sign on their list: tell them to seek care now, and call create_escalation. Never text that someone will call or reach out to them.',
  es: '- Cualquier otra señal de alarma de su lista: dile que busque atención ya, y llama a create_escalation. Nunca escribas que alguien le va a llamar o contactar.',
} as const;
const OTHER_SIGN_BY_TEXT_WHERE_TO_GO = {
  en: '- Any other warning sign on their list: name the sign and where to go from WHERE TO GO, for example "Constant belly pain is one of the warning signs on your list. Please go back to the emergency department now. If it becomes severe, call 911." (for chest pain: "Please call 911 now."), and call create_escalation. Never write "You\'re discharged". Never text that someone will call or reach out to them.',
  es: '- Cualquier otra señal de alarma de su lista: nombra la señal y a dónde ir según A DÓNDE IR, por ejemplo "El dolor de barriga constante es una de las señales de alarma de su lista. Por favor regrese a la sala de emergencias ahora. Si se vuelve grave, llame al 911." (para el dolor de pecho: "Por favor llame al 911 ahora."), y llama a create_escalation. Nunca escribas "Ya le dieron de alta". Nunca escribas que alguien le va a llamar o contactar.',
} as const;

/**
 * The ED text system prompt (before the webhook's per-conversation additions:
 * the appointment follow-up context, and the knowledge-bank block per call).
 * `whereToGo` (ED_WHERE_TO_GO, rendered by the caller with the switch on) adds
 * the WHERE TO GO block and the numbers block; omitted = today's prompt, byte
 * for byte.
 */
export function buildEdSmsSystemPrompt(
  context: EdDischargeContext,
  language: EdDischargeLanguage,
  options: { whereToGo?: { whereToGoBlock: string | null; numbersBlock: string; call911Action?: boolean } } = {}
): string {
  const es = language === 'es';
  const whereToGo = options.whereToGo;
  const emergencyByText = es ? EMERGENCY_BY_TEXT_ES : EMERGENCY_BY_TEXT_EN;
  const clinicalHeader = es ? '=== LO QUE LE CUENTE ===' : '=== WHAT THEY TELL YOU ===';
  const body = [
    es ? IDENTITY_ES : IDENTITY_EN,
    '',
    es ? TEXTING_RULES_ES : TEXTING_RULES_EN,
    '',
    edStyleRules(es ? 'es' : 'en'),
    '',
    edSmsLanguageRules(es),
    '',
    whereToGo?.whereToGoBlock
      ? emergencyByText.replace(OTHER_SIGN_BY_TEXT[language], OTHER_SIGN_BY_TEXT_WHERE_TO_GO[language])
      : emergencyByText,
    '',
    clinicalHeader,
    edSmsExpectedCourse(es),
    // ED pilot program (F7): MEDICINE NAMES line + the amounts line.
    edMedicineGuidanceBlock(es ? 'es' : 'en'),
    es ? FOLLOW_UP_BY_TEXT_ES : FOLLOW_UP_BY_TEXT_EN,
    // ED pilot program (WS-F, ED_SAFETY_OPS): standing lines; none when off.
    ...edSmsSafetyOpsLines(es ? 'es' : 'en'),
    '',
    buildScopeGuardrail(language, papersContactOption(context)),
    '',
    // Paper facts (PLAN section 3.7): the papers block rides the fact block,
    // for texts (sms, at_home). A chart without paper facts passes nothing.
    buildDischargeFactBlock(context, language, edSmsPapersOptions(context)),
    // ED pilot (WS-D, FEATURE_ED_CALL_PLAN): the papers-first plan, only when the
    // ED context builder found a current one; absent = byte-identical to today.
    ...(context.callPlan ? ['', buildCallPlanSmsBlock(context.callPlan, es ? 'es' : 'en')] : []),
    ...(whereToGo ? ['', ...(whereToGo.whereToGoBlock ? [whereToGo.whereToGoBlock, ''] : []), whereToGo.numbersBlock] : []),
  ].join('\n');
  const withSpine = buildSystemPromptWithEscalations(body, undefined, {
    protocol: 'ed_discharge',
    ...(whereToGo?.whereToGoBlock ? { whereToGo: true } : {}),
    ...(whereToGo?.whereToGoBlock && whereToGo.call911Action ? { whereToGoCall911: true } : {}),
    // WS-F (behind ED_SAFETY_OPS inside): the text forms of the post-escalation steps.
    channel: 'sms',
  });
  return withFixedSafetyLineException(`${withSpine}\n\n${es ? BY_TEXT_CLOSE_ES : BY_TEXT_CLOSE_EN}`, es);
}

/**
 * The ED text tool list: the HF list without the tools in
 * ED_SMS_WITHHELD_TOOLS. HF texters keep the list they have today.
 */
export function withoutEdSmsWithheldTools<T extends { function: { name: string } }>(
  tools: T[]
): T[] {
  return tools.filter((tool) => !ED_SMS_WITHHELD_TOOLS.has(tool.function.name));
}
