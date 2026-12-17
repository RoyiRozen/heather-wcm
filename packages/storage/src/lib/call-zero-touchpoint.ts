/**
 * Call 0 — screening / onboarding touchpoint (Block 12, 2026-08-18).
 *
 * Brock's spec (Aug 14): a SHORT first touchpoint, ideally while the medic is
 * still present. Contents: confirm this number reaches the patient; ask them to
 * save it ("this is Heather from the Community Tele-Paramedicine program");
 * capture preferences — voice vs text, how often is okay, best time of day; one
 * line on what Heather does and what she shares with the care team; goodbye.
 *
 * Shared definition, imported by the preset seed (CTP tiers, and the ED preset
 * as an optional arm) so both arms carry the identical touchpoint. Everything
 * the patient answers is written back to their contact preferences by the
 * record_contact_preferences tool, and the scheduler applies them to the rest
 * of the protocol (packages/scheduler/src/apply-contact-preferences.ts).
 *
 * The script is rendered AT CALL TIME from the patient's current preferences,
 * so anything already recorded (ED enrollment collects prefs in-form) is
 * skipped — never double-ask.
 */
import {
  capturedContactPreferenceKeys,
  type ContactTimingPrefs,
} from '../../../scheduler/src/scheduling-preferences';
import type { NewProtocolTouchpoint } from '../schema';

/** The shape the preset seed passes to createWithTouchpoints. */
export type SeedTouchpoint = Omit<NewProtocolTouchpoint, 'templateId'>;

export const CALL_ZERO_VARIANT = 'call_0';
export const ED_INTRO_VARIANT = 'ed_intro';
/**
 * The ED wound care call (FEATURE_WOUND_CARE_PROTOCOL). A fourth ED call
 * variant beside standard, teach_back and ed_intro. NOT a call-0 variant:
 * isCallZeroVariant stays false for it, so it runs the full identity-gated
 * wound check, never the short onboarding script.
 */
export const WOUND_CARE_VARIANT = 'wound_care';
export const CALL_ZERO_PURPOSE = 'call_0_onboarding';

export function isCallZeroVariant(variant: string | null | undefined): boolean {
  return variant === CALL_ZERO_VARIANT || variant === ED_INTRO_VARIANT;
}

export const CALL_ZERO_CHECKLIST = [
  { key: 'identity_verified', label: 'Patient identity verified (name/DOB)', required: true },
  { key: 'number_confirmed', label: 'Confirmed this number reaches the patient', required: true },
  { key: 'contact_saved', label: 'Patient asked to save Heather’s number', required: false },
  { key: 'contact_prefs_captured', label: 'Contact preferences captured (channel / frequency / best time)', required: true },
  { key: 'purpose_explained', label: 'One line on what Heather does and shares with the care team', required: true },
];

export const ED_INTRO_CHECKLIST = [
  ...CALL_ZERO_CHECKLIST.filter((item) => item.key !== 'identity_verified'),
  {
    key: 'coverage_confirmed',
    label: "Coverage confirmed in the patient's words",
    required: false,
  },
  {
    key: 'same_day_call_expected',
    label: 'Patient told Heather calls this evening (or tomorrow morning) and why',
    required: true,
  },
];

const DEFAULT_PROGRAM = {
  en: 'the Community Tele-Paramedicine program',
  es: 'el programa de Tele-Paramedicina Comunitaria',
};

/** The first call after enrollment never rings sooner than this many minutes
 *  after it, and a heads-up text goes first (Royi, 2026-10-15). Enforced at
 *  assignment by `applyEnrollmentContactTiming` (packages/scheduler); the QR
 *  sign-up call uses the same number. Not clamped into the calling window. */
export const ENROLLMENT_FIRST_CALL_DELAY_MINUTES = 5;

/** Minutes after enrollment that the Call 0 onboarding touchpoint fires —
 *  enough of a beat for the heads-up text to land first, still "while the medic
 *  is still present". `timeOfDay: 'immediate'` means computeScheduledAtForNode
 *  schedules it at the enrollment instant + this offset (real UTC terms, not
 *  clamped into the 9am–8pm window). */
export const CALL_ZERO_MINUTE_OFFSET = ENROLLMENT_FIRST_CALL_DELAY_MINUTES;

/**
 * Touchpoint literal for the preset seed. `timeOfDay: 'immediate'` fires
 * CALL_ZERO_MINUTE_OFFSET minutes after the protocol starts — a short beat after
 * enrollment, "while the medic is still present".
 */
export function buildCallZeroTouchpoint(options: {
  sortOrder: number;
  programName?: string;
  dayOffset?: number;
}): SeedTouchpoint {
  const program = options.programName ?? DEFAULT_PROGRAM.en;
  return {
    dayOffset: options.dayOffset ?? 0,
    minuteOffset: CALL_ZERO_MINUTE_OFFSET,
    timeOfDay: 'immediate',
    channel: 'call',
    purpose: CALL_ZERO_PURPOSE,
    callVariant: CALL_ZERO_VARIANT,
    checklistItems: CALL_ZERO_CHECKLIST,
    promptOverride: `CALL 0 — a SHORT setup call (2–3 minutes), not a clinical check-in. Program: ${program}. Run the identity check as usual, then: confirm this number reaches them; ask them to save this number as "Heather — ${program}"; ask how they'd like to be reached (call or text), how often is okay, and the best time of day; give ONE line on what you do and what you share with their care team; say goodbye. Record every answer with record_contact_preferences. Skip any preference the CALL 0 block says is already on file. Do NOT run the symptom / weight / medication agenda on this call.`,
    sortOrder: options.sortOrder,
  };
}

/**
 * The call-time script, EN + ES, rendered from the patient's current
 * preferences so already-answered questions are skipped.
 */
export function buildCallZeroScript(
  language: 'en' | 'es',
  options: { existingPrefs?: ContactTimingPrefs; programName?: string; patientFirstName?: string | null } = {}
): string {
  const captured = new Set(capturedContactPreferenceKeys(options.existingPrefs ?? {}));
  const program = options.programName ?? DEFAULT_PROGRAM[language];
  const first = options.patientFirstName?.trim();

  if (language === 'es') {
    const asks: string[] = [];
    if (!captured.has('numberConfirmed')) asks.push('¿Este es el mejor número para comunicarnos con usted?');
    if (!captured.has('channel')) asks.push('¿Prefiere que la/lo llame, que le envíe mensajes de texto, o cualquiera de los dos?');
    if (!captured.has('frequency')) asks.push('¿Con qué frecuencia le parece bien que la/lo contacte — a diario, cada dos días, un par de veces por semana, o una vez a la semana?');
    if (!captured.has('timeOfDay')) asks.push('¿A qué hora del día le viene mejor — por la mañana, al mediodía, por la tarde o al anochecer?');
    return [
      '=== LLAMADA 0: CONFIGURACIÓN (BREVE, 2–3 MINUTOS) ===',
      `- Esta NO es una revisión clínica. Es una llamada corta para confirmar el contacto y sus preferencias${first ? ` con ${first}` : ''}.`,
      '- Primero, la verificación de identidad de siempre (nombre y fecha de nacimiento).',
      `- Pídale que guarde este número como "Heather — ${program}", para que reconozca las próximas llamadas.`,
      asks.length
        ? `- Pregunte, de una en una:\n${asks.map((a) => `  • ${a}`).join('\n')}`
        : '- Sus preferencias de contacto ya están registradas — NO las vuelva a preguntar; confirme en una frase que las tiene y siga.',
      captured.size
        ? `- YA REGISTRADO (no volver a preguntar): ${[...captured].join(', ')}.`
        : '',
      '- Registre CADA respuesta con record_contact_preferences (una llamada por respuesta o todas juntas al final).',
      '- Una sola frase sobre lo que hace: "Soy Heather, una compañera de cuidado de inteligencia artificial que trabaja con su equipo. Le llamaré para ver cómo sigue, y lo que me cuente se comparte con su equipo de cuidado para que puedan ayudarle."',
      '- Despídase con calidez. No haga preguntas de síntomas, peso ni medicamentos en esta llamada, salvo que la persona mencione algo urgente — entonces siga las reglas de escalamiento de siempre.',
    ]
      .filter(Boolean)
      .join('\n');
  }

  const asks: string[] = [];
  if (!captured.has('numberConfirmed')) asks.push('Is this the best number to reach you on?');
  if (!captured.has('channel')) asks.push('Would you rather I call, text, or either?');
  if (!captured.has('frequency')) asks.push('How often is okay for me to check in — daily, every other day, a couple of times a week, or once a week?');
  if (!captured.has('timeOfDay')) asks.push('What time of day suits you best — morning, midday, afternoon, or evening?');
  return [
    '=== CALL 0: SETUP (SHORT, 2–3 MINUTES) ===',
    `- This is NOT a clinical check-in. It is a short call to confirm contact and preferences${first ? ` with ${first}` : ''}.`,
    '- First, the usual identity check (name and date of birth).',
    `- Ask them to save this number as "Heather — ${program}" so they recognise the next calls.`,
    asks.length
      ? `- Ask, one at a time:\n${asks.map((a) => `  • ${a}`).join('\n')}`
      : '- Their contact preferences are already on file — do NOT ask again; confirm in one sentence that you have them and move on.',
    captured.size ? `- ALREADY ON FILE (do not re-ask): ${[...captured].join(', ')}.` : '',
    '- Record EVERY answer with record_contact_preferences (one call per answer, or all together at the end).',
    '- One line on what you do: "I’m Heather, an AI care companion working with your care team. I’ll call to see how you’re doing, and what you tell me is shared with your care team so they can help."',
    '- Say goodbye warmly. Do not run symptom, weight, or medication questions on this call — unless they raise something urgent, in which case the usual escalation rules apply.',
  ]
    .filter(Boolean)
    .join('\n');
}
