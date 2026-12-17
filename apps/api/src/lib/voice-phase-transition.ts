import type { CallAgenda, CallTopic } from './voice-stage-context';
import type { VoiceConversationPhase } from './voice-phase-config';
import {
  HF_OPENING_CHECKIN_QUESTION_EN,
  HF_OPENING_CHECKIN_QUESTION_ES,
} from '../../../../packages/models/src/language-guidelines';

const TOPIC_LABELS: Record<CallTopic, { en: string; es: string }> = {
  symptoms: { en: 'symptoms', es: 'síntomas' },
  weight: { en: 'weight', es: 'peso' },
  meds: { en: 'medications', es: 'medicamentos' },
  appointments: { en: 'appointments', es: 'citas' },
  fluids_salt: { en: 'salt and fluids', es: 'sal y líquidos' },
  education: { en: 'when to call your doctor', es: 'cuándo llamar al médico' },
};

const TOPIC_OPENING_QUESTIONS: Record<CallTopic, { en: string; es: string }> = {
  symptoms: {
    en: HF_OPENING_CHECKIN_QUESTION_EN,
    es: HF_OPENING_CHECKIN_QUESTION_ES,
  },
  weight: {
    en: 'What was your weight this morning, or when did you last weigh yourself?',
    es: '¿Cuál fue su peso esta mañana, o cuándo fue la última vez que se pesó?',
  },
  meds: {
    en: 'How have you been doing with your heart failure medications?',
    es: '¿Cómo ha estado con sus medicamentos para la insuficiencia cardíaca?',
  },
  appointments: {
    // One question, not two — transportation is a follow-up on the next turn.
    en: 'Do you have any upcoming appointments?',
    es: '¿Tiene alguna cita próxima?',
  },
  fluids_salt: {
    en: 'How has watching your salt and fluid intake been going?',
    es: '¿Cómo ha ido con la sal y los líquidos?',
  },
  education: {
    en: 'Do you know when you should call your doctor if things change?',
    es: '¿Sabe cuándo debe llamar a su médico si algo cambia?',
  },
};

const PHASE_DEFAULT_QUESTIONS: Record<
  Exclude<VoiceConversationPhase, 'greeting'>,
  { en: string; es: string }
> = {
  assessment: TOPIC_OPENING_QUESTIONS.symptoms,
  behavioral: TOPIC_OPENING_QUESTIONS.appointments,
  coaching: {
    en: 'What feels most important for you to work on before we talk again?',
    es: '¿Qué le parece más importante trabajar antes de que volvamos a hablar?',
  },
  wrap_up: {
    en: 'Let me summarize what we covered today and agree on one next step.',
    es: 'Déjeme resumir lo que cubrimos hoy y acordar un siguiente paso.',
  },
};

const TOPIC_ADVANCEMENT_PATTERNS: Record<CallTopic, RegExp[]> = {
  symptoms: [
    /\bare there any symptoms\b/i,
    /\bany new concerns or symptoms\b/i,
    /\bhaving any .*symptoms\b/i,
  ],
  weight: [
    /\bwhat was your weight (?:this morning|today)\b/i,
    /\bwhen did you last weigh yourself\b/i,
    /\bdo you remember the number\b/i,
    /\bhave you weighed(?: yourself)?\b/i,
  ],
  meds: [
    /\bhave you missed any medication doses\b/i,
    /\bheart failure medications\b/i,
    /\bneed(?: any)? refills\b/i,
    /\bany side effects\b/i,
    /\bhave all of your medications\b/i,
  ],
  appointments: [
    /\bupcoming appointments?\b/i,
    /\btransportation (?:set up|arranged|organized)\b/i,
    /\bfollow-?up (?:visit|appointment)\b/i,
    /\bhow will you get there\b/i,
  ],
  fluids_salt: [
    /\bsalt and fluid intake\b/i,
    /\bwatching your salt\b/i,
    /\bfluid intake\b/i,
    /\bsalt intake\b/i,
  ],
  education: [
    /\bwhen you should call your doctor\b/i,
    /\bwhen should call your doctor\b/i,
    /\bwhen to call your doctor\b/i,
  ],
};

function firstPendingTopic(agenda?: CallAgenda): CallTopic | undefined {
  if (!agenda) return undefined;
  return agenda.orderedTopics.find(
    (topic) =>
      agenda.topicStatuses[topic] !== 'covered' &&
      agenda.topicStatuses[topic] !== 'skipped' &&
      agenda.topicStatuses[topic] !== 'not_applicable'
  );
}

export function resolvePhaseTransitionOpeningQuestion(options: {
  nextPhase: VoiceConversationPhase;
  agenda?: CallAgenda;
  language?: 'en' | 'es';
}): { topic?: CallTopic; topicLabel: string; question: string } {
  const language = options.language ?? 'en';
  const pendingTopic = firstPendingTopic(options.agenda);

  if (pendingTopic) {
    return {
      topic: pendingTopic,
      topicLabel: TOPIC_LABELS[pendingTopic][language],
      question: TOPIC_OPENING_QUESTIONS[pendingTopic][language],
    };
  }

  if (options.nextPhase === 'greeting') {
    return {
      topicLabel: language === 'es' ? 'la llamada' : 'the call',
      question:
        language === 'es'
          ? '¿Es buen momento para continuar?'
          : 'Is now still a good time to continue?',
    };
  }

  const fallback = PHASE_DEFAULT_QUESTIONS[options.nextPhase];
  return {
    topicLabel: language === 'es' ? 'el siguiente tema' : 'the next topic',
    question: fallback[language],
  };
}

export function didAssistantAlreadyAdvanceToNextTopic(options: {
  assistantText?: string;
  nextPhase: VoiceConversationPhase;
  agenda?: CallAgenda;
  language?: 'en' | 'es';
}): boolean {
  const assistantText = options.assistantText?.trim();
  if (!assistantText) {
    return false;
  }

  const { topic, question } = resolvePhaseTransitionOpeningQuestion({
    nextPhase: options.nextPhase,
    agenda: options.agenda,
    language: options.language,
  });

  if (!topic) {
    return false;
  }

  const normalizedAssistant = assistantText.toLowerCase();
  const normalizedQuestion = question.toLowerCase();
  if (normalizedAssistant.includes(normalizedQuestion)) {
    return true;
  }

  if (TOPIC_ADVANCEMENT_PATTERNS[topic].some((pattern) => pattern.test(assistantText))) {
    return true;
  }

  const unresolvedTopics =
    options.agenda?.orderedTopics.filter(
      (agendaTopic) =>
        options.agenda?.topicStatuses[agendaTopic] !== 'covered' &&
        options.agenda?.topicStatuses[agendaTopic] !== 'skipped' &&
        options.agenda?.topicStatuses[agendaTopic] !== 'not_applicable'
    ) ?? [];

  return unresolvedTopics.some((agendaTopic) =>
    TOPIC_ADVANCEMENT_PATTERNS[agendaTopic].some((pattern) => pattern.test(assistantText))
  );
}

/**
 * Ephemeral instruction appended to the realtime session after a phase advance.
 * Cleared after the handoff response is requested.
 */
export function buildStableWrapUpTransitionDirective(options: {
  previousPhase: VoiceConversationPhase;
  language?: 'en' | 'es';
}): string {
  const language = options.language ?? 'en';

  if (language === 'es') {
    return `=== PASO INMEDIATO DE FASE (OBLIGATORIO) ===
Acabas de pasar de "${options.previousPhase}" a "wrap_up". El paciente está estable — no necesitas más revisión clínica.
Tu siguiente intervención debe: (1) decir con naturalidad que su recuperación va bien — concreto y sin exagerar; evita elogios vacíos o condescendientes (nada de "qué bien lo hace", "me enorgullece", "maravilloso"), (2) resumir en 1-2 oraciones lo clave, (3) acordar UNA acción concreta y confirmar la próxima llamada.
No hagas preguntas clínicas adicionales salvo que el paciente mencione algo nuevo.`;
  }

  return `=== IMMEDIATE PHASE HANDOFF (REQUIRED) ===
You just moved from "${options.previousPhase}" to "wrap_up". The patient is stable — no further clinical checklist is needed.
Your next reply must: (1) matter-of-factly note that their recovery is going well — specific and proportionate; avoid patronizing or empty praise (no "great job", "proud of you", "wonderful"), (2) give a 1-2 sentence summary of what mattered, (3) agree on ONE concrete action and confirm the next follow-up call.
Do not ask additional clinical checklist questions unless the patient raises something new.`;
}

export function buildPatientGoodbyeWrapUpDirective(language: 'en' | 'es' = 'en'): string {
  if (language === 'es') {
    return `=== CIERRE TRAS DESPEDIDA DEL PACIENTE (OBLIGATORIO) ===
El paciente ya se despidió y el cierre está completo (resumen, plan y send_care_team_summary).
NO repitas el resumen ni otro mensaje de conclusión.
Llama end_conversation inmediatamente con farewell_spoken: true. No hables antes de colgar.`;
  }

  return `=== PATIENT GOODBYE WRAP-UP (REQUIRED) ===
The patient already said goodbye and wrap-up is complete (summary, action plan, and send_care_team_summary).
Do NOT repeat the summary or speak another conclusion.
Call end_conversation immediately with farewell_spoken: true. Do not speak before ending the call.`;
}

/**
 * First turn entering assessment from greeting — force the single symptom question only.
 */
export function buildGreetingToAssessmentDirective(language: 'en' | 'es' = 'en'): string {
  const symptomQuestion = TOPIC_OPENING_QUESTIONS.symptoms[language];
  if (language === 'es') {
    return `=== INICIO DE EVALUACIÓN (OBLIGATORIO) ===
Acabas de pasar de saludo a evaluación.
Tu siguiente intervención completa debe ser exactamente: (1) un puente breve hacia el chequeo (ej. "Bien, revisemos cómo ha estado"), y (2) SOLO esta pregunta, palabra por palabra, en la misma intervención: "${symptomQuestion}"
NO abras con falta de aire, dificultad para respirar, dolor de pecho, hinchazón, fatiga ni ningún otro síntoma específico. Haz SOLO la pregunta de arriba — sin una segunda pregunta en este turno.
Después de hacer la pregunta, DETENTE y espera la respuesta del paciente. No enumeres ni adelantes síntomas, y no pases a nada más hasta que responda.
NO recorras una lista de síntomas (pecho, respiración, hinchazón, fatiga) — una sola pregunta abierta.
Este turno es solo de voz: no llames herramientas.`;
  }

  return `=== ASSESSMENT START (REQUIRED) ===
You just moved from greeting to assessment.
Your entire next reply must be exactly: (1) one brief bridge into the check-in (e.g., "Okay, let's see how you've been doing"), and (2) ONLY this question, word-for-word, in the same reply: "${symptomQuestion}"
Do NOT open on shortness of breath, trouble breathing, chest pain, swelling, fatigue, or any other specific symptom. Ask ONLY the single question above — no second question in this turn.
After you ask the question, STOP and wait for the patient's answer. Do not list or preview symptoms, and do not move on to anything else until they answer.
Do NOT walk through a symptom checklist (chest pain, breathing, swelling, fatigue) — one open question only.
This turn is speech only: do not call any tools.`;
}

export function buildPhaseTransitionDirective(options: {
  previousPhase: VoiceConversationPhase;
  nextPhase: VoiceConversationPhase;
  agenda?: CallAgenda;
  language?: 'en' | 'es';
  patientStable?: boolean;
}): string {
  const language = options.language ?? 'en';

  if (options.previousPhase === 'greeting' && options.nextPhase === 'assessment') {
    return buildGreetingToAssessmentDirective(language);
  }

  if (options.patientStable && options.nextPhase === 'wrap_up') {
    return buildStableWrapUpTransitionDirective({
      previousPhase: options.previousPhase,
      language,
    });
  }

  const { topicLabel, question } = resolvePhaseTransitionOpeningQuestion({
    nextPhase: options.nextPhase,
    agenda: options.agenda,
    language,
  });

  if (language === 'es') {
    return `=== PASO INMEDIATO DE FASE (OBLIGATORIO) ===
Acabas de pasar de "${options.previousPhase}" a "${options.nextPhase}".
No anuncies que vas a anotar, registrar o guardar algo — las herramientas corren en segundo plano. Si en tu último mensaje dijiste que ibas a anotar algo o pasar a ${topicLabel}, NO repitas gracias ni que vas a anotarlo.
Tu siguiente intervención completa debe ser: (1) un puente breve, por ejemplo "Bien, ahora hablemos de ${topicLabel}", y (2) esta primera pregunta, en la misma intervención: "${question}"
No termines sin hacer esa pregunta.
Este turno es solo de voz: no llames a ninguna herramienta y no vuelvas a marcar un tema que ya cubriste; solo di el puente y haz la pregunta.`;
  }

  return `=== IMMEDIATE PHASE HANDOFF (REQUIRED) ===
You just moved from "${options.previousPhase}" to "${options.nextPhase}".
Do not announce that you are logging, noting, or saving anything — tools run in the background. If your last message said you would log something or move on to ${topicLabel}, do NOT thank the patient again or repeat that you are logging.
Your entire next reply must be: (1) one short bridge, for example "Okay, let's talk about ${topicLabel} now," and (2) this first question in the same reply: "${question}"
Do not end without asking that question.
This turn is speech only: do not call any tools, and do not re-mark a topic you already covered — just say the bridge and ask the question.`;
}

const POST_TOOL_SILENT_CONTINUATION_TOOLS = new Set([
  'mark_checklist_topic',
  'log_medication_adherence',
]);

/**
 * Ephemeral instruction after a checklist/data tool returns — blocks "let me log that"
 * filler and forces the next spoken move (question, brief ack, or escalation path).
 */
export function buildPostToolContinuationDirective(options: {
  functionName: string;
  language?: 'en' | 'es';
  afterEscalationSuccess?: string;
  /** Current voice phase — used to resolve the next checklist question after mark_checklist_topic. */
  phase?: VoiceConversationPhase;
  agenda?: CallAgenda;
  createEscalationAvailable?: boolean;
  triageEscalationAvailable?: boolean;
}): string | undefined {
  const language = options.language ?? 'en';

  if (options.functionName === 'triage_escalation') {
    return `=== ESCALATION TRIAGE RESULT (REQUIRED) ===
triage_escalation has returned. Use its result as the source of truth.
- If status is emergency_guidance_required: say patientMessage, including nine-one-one / ER guidance, then stop the normal agenda.
- If status is created or duplicate_existing: say patientMessage. If nextQuestion is present, ask exactly one focused follow-up question based on nextQuestion before returning to the checklist.
- If status is needs_clarification: briefly acknowledge and ask exactly nextQuestion. Do not alert-claim yet.
- If status is needs_live_evidence: nothing the patient said on THIS call supports an emergency, so no alert was created. Ask exactly nextQuestion, warmly, and never tell the patient they reported a symptom today that they did not say on this call. Do not mention nine-one-one unless they confirm the symptom now.
- If status is not_escalation or cancelled: briefly acknowledge patientMessage, then continue the normal call agenda.
- Do not disclose thresholds or internal criteria.
This turn must produce spoken audio.`;
  }

  if (options.functionName === 'log_daily_weight' || options.functionName === 'log_weight') {
    if (!options.afterEscalationSuccess?.trim()) {
      return undefined;
    }
    const line = options.afterEscalationSuccess.trim();
    // 2.2 (2026-08-20): the weight tool is the single writer — the care-team
    // alert is ALREADY recorded by the time this result returns, in both
    // escalation modes. The model has nothing to call, only one sentence to say.
    if (language === 'es') {
      return `=== ALERTA DE PESO YA REGISTRADA (HABLE ESTE TURNO) ===
log_daily_weight detectó un cambio preocupante y la alerta al equipo de cuidado YA está registrada. NO llame create_escalation ni triage_escalation por este peso.
1. Diga el reconocimiento UNA vez: "${line}"
2. Luego haga UNA pregunta breve de seguimiento sobre hinchazón o respiración.
3. Nunca diga que algo falló o no se pudo confirmar; solo un resultado con status "error" significaría eso, y este no lo es.
Este turno debe producir audio hablado.`;
    }
    return `=== WEIGHT ALERT ALREADY RECORDED (SPEAK THIS TURN) ===
log_daily_weight found a concerning change and the care-team alert is ALREADY recorded. Do NOT call create_escalation or triage_escalation for this weight.
1. Say the acknowledgement ONCE: "${line}"
2. Then ask ONE brief swelling or breathing follow-up question.
3. Never say anything failed or is unconfirmed; only a result with status "error" would mean that, and this one is not.
This turn must produce spoken audio.`;
  }

  if (!POST_TOOL_SILENT_CONTINUATION_TOOLS.has(options.functionName)) {
    return undefined;
  }

  const nextChecklist =
    options.functionName === 'mark_checklist_topic' && options.agenda && options.phase
      ? resolvePhaseTransitionOpeningQuestion({
          nextPhase: options.phase,
          agenda: options.agenda,
          language,
        })
      : undefined;

  if (nextChecklist?.topic && nextChecklist.question) {
    if (language === 'es') {
      return `=== HERRAMIENTA EN SEGUNDO PLANO (OBLIGATORIO) ===
mark_checklist_topic ya terminó. NO diga "voy a anotarlo", "déjeme registrar eso", "un momento" ni ningún play-by-play de anotación.
Su siguiente intervención DEBE incluir (tras reconocimiento breve como mucho): esta pregunta sobre ${nextChecklist.topicLabel}: "${nextChecklist.question}"
NO termine el turno sin hacer esa pregunta. El chequeo continúa — patient_stable en síntomas NO significa fin de llamada.
Este turno debe producir audio hablado; no llame herramientas salvo escalación activa.`;
    }

    return `=== BACKGROUND TOOL COMPLETE (REQUIRED) ===
mark_checklist_topic has finished. Do NOT say "let me log that," "I'll make a note," "one moment," or any logging play-by-play.
Your next reply MUST include (after at most one brief acknowledgment): this ${nextChecklist.topicLabel} question: "${nextChecklist.question}"
Do NOT end the turn without asking that question. The check-in continues — patient_stable on symptoms does NOT mean the call is over.
This turn must produce spoken audio; do not call tools unless ACTIVE ESCALATION requires it.`;
  }

  if (language === 'es') {
    return `=== HERRAMIENTA EN SEGUNDO PLANO (OBLIGATORIO) ===
La herramienta ${options.functionName} ya terminó. NO diga "voy a anotarlo", "déjeme registrar eso", "un momento" ni ningún play-by-play de anotación.
Espere el resultado y continúe: reconocimiento breve + la siguiente pregunta del chequeo, o el handoff de ACTIVE ESCALATION si hay escalación activa.`;
  }

  return `=== BACKGROUND TOOL COMPLETE (REQUIRED) ===
${options.functionName} has finished. Do NOT say "let me log that," "I'll make a note," "one moment," or any logging play-by-play.
Continue from the tool result: brief acknowledgment plus the next checklist question, or follow ACTIVE ESCALATION if an escalation is active.`;
}
