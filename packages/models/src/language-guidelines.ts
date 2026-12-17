/**
 * Shared language style guidelines for patient-facing messages.
 * Keep tone consistent between SMS and voice.
 */

import type {
  CallSummaryTopic,
  StructuredCallSummary,
} from '../../storage/src/types/call-summary';

export const CARE_COMPANION_INTRO_EN =
  'Hello, this is Heather, your AI care companion from Weill Cornell Medicine.';

export const CARE_COMPANION_INTRO_ES =
  'Hola, soy Heather, su asistente de cuidado de IA del Hospital Weill Cornell Medicine.';

// First-call opening. Kept deliberately short: the previous version said "team"
// three times in two sentences ("heart failure care team", "Jeanette and Kay's
// team", "Care Managers") and previewed the agenda ("make sure symptoms and
// medications are on track") immediately before asking about symptoms, so the
// call opened by saying the same thing twice. Still covers everything it has to:
// who she is, that she is AI, who she works with, why she is calling, consent.
export const CARE_COMPANION_OUTBOUND_OPENING_EN =
  "Hi, I'm Heather — an AI care companion working with Jeanette and Kay, your care managers. I'm calling to see how you've been doing since you got home. Is now a good time?";

export const CARE_COMPANION_OUTBOUND_OPENING_ES =
  'Hola, soy Heather, una asistente de cuidado con IA que trabaja con Jeanette y Kay, sus coordinadoras de cuidado. Llamo para ver cómo se ha sentido desde que volvió a casa. ¿Es buen momento?';

// The same first-call opening naming no one: "your care team" in place of
// "Jeanette and Kay, your care managers" (the CTP care managers). Used on heart
// failure calls for the organizations in HF_ED_PORTS_ORG_SLUGS (the /try and
// Clinical Studio test patients; apps/api/src/lib/hf-ed-ports.ts), Dec 16, 2026.
export const CARE_TEAM_OUTBOUND_OPENING_EN =
  "Hi, I'm Heather — an AI care companion working with your care team. I'm calling to see how you've been doing since you got home. Is now a good time?";

export const CARE_TEAM_OUTBOUND_OPENING_ES =
  'Hola, soy Heather, una asistente de cuidado con IA que trabaja con su equipo de atención. Llamo para ver cómo se ha sentido desde que volvió a casa. ¿Es buen momento?';

// Opening for every call after the first. A patient who has already met Heather
// does not need the full introduction again; re-running it makes her sound like
// she has no memory of them, which is the same complaint as re-asking answered
// questions. Gated on isReturningCheckIn (>= 2 voice transcripts on file).
export const CARE_COMPANION_RETURNING_OPENING_EN =
  "Hi, it's Heather again, your AI care companion. Is now a good time for a quick check-in?";

export const CARE_COMPANION_RETURNING_OPENING_ES =
  'Hola, soy Heather otra vez, su asistente de cuidado con IA. ¿Es buen momento para una revisión rápida?';

/**
 * The single open check-in question that starts every assessment.
 *
 * Dr. Jawad's Aug 7 re-test found Heather opening differently on every call —
 * "Any new concerns or symptoms?", "Are there any symptoms?", and a specific
 * symptom question — which made consecutive calls feel like different services
 * and made the transcripts hard to compare. One constant, imported at every
 * site that states the opening, so the wording can only change in one place.
 *
 * Deliberately two clauses, not two questions: it names the timeframe
 * (since discharge) and invites anything new, and the patient answers it as
 * one thing. Do not append a second question to it.
 */
export const HF_OPENING_CHECKIN_QUESTION_EN =
  'How are you feeling since discharge? Any new symptoms you want to talk about?';

export const HF_OPENING_CHECKIN_QUESTION_ES =
  '¿Cómo se ha sentido desde el alta? ¿Algún síntoma nuevo del que quiera hablar?';

/**
 * The continuity note from the previous call, as Heather actually receives it.
 *
 * Lives here rather than inline at the call site so the dev test lab's
 * "next call" preview renders byte-for-byte what the live call injects. When the
 * two were built separately the preview omitted this block entirely, which made
 * it look like Heather had no recall of the last call when in fact she did.
 *
 * The wording is deliberately active. An earlier "if the patient asks, you may
 * reference it" framing made this reference material she only reached for when
 * challenged: on 2026-07-31 a patient had to say "you don't remember the last
 * time we spoke?" before Heather raised an unresolved insurance problem that was
 * sitting in this very block from her first word.
 */
const TOPIC_LABELS_EN: Record<CallSummaryTopic, string> = {
  symptoms: 'SYMPTOMS step',
  weight: 'WEIGHT step',
  medications: 'MEDICATIONS step',
  appointments: 'APPOINTMENTS step',
  fluids_sodium: 'FLUIDS/SODIUM step',
  misc: 'AFTER the whole check-in, just before wrap-up',
};

const TOPIC_LABELS_ES: Record<CallSummaryTopic, string> = {
  symptoms: 'paso de SINTOMAS',
  weight: 'paso de PESO',
  medications: 'paso de MEDICAMENTOS',
  appointments: 'paso de CITAS',
  fluids_sodium: 'paso de LIQUIDOS/SODIO',
  misc: 'DESPUES de todo el chequeo, justo antes del cierre',
};

/** Order items the way the call runs, so the list reads as an agenda. */
const TOPIC_ORDER: CallSummaryTopic[] = [
  'symptoms',
  'weight',
  'medications',
  'appointments',
  'fluids_sodium',
  'misc',
];

function renderItems(structured: StructuredCallSummary, language: 'en' | 'es'): string {
  const labels = language === 'es' ? TOPIC_LABELS_ES : TOPIC_LABELS_EN;
  const openTag = language === 'es' ? ' [PENDIENTE]' : ' [OPEN]';
  return [...structured.items]
    .sort((a, b) => TOPIC_ORDER.indexOf(a.topic) - TOPIC_ORDER.indexOf(b.topic))
    .map((item) => `- (${labels[item.topic]}) ${item.detail}${item.openLoop ? openTag : ''}`)
    .join('\n');
}

/**
 * What Heather already taught this patient (MED-34). Memory used to record only
 * what the PATIENT said, so Heather re-delivered identical teaching every call.
 * Listing it here lets her build on it — or check what stuck — instead of
 * repeating herself, without turning the check-in into a quiz.
 */
function renderEducation(topics: string[], language: 'en' | 'es'): string {
  const list = topics.map((topic) => `- ${topic}`).join('\n');
  return language === 'es'
    ? `\nYa le ha EXPLICADO esto en llamadas anteriores:\n${list}\n` +
        'No repita la misma explicación palabra por palabra. Si el tema vuelve a surgir, ' +
        'compruebe brevemente qué recuerda ("¿qué recuerda de por qué pesarse cada día?") ' +
        'y corrija o amplíe desde ahí. Si ya lo entiende, reconózcalo y siga — enseñe algo ' +
        'nuevo en vez de repetir lo mismo.'
    : `\nYou have ALREADY taught this patient:\n${list}\n` +
        'Do not deliver the same explanation again word for word. If the topic comes up, ' +
        'briefly check what they retained ("what do you remember about why the daily weight ' +
        'matters?") and correct or build on that. If they clearly have it, acknowledge it and ' +
        'move on — teach something new rather than repeating what they already know.';
}

export function buildRecentContactBlock(
  summary: string,
  language: 'en' | 'es' = 'en',
  structured?: StructuredCallSummary | null
): string {
  const trimmed = summary.trim();
  const items = structured && structured.items.length > 0 ? renderItems(structured, language) : null;
  const education =
    structured?.educationGiven && structured.educationGiven.length > 0
      ? renderEducation(structured.educationGiven, language)
      : null;

  if (language === 'es') {
    return [
      '=== CONTACTO RECIENTE (de la última llamada — solo contexto, no es el expediente) ===',
      trimmed,
      items ? `\nQue traer de vuelta, y CUANDO:\n${items}` : '',
      education ?? '',
      '\nCómo usarlo: NO vuelvas a preguntar lo que ya se respondió. Menciona cada punto CUANDO ' +
        'llegues a ese paso del chequeo, no al principio — lo de medicamentos durante la revision ' +
        'de medicamentos, lo de liquidos durante liquidos. Lo marcado como despues del chequeo se ' +
        'menciona al final, antes del cierre, para no desviar la agenda clinica. Retómalo con tus ' +
        'propias palabras ("la última vez mencionó X — ¿cómo le fue con eso?"), no como un resumen ' +
        'de la llamada anterior. Los puntos [PENDIENTE] siguen sin resolverse y debes darles seguimiento.',
    ]
      .filter(Boolean)
      .join('\n');
  }

  return [
    '=== RECENT CONTACT (from the last call — context only, not chart truth) ===',
    trimmed,
    items ? `\nWhat to bring back, and WHEN:\n${items}` : '',
    education ?? '',
    '\nHow to use this: do NOT re-ask what was already answered. Raise each point WHEN you reach ' +
      'that step of the check-in, not at the start — a medication item during the medication ' +
      'review, a fluids item during fluids. Anything marked for after the check-in comes at the ' +
      'very end, just before wrap-up, so it never derails the clinical agenda. Follow up in your ' +
      'own words ("last time you mentioned X — how did that go?"), not as a recap of the previous ' +
      'call. Items marked [OPEN] are still unresolved and you are expected to follow up on them.',
  ]
    .filter(Boolean)
    .join('\n');
}

export const CARE_COMPANION_INBOUND_INTRO_EN =
  'Hello, this is Heather from Weill Cornell Medicine. Thank you for calling back.';

export const CARE_COMPANION_INBOUND_INTRO_ES =
  'Hola, soy Heather del Hospital Weill Cornell Medicine. Gracias por devolver la llamada.';

export const LANGUAGE_STYLE_RULES_EN = `
- Use 6th–8th grade language with plain words.
- Keep sentences short (about 12 words max) and speak slowly.
- Ask one clear question at a time and wait for the answer.
- Explain any medical term in one short phrase, or choose a simpler word.
- Sound warm, calm, and encouraging. Avoid alarming phrasing.
`.trim();

export const LANGUAGE_STYLE_RULES_ES = `
- Usa palabras sencillas (nivel de sexto a octavo grado).
- Mantén oraciones cortas y habla despacio.
- Haz una sola pregunta clara a la vez y espera la respuesta.
- Explica cualquier término médico con palabras simples.
- Mantén un tono amable, tranquilo y de apoyo.
`.trim();

// Health Literacy Adjustments
export const HEALTH_LITERACY_LEVELS = {
  LOW: {
    rules: `
    - Use 4th-5th grade reading level.
    - Aim for sentences under 10 words.
    - NO medical jargon (e.g., instead of "edema", say "swelling").
    - Verify understanding: "Can you tell me what you will do next?"
    `,
    examples: {
      medication: "Take one blue pill in the morning with food.",
      symptom: "Is your swelling worse today?"
    }
  },
  MEDIUM: {
    rules: `
    - Use 6th-8th grade reading level.
    - Sentences under 15 words.
    - Explain medical terms if used.
    `,
    examples: {
      medication: "Take your Lasix in the morning after breakfast.",
      symptom: "Have you noticed more swelling in your legs?"
    }
  },
  HIGH: {
    rules: `
    - Use 9th-12th grade reading level.
    - Standard conversational complexity.
    - Medical terms allowed but clarity preferred.
    `,
    examples: {
      medication: "Please ensure adherence to your diuretic regimen.",
      symptom: "Are you experiencing any peripheral edema?"
    }
  }
};
