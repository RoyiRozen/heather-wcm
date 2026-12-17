/**
 * WS-F standing rules for ED calls (ED pilot program 2026-10-16), behind
 * ED_SAFETY_OPS. One block, rendered right after the conversation craft, tone
 * and style blocks (and before the patient's facts) on the at-home and in-ED
 * ED prompts; never on the intro, the wound call or HF. Switch off = no block,
 * so every prompt is byte-identical to today (switch-off-byte-identical.test.ts).
 *
 * Lines (Appendix C):
 *  - in-ED close: the hours, once (L26, D8).
 *  - no texts (L19, F12): record it, say the line, calls continue.
 *  - one instruction at a time (D10, F11): overdose -> L17; "I'd rather go to
 *    the ED" -> L18 and stop; unsafe to drive -> 911; never three places in one
 *    turn; numbers only from the ones you were given.
 *  - acknowledge a stated plan (L15, F15); a retracted time gets one more ask
 *    (L25, F19).
 * Later WS-F items add their lines here (one instruction at a time, safe daily
 * limits pointer, acknowledging a plan, a retracted time).
 */
import { isEdSafetyOpsEnabled } from '../../../../../packages/triage/src/ed-pilot/settings';
import { buildEdHoursLine, parseEdActiveHours, type EdActiveHours } from '../../../../../packages/triage/src/ed-pilot/hours';
import { ED_NO_TEXTS_LINE_EN, ED_NO_TEXTS_LINE_ES } from '../../../../../packages/triage/src/ed-pilot/safety-texts';
import { ED_POISON_CONTROL_LINE_EN, ED_POISON_CONTROL_LINE_ES } from '../../../../../packages/triage/src/ed-pilot/overdose-text';

/** L19 rule, calls and texts alike. */
function noTextsRule(lang: EdRulesLanguage): string {
  return lang === 'es'
    ? `- SIN MENSAJES DE TEXTO: si pide que no le escriban, llama a record_contact_preferences con texts false y di: "${ED_NO_TEXTS_LINE_ES}" Las llamadas siguen.`
    : `- NO TEXTS: if they ask you not to text them, call record_contact_preferences with texts false, then say: "${ED_NO_TEXTS_LINE_EN}" Calls continue.`;
}

/** L17 / L18 (D10). */
// L17 lives with the overdose check (packages/triage/src/ed-pilot/overdose-text.ts).
export { ED_POISON_CONTROL_LINE_EN, ED_POISON_CONTROL_LINE_ES };
export const ED_RATHER_GO_TO_ED_LINE_EN = "That's fine. Please go now. If you feel unsafe to drive, call 911.";
const ED_RATHER_GO_TO_ED_LINE_ES = 'Está bien. Por favor, vaya ahora. Si no se siente seguro para manejar, llame al 911.';

/** D10, F11: one action per turn. In the ED the one action is the nurse. */
function oneInstructionRule(lang: EdRulesLanguage, inEd: boolean): string {
  if (lang === 'es') {
    return (
      '- UNA INSTRUCCIÓN A LA VEZ: cuando le digas qué hacer por un síntoma o un medicamento, da una sola acción principal en ese turno (puede seguirle "llame al 911 si empeora o no puede llegar de forma segura", nada más); nunca nombres dos o tres lugares a los que ir o llamar en ese turno. ' +
      (inEd
        ? 'Mientras siga en urgencias, la única acción es decírselo ahora a su enfermera o a su médico. '
        : `Si tomó demasiado acetaminofén (Tylenol): di "${ED_POISON_CONTROL_LINE_ES}". Si tomó demasiado de otro medicamento: dile que deje de tomarlo y llame ahora al consultorio de su médico (CANTIDADES DE MEDICAMENTO). Si prefiere ir directo a urgencias, está bien: di "${ED_RATHER_GO_TO_ED_LINE_ES}" y no agregues nada más (ni su médico, ni volver a insistir con Control de Envenenamientos). Si no se siente seguro para manejar: el 911. `) +
      'Di números de teléfono solo de los que te dieron, tal como están escritos (Control de Envenenamientos es siempre el 1-800-222-1222; emergencias, el 911).'
    );
  }
  return (
    '- ONE INSTRUCTION AT A TIME: when you tell them what to do about a symptom or a medicine, give one main action in that turn (it may be followed by "call 911 if it gets severe or you can\'t get there safely", nothing else); never name two or three places to go or call in that turn. ' +
    (inEd
      ? 'While they are still in the emergency department, the one action is to tell their nurse or doctor now. '
      : `If they took too much acetaminophen (Tylenol): say "${ED_POISON_CONTROL_LINE_EN}" Too much of another medicine: tell them to stop taking it and call their doctor's office now (MEDICINE AMOUNTS). If they would rather go straight to the emergency department, that's fine: say "${ED_RATHER_GO_TO_ED_LINE_EN}" and stop (do not add their doctor's office, and do not push Poison Control again). If they feel unsafe to drive: 911. `) +
    'Say a phone number only if it was given to you, exactly as written (Poison Control is always 1-800-222-1222; emergencies are 911).'
  );
}

/** L15 / L25 (6.6.9). */
export const ED_PLAN_ACK_LINE_EN = 'That sounds like a good plan.';
export const ED_RETRACTED_TIME_LINE_EN = "No problem. What's a better time for that call?";

/**
 * L15 and L25. L25 is about the time of OUR next call (S28, F19: "9 AM Sunday,
 * actually this phone will be off"), never a visit to book: the in-ED session
 * books nothing and does not ask about their availability for a visit (R3
 * P2-10), but it can still settle when Heather calls next.
 */
function conversationFixRules(lang: EdRulesLanguage): string[] {
  if (lang === 'es') {
    return [
      '- RECONOCE SU PLAN: cuando le cuente su propio plan (por ejemplo "voy a llamar a mi médico de cabecera para una cita la próxima semana"), reconócelo en una frase corta antes de seguir: "Me parece un buen plan." (o un eco corto y concreto de su plan).',
      '- UNA HORA QUE RETIRA: si retira la hora que le dio para nuestra próxima llamada (por ejemplo "ese día el teléfono va a estar apagado"), pide otra hora una sola vez: "No hay problema. ¿Qué hora le queda mejor para esa llamada?"',
    ];
  }
  return [
    `- ACKNOWLEDGE THEIR PLAN: when they tell you their own plan (for example "I'm going to call my primary care doctor and get an appointment next week"), acknowledge it in one short sentence before you move on: "${ED_PLAN_ACK_LINE_EN}" (or a short, specific echo of it).`,
    `- A TIME THEY TAKE BACK: if they take back the time they gave you for our next call (for example "this phone will be off then"), ask for another time once: "${ED_RETRACTED_TIME_LINE_EN}"`,
  ];
}

/** R3 P2-17: on a call, 911 is said the way every other block says it. */
const SAY_911_EN = '- SAYING 911: on this call, say it as "nine-one-one".';
const SAY_911_ES = '- DECIR 911: en esta llamada, dilo como "nueve-uno-uno".';

/**
 * R3 P2-16: the warning-sign line (L24) is three sentences; the texting rules
 * allow two. A fixed safety line is sent as written.
 */
const FIXED_SAFETY_TEXT_EN =
  '- FIXED SAFETY LINES BY TEXT: a warning-sign line ("... is one of the warning signs on your list. Please go back to the emergency department now. If it becomes severe, call 911.") or a 911 line is sent as written, even though it is three sentences; it is the whole reply.';
const FIXED_SAFETY_TEXT_ES =
  '- LÍNEAS FIJAS DE SEGURIDAD POR MENSAJE: una línea de señal de alarma ("... es una de las señales de alarma de su lista. Por favor, regrese a la sala de emergencias ahora. Si se vuelve grave, llame al 911.") o una línea del 911 se envía tal como está, aunque tenga tres oraciones; es toda la respuesta.';

/** WS-F lines for the ED text prompt (ed-sms-prompt.ts). [] when the switch is off. */
export function edSmsSafetyOpsLines(lang: EdRulesLanguage): string[] {
  if (!isEdSafetyOpsEnabled()) return [];
  return [noTextsRule(lang), oneInstructionRule(lang, false), lang === 'es' ? FIXED_SAFETY_TEXT_ES : FIXED_SAFETY_TEXT_EN];
}

export type EdRulesLanguage = 'en' | 'es';

function hoursOf(hours: EdActiveHours | null | undefined): EdActiveHours {
  return hours ? parseEdActiveHours(JSON.stringify(hours)) : parseEdActiveHours(null);
}

/** "de 9am a 9pm" for the Spanish line. */
function formatHoursEs(hours: EdActiveHours): string {
  return buildEdHoursLine(hours).match(/from (.+?) to (.+?)\./)?.slice(1, 3).join(' a ') ?? '9am a 9pm';
}

/**
 * L26 in the language of the call. Polish round 5 N-18: when the session runs
 * outside the hours (after 9pm or before 9am), the line starts with "After this session," so
 * it never sounds as if Heather is available right now.
 */
export const ED_HOURS_AFTER_SESSION_LEAD = { en: 'After this session, ', es: 'Después de esta sesión, ' } as const;

export function edHoursLine(lang: EdRulesLanguage, hours?: EdActiveHours | null, options: { afterHoursNow?: boolean } = {}): string {
  const h = hoursOf(hours);
  const line =
    lang === 'es'
      ? `Estoy disponible de ${formatHoursEs(h)}. Fuera de ese horario, si pasa algo grave, llame al 911 o vaya a la sala de emergencias.`
      : buildEdHoursLine(h);
  if (!options.afterHoursNow) return line;
  // "I'm available" / "Estoy disponible" -> "After this session, I'm available" / "Después de esta sesión, estoy disponible".
  return `${ED_HOURS_AFTER_SESSION_LEAD[lang]}${lang === 'es' ? line.charAt(0).toLowerCase() : line.charAt(0)}${line.slice(1)}`;
}

export function buildEdSafetyOpsRulesBlock(
  lang: EdRulesLanguage,
  options: {
    inEd: boolean;
    hours?: EdActiveHours | null;
    /**
     * R2 P2-17: false when the call's tool list has no record_contact_preferences
     * (the staged phase prompts: web voice and staged phone calls), so the
     * prompt never names a tool the call cannot run. Default true (the phone's
     * one auto prompt, which registers it).
     */
    noTextsTool?: boolean;
    /** Polish round 5 N-18: the session runs outside the ED hours (the in-ED HOURS line says "After this session"). */
    afterHoursNow?: boolean;
  }
): string | null {
  if (!isEdSafetyOpsEnabled()) return null;
  const lines: string[] = [
    oneInstructionRule(lang, options.inEd),
    ...(options.noTextsTool === false ? [] : [noTextsRule(lang)]),
    ...conversationFixRules(lang),
    lang === 'es' ? SAY_911_ES : SAY_911_EN,
  ];
  if (options.inEd) {
    lines.push(
      lang === 'es'
        ? `- HORARIO (una sola vez, en el cierre, en su propio turno después de los otros turnos del cierre y antes de despedirse): di "${edHoursLine('es', options.hours, { afterHoursNow: options.afterHoursNow })}"`
        : `- HOURS (once, at the close, in its own turn after the other close turns and before your goodbye): say "${edHoursLine('en', options.hours, { afterHoursNow: options.afterHoursNow })}"`
    );
  }
  if (!lines.length) return null;
  const header = lang === 'es' ? '=== REGLAS DE SEGURIDAD Y OPERACIÓN ===' : '=== SAFETY AND OPERATIONS RULES ===';
  return [header, ...lines].join('\n');
}
