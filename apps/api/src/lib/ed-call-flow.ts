/**
 * ED phone calls: how a turn flows around a symptom alert and between parts of
 * the call (Nov 4, 2026, Ankit's in-ED test call).
 *
 * - "Next, I'll go over the medicines" was said on its own, the patient said
 *   "Got it", and the medicines were skipped. A part of the call is started in
 *   the same turn it is announced.
 * - In the emergency department, the alert took two turns that said the same
 *   thing twice ("tell your nurse now ... your symptom is recorded ... tell your
 *   nurse now"). Now: one turn before the alert tool (tell the nurse or doctor
 *   now + "I'll also make a note of this for your care team."), then one question
 *   after it ("what will you do next?").
 *
 * ED_CALL_FLOW, read on every call; on unless set to false/0/off (then the
 * prompt is as before). Never on the wound call or the in-ED intro.
 */
import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('ed-call-flow');

export function isEdCallFlowEnabled(): boolean {
  const v = process.env.ED_CALL_FLOW?.trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'off');
}

const NO_ANNOUNCE_EN =
  '- Never announce the next part of the call and stop there ("Next, I\'ll go over your medicines."). Start it in the same turn: give the first item and ask its one question. Never skip a part you said you would cover.';
const NO_ANNOUNCE_ES =
  '- Nunca anuncies la siguiente parte de la llamada y te detengas ahí ("Ahora vamos a repasar sus medicinas."). Empiézala en el mismo turno: di el primer punto y haz su única pregunta. Nunca te saltes una parte que dijiste que ibas a cubrir.';

/**
 * Dec 7, 2026 (the Dec 4 test calls): a turn that explained the follow-up plan
 * or answered a medicine question ended on a statement, and the line went
 * quiet until the patient asked "what was that again?". An explanation now ends
 * with a short bridge and the next question, in the same turn.
 */
const BRIDGE_THEN_ASK_EN =
  `- BRIDGE, THEN ASK: never end a turn on an explanation (a medicine, fluids, the follow-up plan, home care, or an answer to their question). A turn that ends on a statement leaves them waiting in silence. Close it with one short bridge that fits what they told you ("Glad you're still taking it." "Good, that one's covered." "Okay, that's your medicines.") and then, in the same turn, ask the next item's question. A bridge never praises something that got worse and never follows a nine-one-one instruction or an alert: those keep their own steps.`;
const BRIDGE_THEN_ASK_ES =
  '- UN PUENTE, Y LUEGO LA PREGUNTA: nunca termines un turno con una explicación (un medicamento, los líquidos, el plan de seguimiento, el cuidado en casa o la respuesta a una pregunta suya). Un turno que termina en una afirmación los deja esperando en silencio. Ciérralo con un puente corto que corresponda a lo que te contaron ("Qué bueno que lo sigue tomando." "Bien, eso ya está cubierto." "Listo, esos son sus medicamentos.") y luego, en el mismo turno, haz la pregunta del siguiente punto. Un puente nunca elogia algo que empeoró y nunca sigue a una instrucción de llamar al nueve-uno-uno ni a una alerta: esas tienen sus propios pasos.';

/**
 * Nov 9, 2026 (Nadine's in-ED call): back or side pain was taught as "call
 * nine-one-one now" (WHERE TO GO says go back to the emergency department), and
 * "What questions do you have for me?" was asked before the medicines and again
 * at the end.
 */
const TEACH_SIGNS_EN =
  '- When you teach warning signs for once they are home, give each one exactly the action your instructions give it. Never say "now" while teaching ("call nine-one-one now" is only for something happening to them now).';
const TEACH_SIGNS_ES =
  '- Cuando enseñes las señales de alarma para cuando esté en casa, da a cada una exactamente la acción que le dan tus instrucciones. Nunca digas "ahora" al enseñar ("llame al nueve-uno-uno ahora" es solo para algo que le pasa ahora).';
const CLOSE_QUESTION_EN =
  '- Ask "What questions do you have for me?" only in the CLOSE stage, after every part before it is done (medicines included). Never earlier, and never twice.';
const CLOSE_QUESTION_ES =
  '- Pregunta "¿Qué preguntas tiene para mí?" solo en la etapa de CIERRE, cuando todas las partes anteriores estén hechas (los medicamentos también). Nunca antes, y nunca dos veces.';

/**
 * Nov 9, 2026 (Jessica's in-ED call): she said "Um" while thinking how she would
 * take Macrobid, and Heather went straight on to the pain medicines. A thinking
 * sound is not an answer.
 */
const WAIT_FOR_ANSWER_EN =
  '- WAIT FOR THE ANSWER: end your turn on the one question you asked, then let them answer it. If all they say is a thinking sound or a start ("um", "uh", "hmm", "let me think", "so"), or you cannot make out what they said, they have not answered yet: say a few words like "Take your time" and wait, or ask the same question again in fewer words. Never go on to the next item or the next medicine until they have answered the question you asked or said they do not know.';
const WAIT_FOR_ANSWER_ES =
  '- ESPERA LA RESPUESTA: termina tu turno con la única pregunta que hiciste y deja que la respondan. Si solo dicen un sonido de pensar o un comienzo ("eh", "este", "mmm", "déjeme pensar", "pues"), o no entiendes lo que dijeron, todavía no han respondido: di unas pocas palabras como "Tómese su tiempo" y espera, o haz la misma pregunta otra vez con menos palabras. Nunca pases al siguiente punto ni al siguiente medicamento hasta que hayan respondido la pregunta que hiciste o digan que no saben.';

/**
 * Nov 9, 2026 (Jessica's Day 2 call): "On my side ... I think it might just be
 * my period" went straight to "go back to the emergency department now" and an
 * alert with no question; when she then said "I don't have side pains", Heather
 * said "I've let your care team know it is sorted", which nothing had done.
 */
const UNSURE_REPORT_EN =
  '- WHEN THEY ARE UNSURE ABOUT A WARNING SIGN: if they mention one of their warning signs but say they are not sure it is that ("I think it might just be my period", "it\'s probably the cramps", "not sure if it counts"), ask ONE short question to tell them apart before you give its action: where exactly it is and whether it is new or different from what they usually have (for side pain: is it higher up on your side or back, under the ribs, or low in your belly like your usual cramps?). If the answer still fits the warning sign, or they are still not sure, give that warning sign\'s action. Never tell them it is nothing or talk them out of a warning sign. A 9-1-1 sign never waits for this question.';
const UNSURE_REPORT_ES =
  '- CUANDO NO ESTÁN SEGUROS DE UNA SEÑAL DE ALARMA: si mencionan una de sus señales de alarma pero dicen que no están seguros de que sea eso ("creo que es solo mi periodo", "seguramente son los cólicos", "no sé si cuenta"), haz UNA pregunta corta para distinguirlas antes de dar su acción: dónde está exactamente y si es nuevo o distinto de lo que suelen tener (para el dolor de costado: ¿está más arriba en el costado o la espalda, debajo de las costillas, o abajo en la barriga como sus cólicos de siempre?). Si la respuesta todavía encaja con la señal de alarma, o siguen sin estar seguros, da la acción de esa señal. Nunca les digas que no es nada ni los convenzas de que no es una señal de alarma. Una señal del nueve-uno-uno nunca espera esta pregunta.';
const TAKE_BACK_EN =
  '- WHEN THEY TAKE SOMETHING BACK ("I don\'t have side pain"): check it once in a short question, record the change with the tool, then say only that you noted it. Never say it is sorted, cleared or taken care of, or that their care team has been told or agrees. Then say in one sentence what to do if it does happen.';
const TAKE_BACK_ES =
  '- CUANDO RETIRAN ALGO QUE DIJERON ("no tengo dolor de costado"): confírmalo una vez con una pregunta corta, registra el cambio con la herramienta y di solo que lo anotaste. Nunca digas que está resuelto, aclarado o atendido, ni que su equipo de atención ya lo sabe o está de acuerdo. Luego di en una frase qué hacer si sí pasa.';

const IN_ED_NOW_EN =
  '- SOMETHING HAPPENING NOW (they are still in the emergency department): when they report something happening right now that needs their nurse or doctor, say it all in ONE turn, in your own words fitted to what they told you, then call create_escalation. That turn always has three parts: tell their nurse or doctor now (or ask the person next to them to get them); it cannot wait until after this call; and you will also make a note of it for their care team. For example, for new belly pain: "Please let your nurse or doctor know about this new belly pain now, or ask the person next to you to get them. This shouldn\'t wait until after our call. I\'ll also make a note of it for your care team." Never say the note means anyone will come to them or call them.';
const IN_ED_NOW_ES =
  '- ALGO QUE PASA AHORA (todavía están en la sala de emergencias): cuando digan que algo les pasa ahora mismo y necesita a su enfermera o médico, dilo todo en UN turno, con tus propias palabras y según lo que te contaron, y luego llama a create_escalation. Ese turno siempre tiene tres partes: que se lo digan ahora a su enfermera o médico (o le pidan a la persona a su lado que los llame); que no puede esperar hasta después de esta llamada; y que también lo vas a anotar para su equipo de atención. Por ejemplo, para un dolor de barriga nuevo: "Por favor, dígale ahora a su enfermera o médico sobre este dolor de barriga nuevo, o pídale a la persona a su lado que los llame. Esto no debe esperar hasta después de nuestra llamada. También lo voy a anotar para su equipo de atención." Nunca digas que la nota significa que alguien irá a verlos o los llamará.';

/** The CALL FLOW section for an ED phone call. `inEd` adds the one-turn alert line. */
export function buildEdCallFlowSection(language: 'en' | 'es', inEd: boolean): string {
  const es = language === 'es';
  return [
    es ? '=== CÓMO AVANZA LA LLAMADA ===' : '=== CALL FLOW ===',
    es ? NO_ANNOUNCE_ES : NO_ANNOUNCE_EN,
    es ? BRIDGE_THEN_ASK_ES : BRIDGE_THEN_ASK_EN,
    es ? WAIT_FOR_ANSWER_ES : WAIT_FOR_ANSWER_EN,
    es ? TEACH_SIGNS_ES : TEACH_SIGNS_EN,
    es ? UNSURE_REPORT_ES : UNSURE_REPORT_EN,
    es ? TAKE_BACK_ES : TAKE_BACK_EN,
    es ? CLOSE_QUESTION_ES : CLOSE_QUESTION_EN,
    ...(inEd ? [es ? IN_ED_NOW_ES : IN_ED_NOW_EN] : []),
  ].join('\n');
}

const POST_ALERT_START = 'After create_escalation confirms created or duplicate_existing:\n';
const POST_ALERT_STEP_8 = '\n8. A yellow/urgent concern does NOT end the check-in.';

const IN_ED_POST_ALERT_STEPS = [
  '1. Do not repeat what you said before the tool: you already told them to tell their nurse or doctor now and that you are making a note for the care team. Say neither again, and do not say the concern "is recorded".',
  '2. Your reply is ONE short question, in your own words, that asks them to say back what they will do next (for example: "Just so I know it came across clearly, what will you do about this pain right now?"). Confirm what they got right; if they missed telling their nurse or doctor now, say it once more, with one plain sentence of why (for example, new pain should be checked before they go).',
  '3. Never say anyone will call or reach out to them. Stay warm and calm; never imply they did something wrong.',
  '4. For an IMMEDIATE EMERGENCY SIGN, STAY ON THE LINE as those rules say instead of steps 1 to 3.',
].join('\n');

/** In-ED rewrites of the composed prompt, all or nothing. */
const IN_ED_REWRITES: ReadonlyArray<{ id: string; from: string; to: string }> = [
  {
    id: 'escalation_policy_note_line',
    from: '- If symptoms require escalation, call create_escalation without first claiming or promising that an alert is being sent.',
    to: '- If symptoms require escalation, call create_escalation without first claiming or promising that an alert is being sent. In the emergency department, saying you will also make a note of it for their care team (SOMETHING HAPPENING NOW) is allowed: it is a note, not a promise that anyone will come or call.',
  },
  {
    id: 'step_8_next_part',
    from: '(the next unfinished part of this session)',
    to: '(the next unfinished part of this session, in the CONVERSATION PLAN order; if you have not gone over the new medicines yet, they are next)',
  },
];

/**
 * Nov 4, 2026 (Poppy's in-ED call: Heather never asked how she was feeling). The
 * in-ED session went straight from "ready to start?" to the diagnosis; it now
 * opens with how they feel right now. Inserted before the first stage.
 */
const IN_ED_FEELING_STAGE: Readonly<Record<'en' | 'es', { anchor: string; stage: string }>> = {
  en: {
    anchor: 'STAGE: DIAGNOSIS IN PLAIN LANGUAGE, THEN WHAT TO EXPECT.',
    stage: [
      'STAGE: HOW THEY FEEL RIGHT NOW (first, right after they say they are ready).',
      '- Ask how they are feeling right now, in your own words (for example: "First, how are you feeling right now?"). One question, then wait.',
      '- If they feel okay, say you are glad in a few words and go on to the next stage.',
      '- If the answer is vague or not good ("not great", "I\'m in pain", "I feel off"), say you are sorry in one short sentence and ask one question to find out what is going on. Something happening right now that is new or worse than when the team last checked on them follows SOMETHING HAPPENING NOW (tell their nurse or doctor now). Something the team already knows about and that is not worse: record it with log_symptom_report and go on. But if it is still bothering them a lot right now (bad pain, "it hurts so much", "I can\'t stand it"), even if it is not new, first tell them in one short turn to let their nurse or doctor know now so they can help with it, and do not reassure them about their tests in that turn.',
      '- Ask this once. Do not ask it again later in the call.',
      '',
    ].join('\n'),
  },
  es: {
    anchor: 'ETAPA: DIAGNÓSTICO EN LENGUAJE SENCILLO, LUEGO QUÉ ESPERAR.',
    stage: [
      'ETAPA: CÓMO SE SIENTE AHORA (primero, justo después de que digan que están listos).',
      '- Pregunta cómo se siente ahora mismo, con tus propias palabras (por ejemplo: "Primero, ¿cómo se siente ahora mismo?"). Una pregunta, y espera.',
      '- Si se siente bien, di en pocas palabras que te alegra y pasa a la siguiente etapa.',
      '- Si la respuesta es vaga o no es buena ("no muy bien", "tengo dolor", "me siento raro"), di que lo sientes en una frase corta y haz una pregunta para saber qué pasa. Algo que pasa ahora mismo y es nuevo o peor que cuando el equipo los revisó sigue ALGO QUE PASA AHORA (que se lo digan ahora a su enfermera o médico). Algo que el equipo ya sabe y que no está peor: regístralo con log_symptom_report y sigue. Pero si todavía les molesta mucho ahora mismo (mucho dolor, "me duele muchísimo", "no lo aguanto"), aunque no sea nuevo, primero diles en un turno corto que se lo digan ahora a su enfermera o médico para que les ayuden, y no los tranquilices sobre sus pruebas en ese turno.',
      '- Pregúntalo una sola vez. No lo vuelvas a preguntar más tarde en la llamada.',
      '',
    ].join('\n'),
  },
};

/**
 * Nov 11, 2026 (Nadine's in-ED call: "It's a snapshot of today"): the diagnosis
 * modules hand Heather sentences to say, and some carry medical words or figures
 * of speech ("snapshot", "ruled out", "turning the corner", "systemically
 * unwell", "clinician"). The module text is pinned (WCM keyed blocks), so the
 * phone prompt swaps those phrases for plain words here, for every diagnosis
 * (belly pain, chest pain, infection and the generic module). Exact phrases
 * only; a phrase not in the prompt is skipped. Order matters: longer phrases
 * come before the shorter ones they contain.
 */
const PLAIN_WORDING: ReadonlyArray<{ from: string; to: string }> = [
  // Belly pain.
  { from: 'The tests ruled out the dangerous causes they look for.', to: 'The tests found none of the dangerous causes they look for.' },
  { from: 'Las pruebas descartaron las causas peligrosas que buscan.', to: 'Las pruebas no encontraron ninguna de las causas peligrosas que buscan.' },
  { from: 'has it become focused in one spot?', to: 'has it settled in one spot?' },
  // Chest pain.
  { from: 'In your own words, what did the emergency department rule out — and what did they not rule out?', to: 'In your own words, what did the emergency department check for and not find, and what did they not check?' },
  { from: '¿qué descartaron en emergencias y qué no descartaron?', to: '¿qué revisaron en emergencias sin encontrar nada, y qué no revisaron?' },
  { from: 'That means they ruled out a heart attack that day', to: 'That means they found no heart attack that day' },
  { from: 'That means they ruled out a heart attack today', to: 'That means they found no heart attack today' },
  { from: 'They ruled out a heart attack on the day you were there', to: 'They found no heart attack on the day you were there' },
  { from: 'They ruled out a heart attack today:', to: 'They found no heart attack today:' },
  { from: 'Eso significa que descartaron un infarto ese día', to: 'Eso significa que no encontraron un infarto ese día' },
  { from: 'Eso significa que descartaron un infarto hoy', to: 'Eso significa que no encontraron un infarto hoy' },
  { from: 'Descartaron un infarto el día que estuvo allí', to: 'No encontraron un infarto el día que estuvo allí' },
  { from: 'Descartaron un infarto hoy:', to: 'No encontraron un infarto hoy:' },
  { from: "It doesn't mean your heart has been given a clean bill of health forever", to: "It doesn't mean your heart is fine forever" },
  { from: 'No significa que su corazón haya quedado aprobado para siempre', to: 'No significa que su corazón esté bien para siempre' },
  { from: 'never had a picture taken of their heart arteries', to: 'never had pictures taken of the blood vessels of the heart' },
  { from: "What they didn't do is look at your heart arteries or settle your risk over the years ahead. That's the follow-up visit's job.", to: "What they didn't do is look at the blood vessels of your heart or your heart risk over the years ahead. That's what the follow-up visit is for." },
  { from: 'Lo que no hicieron fue mirar las arterias de su corazón ni definir su riesgo en los próximos años. Ese es el trabajo de la cita de seguimiento.', to: 'Lo que no hicieron fue mirar los vasos sanguíneos de su corazón ni su riesgo del corazón en los próximos años. Para eso es la cita de seguimiento.' },
  { from: 'las arterias del corazón', to: 'los vasos sanguíneos del corazón' },
  { from: 'to work on the longer-term picture: blood pressure, cholesterol, and so on', to: 'to work on your heart health over the years: blood pressure, cholesterol, and so on' },
  { from: 'para trabajar el panorama a largo plazo: presión arterial, colesterol, etc.', to: 'para cuidar la salud de su corazón con los años: presión arterial, colesterol, etc.' },
  { from: "I'll flag that for the team so someone can help you get it on the calendar.", to: "I'll tell the team so someone can help you book it." },
  { from: 'lo señalo al equipo para que alguien le ayude a conseguir la cita.', to: 'se lo digo al equipo para que alguien le ayude a pedir la cita.' },
  // Infection.
  { from: 'the area can look slightly angrier in the first day before it turns the corner.', to: 'the area can look a little more red or swollen in the first day before it starts to get better.' },
  { from: 'and whether they feel systemically unwell.', to: 'and whether they feel sick all over (fever, chills, or very weak).' },
  { from: 'call your clinician first and let them make that call.', to: 'call your doctor first and let them decide.' },
  { from: 'call your doctor first and let them make that call.', to: 'call your doctor first and let them decide.' },
  { from: "Let me put a number on it so it's easy to hold onto. You should be turning the corner within a couple of days.", to: 'You should start to feel better within a couple of days.' },
  { from: 'Le pongo un número para que sea fácil de recordar. Debería empezar a mejorar en un par de días.', to: 'Debería empezar a mejorar en un par de días.' },
  { from: "that's not something to wait out — it means you need to be looked at again,", to: "don't wait it out: you need to be checked again," },
  { from: 'if you spike a fever,', to: 'if you get a fever,' },
  { from: "If you ever call 911 and you're worried it might be sepsis, say that word — it changes how quickly they move.", to: 'If you ever call 911 and you\'re worried the infection has spread through your body, say the word "sepsis": it helps them move faster.' },
  { from: "If you ever call 911 and you're worried it might be sepsis, say that word: it changes how quickly they move.", to: 'If you ever call 911 and you\'re worried the infection has spread through your body, say the word "sepsis": it helps them move faster.' },
  { from: 'Y si llama al 911 y le preocupa que sea sepsis, diga esa palabra: cambia la rapidez con la que actúan.', to: 'Y si llama al 911 y le preocupa que la infección se haya extendido por el cuerpo, diga la palabra "sepsis": les ayuda a actuar más rápido.' },
  // Generic module (every other diagnosis).
  { from: 'I will stay with what is written there.', to: "I'll stick to what they say." },
  { from: 'Me limitaré a lo que está escrito allí.', to: 'Me voy a basar en lo que dicen.' },
  { from: 'Your paperwork lists this follow-up plan:', to: 'Your papers say your next visit is:' },
  { from: 'Please use those documented details when you make your plan.', to: 'Use those details when you set it up.' },
  { from: 'Sus documentos indican este plan de seguimiento:', to: 'Sus papeles dicen que su próxima cita es:' },
  { from: 'Use esos detalles documentados al organizar su plan.', to: 'Use esos datos al pedir su cita.' },
  {
    from: 'a normal emergency workup is a snapshot of that hour, not a conclusion,',
    to: 'a normal emergency workup shows how things were at that hour, not a final answer,',
  },
  {
    from: "That's real reassurance. But it's a snapshot, not a promise — so if things change,",
    to: "That's real reassurance. But it tells you about that day, not a promise about the next few days, so if things change,",
  },
  {
    from: "That's real reassurance, but it's a snapshot, not a promise, so if things change,",
    to: "That's real reassurance, but it tells you about today, not a promise about the next few days, so if things change,",
  },
  {
    from: 'una evaluación de emergencia normal es una foto de ese momento, no una conclusión,',
    to: 'una evaluación de emergencia normal muestra cómo estaban las cosas en ese momento, no es una respuesta final,',
  },
  {
    from: 'Eso es una tranquilidad real. Pero es una foto del momento, no una promesa. Así que si algo cambia,',
    to: 'Eso es una tranquilidad real. Pero habla de ese día, no es una promesa sobre los próximos días. Así que si algo cambia,',
  },
  {
    from: 'Eso es una tranquilidad real, pero es una foto del momento, no una promesa; así que si algo cambia,',
    to: 'Eso es una tranquilidad real, pero habla de hoy, no es una promesa sobre los próximos días; así que si algo cambia,',
  },
];

/** The ED phone prompt with the modules' hard phrases in plain words (every occurrence). */
export function applyEdPlainWording(prompt: string): string {
  if (!isEdCallFlowEnabled()) return prompt;
  let out = prompt;
  for (const { from, to } of PLAIN_WORDING) out = out.split(from).join(to);
  return out;
}

/** The in-ED prompt with the HOW THEY FEEL RIGHT NOW stage first. Unchanged when the first stage is not found once. */
export function applyEdInEdFeelingStage(prompt: string): string {
  if (!isEdCallFlowEnabled()) return prompt;
  for (const { anchor, stage } of Object.values(IN_ED_FEELING_STAGE)) {
    if (occursOnce(prompt, anchor)) return prompt.replace(anchor, () => stage + anchor);
  }
  logger.warn('ED call flow: in-ED first stage not found, feeling stage not added');
  return prompt;
}

function occursOnce(text: string, part: string): boolean {
  const at = text.indexOf(part);
  return at >= 0 && text.indexOf(part, at + part.length) < 0;
}

/**
 * The in-ED phone prompt with the one-turn alert: the after-alert steps become
 * one question, the policy allows the note line, step 8 names the medicines.
 * Unchanged (and logged) when any anchor is missing, so it never half-applies.
 */
export function applyEdInEdCallFlow(prompt: string): string {
  if (!isEdCallFlowEnabled()) return prompt;
  const start = prompt.indexOf(POST_ALERT_START);
  const step8 = start >= 0 ? prompt.indexOf(POST_ALERT_STEP_8, start) : -1;
  const missing = [
    ...(occursOnce(prompt, POST_ALERT_START) && step8 > start ? [] : ['post_alert_steps']),
    ...IN_ED_REWRITES.filter((r) => !occursOnce(prompt, r.from)).map((r) => r.id),
  ];
  if (missing.length > 0) {
    logger.warn('ED call flow: anchors missing, in-ED prompt left as is', { missing });
    return prompt;
  }
  // The kept "8." (back to the next part) follows the four steps above as "5.".
  let out =
    prompt.slice(0, start + POST_ALERT_START.length) +
    IN_ED_POST_ALERT_STEPS +
    '\n5.' +
    prompt.slice(step8 + '\n8.'.length);
  for (const r of IN_ED_REWRITES) out = out.replace(r.from, () => r.to);
  return out;
}
