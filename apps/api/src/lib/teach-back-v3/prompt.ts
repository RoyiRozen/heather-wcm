/**
 * Teach-back v3 (WS-C, ED_TEACHBACK_ONE_PASS, on by default): the module
 * TEACH-BACK section, the at-home reinforcement section and the fixed lines
 * Heather says around a teach-back answer. Pure: no I/O, no clock, no switch
 * read (the callers decide whether v3 applies and pass the inputs in).
 *
 * One pass, by topic (D1, D2): each topic's question is asked once, right
 * after that topic is taught; Heather praises what is right, corrects what is
 * wrong once, adds what is missing, logs once and moves on. At home (D13) only
 * the topics still open from earlier contacts are reinforced, once each.
 * Plan: docs/ed-pilot-2026-10-16/PLAN.md 6.3.1 and 6.3.2, Appendix C L2 to L14.
 *
 * Heather's words in this file are English and Spanish with the same meaning
 * (O11). No em or en dashes in any string here.
 */
import type { TeachBackTopic } from '../teach-back-v2/topics';
import {
  TEACH_BACK_V3_QUESTIONS,
  TEACH_BACK_V3_STANDING_RULE,
  TEACH_BACK_V3_TOPIC_STAGE,
  TEACH_BACK_V3_STAGE_ORDER,
  type TeachBackV3InEdStage,
} from './types';

export type TeachBackV3Language = 'en' | 'es';

type Pair = { en: string; es: string };

const L = (lang: TeachBackV3Language, pair: Pair): string => (lang === 'es' ? pair.es : pair.en);

/** The in-ED conversation order of the topics (TB stage order, 6.3.1 table). */
export const TEACH_BACK_V3_IN_ED_TOPIC_ORDER: readonly TeachBackTopic[] = [
  'DIAGNOSIS_AND_UNCERTAINTY',
  'PENDING_RESULTS',
  'MEDICATIONS_START',
  'MEDICATIONS_CHANGE_STOP',
  'HOME_CARE',
  'FOLLOW_UP_APPOINTMENTS',
  'RETURN_PRECAUTIONS',
];

/** Appendix C lines Heather says around the warning-signs answer (L12, L13, L14). */
export const TEACH_BACK_V3_LINES = {
  /** L12: after an answer. Placeholders are filled by Heather from WHERE TO GO. */
  afterAnswer: {
    en: 'The main ones are {key signs}. If any of these happen, {the one action}.',
    es: 'Las principales son {señales principales}. Si pasa alguna de estas, {la única acción}.',
  },
  /** L13: no answer, or only "yes". */
  noAnswer: {
    en: "That's okay. The main ones to remember are {key signs}.",
    es: 'Está bien. Las principales que debe recordar son {señales principales}.',
  },
  /** L14: an unsafe chest pain answer (driving, or being driven). */
  unsafeChestPain: {
    en: 'Please call 911 instead of driving. Help can start on the way.',
    es: 'Por favor llame al 911 en lugar de manejar. La ayuda puede empezar en el camino.',
  },
  /** The same "no answer" opener for any other topic. */
  noAnswerOther: {
    en: "That's okay.",
    es: 'Está bien.',
  },
  /** D3: the catch-all, once, after the warning-signs answer (the WHERE TO GO table carries the same words). */
  catchAll: {
    en: "This isn't the full list. Your discharge paperwork has other reasons to come back, and any new or worrying symptom is a reason to come back.",
    es: 'Esta no es la lista completa. Sus papeles de alta tienen otras razones para regresar, y cualquier síntoma nuevo o que le preocupe es una razón para regresar.',
  },
} as const;

/** Label for the key points of an item (6.3.2). */
export const TEACH_BACK_V3_KEY_POINTS_LABEL: Pair = {
  en: "Key points (say them if they're missing; the patient does not need to repeat them)",
  es: 'Puntos clave (dígalos si faltan; el paciente no necesita repetirlos)',
};

/** The sentence every in-ED stage ends with when the TEACH-BACK section has a question for it (6.3.2). */
export const TEACH_BACK_V3_STAGE_END_LINE: Pair = {
  en: "- Ask this stage's teach-back question now, before you move on (only when the TEACH-BACK section lists one for this stage).",
  es: '- Haz ahora la pregunta de repaso de esta etapa, antes de seguir (solo cuando la sección de ENSEÑANZA DE RETORNO tenga una para esta etapa).',
};

/** The default question per topic (Appendix C); HOME_CARE items carry their own. */
export function teachBackV3QuestionFor(
  topic: TeachBackTopic,
  lang: TeachBackV3Language,
  options: { chestPain?: boolean } = {}
): string | null {
  switch (topic) {
    case 'DIAGNOSIS_AND_UNCERTAINTY':
    case 'PENDING_RESULTS':
      return L(lang, TEACH_BACK_V3_QUESTIONS.diagnosis);
    case 'MEDICATIONS_START':
    case 'MEDICATIONS_CHANGE_STOP':
      return L(lang, TEACH_BACK_V3_QUESTIONS.medicine);
    case 'FOLLOW_UP_APPOINTMENTS':
      return L(lang, TEACH_BACK_V3_QUESTIONS.followUp);
    case 'RETURN_PRECAUTIONS':
      return L(lang, options.chestPain ? TEACH_BACK_V3_QUESTIONS.warningSignsChestPain : TEACH_BACK_V3_QUESTIONS.warningSigns);
    default:
      return null;
  }
}

/** One teach-back item as the v3 section renders it (already in the call's language). */
export interface TeachBackV3SectionItem {
  /** The module item key Heather passes to log_teach_back_result. */
  key: string;
  topic: TeachBackTopic;
  /** The question, asked once. */
  ask: string;
  /** What a complete answer holds (Heather says what is missing). */
  keyPoints: string[];
  /** What Heather says to add or correct, when something is missing or wrong. */
  addLine: string;
  /** An instruction for Heather after the add line (not a line to say), e.g. "say the place WHERE TO GO gives". */
  addNote?: string;
  /** Chest pain warning signs: the unsafe "I'd drive" correction (L14) applies. */
  chestPain?: boolean;
}

/** The study domain whose open answer stands for a topic's teach-back answer (study mode, 6.3.4). */
const STUDY_DOMAIN_OF_TOPIC: Record<TeachBackTopic, Pair> = {
  DIAGNOSIS_AND_UNCERTAINTY: { en: 'domains 1 and 2', es: 'dominios 1 y 2' },
  PENDING_RESULTS: { en: 'domain 2', es: 'dominio 2' },
  MEDICATIONS_START: { en: 'domain 3', es: 'dominio 3' },
  MEDICATIONS_CHANGE_STOP: { en: 'domain 3', es: 'dominio 3' },
  HOME_CARE: { en: 'domain 3', es: 'dominio 3' },
  FOLLOW_UP_APPOINTMENTS: { en: 'domain 4', es: 'dominio 4' },
  RETURN_PRECAUTIONS: { en: 'domain 5', es: 'dominio 5' },
};

/** Where each topic is asked on the in-ED session (the TB stage that teaches it). */
const IN_ED_TOPIC_HEADING: Record<TeachBackTopic, Pair> = {
  DIAGNOSIS_AND_UNCERTAINTY: {
    en: 'DIAGNOSIS: ask right after you finish DIAGNOSIS IN PLAIN LANGUAGE.',
    es: 'DIAGNÓSTICO: pregunte justo después de terminar DIAGNÓSTICO EN LENGUAJE SENCILLO.',
  },
  PENDING_RESULTS: {
    en: 'RESULTS STILL PENDING: ask right after you finish DIAGNOSIS IN PLAIN LANGUAGE.',
    es: 'RESULTADOS PENDIENTES: pregunte justo después de terminar DIAGNÓSTICO EN LENGUAJE SENCILLO.',
  },
  MEDICATIONS_START: {
    en: 'NEW MEDICINE: ask right after you finish going over the main new required medicine (HOME CARE AND MEDICATIONS), before the next medicine.',
    es: 'MEDICAMENTO NUEVO: pregunte justo después de terminar de repasar el medicamento nuevo obligatorio principal (CUIDADO EN CASA Y MEDICAMENTOS), antes del siguiente medicamento.',
  },
  MEDICATIONS_CHANGE_STOP: {
    en: 'MEDICINES TO CHANGE OR STOP: ask right after you go over them (HOME CARE AND MEDICATIONS).',
    es: 'MEDICAMENTOS QUE CAMBIAN O SE SUSPENDEN: pregunte justo después de repasarlos (CUIDADO EN CASA Y MEDICAMENTOS).',
  },
  HOME_CARE: {
    en: 'HOME CARE: ask right after you finish the home-care instructions (HOME CARE AND MEDICATIONS).',
    es: 'CUIDADO EN CASA: pregunte justo después de terminar las instrucciones de cuidado en casa (CUIDADO EN CASA Y MEDICAMENTOS).',
  },
  FOLLOW_UP_APPOINTMENTS: {
    en: 'FOLLOW-UP: ask right after you say their follow-up plan (FOLLOW-UP PLAN).',
    es: 'SEGUIMIENTO: pregunte justo después de decir su plan de seguimiento (PLAN DE SEGUIMIENTO).',
  },
  RETURN_PRECAUTIONS: {
    en: 'WARNING SIGNS: ask right after you teach the warning signs (from WHERE TO GO).',
    es: 'SEÑALES DE ALARMA: pregunte justo después de enseñar las señales de alarma (de A DÓNDE IR).',
  },
};

/**
 * R2 P1-8: the warning-signs heading when no WHERE TO GO block rides the prompt
 * (ED_WHERE_TO_GO off, or no table row): the signs come from the module's RED
 * FLAGS lists and their discharge warning list, never a block that is not there.
 */
const IN_ED_WARNING_SIGNS_HEADING_NO_WHERE_TO_GO: Pair = {
  en: 'WARNING SIGNS: ask right after you teach the warning signs (from the RED FLAGS lists and their discharge warning list).',
  es: 'SEÑALES DE ALARMA: pregunte justo después de enseñar las señales de alarma (de las listas de SEÑALES DE ALARMA y de su lista de alarma del alta).',
};

function inEdTopicHeading(topic: TeachBackTopic, whereToGo: boolean): Pair {
  return topic === 'RETURN_PRECAUTIONS' && !whereToGo ? IN_ED_WARNING_SIGNS_HEADING_NO_WHERE_TO_GO : IN_ED_TOPIC_HEADING[topic];
}

/** At home (D13): when in the call each reinforced topic goes. Always after the symptom check. */
const AT_HOME_TOPIC_HEADING: Record<TeachBackTopic, Pair> = {
  DIAGNOSIS_AND_UNCERTAINTY: {
    en: 'WHAT THE TESTS FOUND AND WHAT IS STILL UNCERTAIN: right after the symptom check (SYMPTOMS).',
    es: 'LO QUE ENCONTRARON LAS PRUEBAS Y LO QUE SIGUE SIN SER SEGURO: justo después de la revisión de síntomas (SÍNTOMAS).',
  },
  PENDING_RESULTS: {
    en: 'RESULTS STILL PENDING: right after the symptom check (SYMPTOMS).',
    es: 'RESULTADOS PENDIENTES: justo después de la revisión de síntomas (SÍNTOMAS).',
  },
  MEDICATIONS_START: {
    en: 'THE NEW REQUIRED MEDICINE: when you go over that medicine (MEDICATIONS).',
    es: 'EL MEDICAMENTO NUEVO OBLIGATORIO: cuando repase ese medicamento (MEDICAMENTOS).',
  },
  MEDICATIONS_CHANGE_STOP: {
    en: 'MEDICINES TO CHANGE OR STOP: when you go over the medicines (MEDICATIONS).',
    es: 'MEDICAMENTOS QUE CAMBIAN O SE SUSPENDEN: cuando repase los medicamentos (MEDICAMENTOS).',
  },
  HOME_CARE: {
    en: 'HOME CARE: right after the symptom check (SYMPTOMS).',
    es: 'CUIDADO EN CASA: justo después de la revisión de síntomas (SÍNTOMAS).',
  },
  FOLLOW_UP_APPOINTMENTS: {
    en: 'FOLLOW-UP: during the follow-up part of the call (FOLLOW-UP).',
    es: 'SEGUIMIENTO: durante la parte de seguimiento de la llamada (SEGUIMIENTO).',
  },
  RETURN_PRECAUTIONS: {
    en: 'WARNING SIGNS: right after the symptom check (SYMPTOMS).',
    es: 'SEÑALES DE ALARMA: justo después de la revisión de síntomas (SÍNTOMAS).',
  },
};

/** The in-ED stage of a topic, for the web (staged) path's per-phase filter. */
export function teachBackV3StageOf(topic: TeachBackTopic): TeachBackV3InEdStage {
  return TEACH_BACK_V3_TOPIC_STAGE[topic];
}

/** Web (staged) path: which voice phase renders a topic's question. */
export function teachBackV3PhaseOf(topic: TeachBackTopic): 'assessment' | 'behavioral' | 'coaching' {
  const stage = TEACH_BACK_V3_TOPIC_STAGE[topic];
  return stage === 'TB_DIAGNOSIS' ? 'assessment' : stage === 'TB_HOMECARE' ? 'behavioral' : 'coaching';
}

/** Order items by the in-ED topic order, keeping the module's order inside a topic. */
export function orderItemsForInEd<T extends { topic: TeachBackTopic }>(items: readonly T[]): T[] {
  const rank = (topic: TeachBackTopic) => TEACH_BACK_V3_IN_ED_TOPIC_ORDER.indexOf(topic);
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item.topic) - rank(b.item.topic) || a.index - b.index)
    .map(({ item }) => item);
}

function studyRulesLines(lang: TeachBackV3Language): string[] {
  return lang === 'es'
    ? [
        'Este paciente respondió primero las PREGUNTAS DEL ESTUDIO: sus respuestas abiertas son sus respuestas de repaso, así que no haga las preguntas de abajo.',
        'Justo después de enseñar cada tema, responda a su respuesta del estudio para ese tema: elogie lo que está bien, de forma concreta; corrija una vez, con claridad, lo que esté mal o sea peligroso; agregue en una o dos frases los puntos clave que faltaron. Si esa respuesta fue silencio o solo "sí", diga los puntos clave y regístrelo como "unscorable".',
        '- Luego llame a log_teach_back_result una sola vez para ese elemento con su respuesta del estudio como patientWords (attempts 1) y pase al siguiente tema. No vuelva a un tema en este contacto.',
      ]
    : [
        'This patient answered the STUDY QUESTIONS first: their open answers are their teach-back answers, so do not ask the questions below.',
        'Right after you teach each topic, respond to their study answer for it: praise what is right, specifically; correct anything wrong or unsafe, plainly, once; add the key points they missed in one or two sentences. If that answer was silence or only "yes", say the key points and record it as "unscorable".',
        '- Then call log_teach_back_result once for that item with their study answer as patientWords (attempts 1) and go to the next topic. Never come back to a topic in this contact.',
      ];
}

function rulesLines(lang: TeachBackV3Language, options: { recordBaselineFirst?: boolean }): string[] {
  const lines: string[] = [];
  if (lang === 'es') {
    lines.push(
      'El repaso aquí es refuerzo, no un examen. Un "sí" no dice nada, así que pida sus propias palabras; nunca pregunte "¿entendió?" ni "¿tiene sentido?".',
      'Haga la pregunta de cada tema UNA sola vez, justo después de terminar de enseñar ese tema (nunca las deje para el final), y luego:',
      '- Si respondió: elogie lo que está bien, de forma concreta. Corrija lo que esté mal o sea peligroso, con claridad, una vez. Agregue en una o dos frases los puntos clave que faltaron. Luego siga adelante.',
      '- Si hubo silencio o solo dijo "sí": eso no es una respuesta. Diga "Está bien", dé los puntos clave en una o dos frases, regístrelo como "unscorable" y siga adelante.',
      '- Luego llame a log_teach_back_result una sola vez para ese elemento (outcome es su impresión general; attempts 1; patientWords solo lo que dijo el paciente) y pase al siguiente tema. No vuelva a un tema en este contacto.'
    );
    if (options.recordBaselineFirst) {
      lines.push(
        'Cuando llegue la primera respuesta de un tema, regístrela con record_baseline_understanding antes de agregar o corregir nada; luego agregue o corrija una vez, registre esa misma respuesta con log_teach_back_result y siga adelante. Si solo dijo "sí", no dijo nada o no se entendió el audio, registre outcome "unscorable": no es una respuesta incorrecta, es la falta de una.'
      );
    }
    return lines;
  }
  lines.push(
    'Teach-back here is reinforcement, not a test. A yes means nothing, so ask for their own words; never ask "do you understand?" or "does that make sense?".',
    "Ask each topic's question ONCE, right after you finish teaching that topic (never save them for the end), then:",
    '- They answered: praise what is right, specifically. Correct anything wrong or unsafe, plainly, once. Add the key points they missed in one or two sentences. Then move on.',
    '- Silence or only "yes" is no answer: say "That\'s okay," give the key points in one or two sentences, record it as "unscorable", and move on.',
    '- Then call log_teach_back_result once for that item (outcome is your overall read; attempts 1; patientWords only what the patient said) and go to the next topic. Never come back to a topic in this contact.'
  );
  if (options.recordBaselineFirst) {
    lines.push(
      'When the first answer to a topic comes, record it with record_baseline_understanding before you add or correct anything; then add or correct once, record that same answer with log_teach_back_result, and move on. If they only said "yes", said nothing, or the audio was unusable, record outcome "unscorable": that is not a wrong answer, it is the absence of one.'
    );
  }
  return lines;
}

function warningSignsAfterAnswer(lang: TeachBackV3Language, chestPain: boolean, whereToGo: boolean): string[] {
  if (lang === 'es') {
    const source = whereToGo
      ? '(las señales principales que faltaron y la única acción de A DÓNDE IR; una señal que A DÓNDE IR marca para llamar al 911 significa llamar al 911 ahora, sin manejar), y después su frase "Esta no es la lista completa", si todavía no la dijo.'
      : `(las señales principales que faltaron, y la acción: llamar al 911 para las de emergencia, si no regresar a la sala de emergencias), y después, una vez: "${TEACH_BACK_V3_LINES.catchAll.es}"`;
    return [
      `  Después de su respuesta: elogie lo que dijo bien, de forma concreta${
        chestPain ? `; si dijo que manejaría o que alguien lo llevaría, diga: "${TEACH_BACK_V3_LINES.unsafeChestPain.es}"` : '; corrija una vez lo que sea peligroso'
      }; luego: "${TEACH_BACK_V3_LINES.afterAnswer.es}" ${source}`,
      `  Sin respuesta, o solo "sí": "${TEACH_BACK_V3_LINES.noAnswer.es}" Luego la única acción y esa frase.`,
    ];
  }
  const source = whereToGo
    ? `(the key signs they missed and the one action from WHERE TO GO; a sign WHERE TO GO marks to call 911 means call 911 now, do not drive), and then its "This isn't the full list" line, if you have not said it yet.`
    : `(the key signs they missed, and the action: call 911 for the emergency ones, otherwise go back to the emergency department), and then, once: "${TEACH_BACK_V3_LINES.catchAll.en}"`;
  return [
    `  After their answer: praise what they got right, specifically${
      chestPain ? `; if they said they would drive or have someone drive them, say: "${TEACH_BACK_V3_LINES.unsafeChestPain.en}"` : '; correct anything unsafe once'
    }; then: "${TEACH_BACK_V3_LINES.afterAnswer.en}" ${source}`,
    `  No answer, or only "yes": "${TEACH_BACK_V3_LINES.noAnswer.en}" Then the one action and that line.`,
  ];
}

function itemLines(
  item: TeachBackV3SectionItem,
  lang: TeachBackV3Language,
  options: { askFirst: boolean; whereToGo: boolean; inEdStage?: boolean; study?: boolean }
): string[] {
  const es = lang === 'es';
  const lines: string[] = [`  [${item.key}]`];
  const nameHint = item.ask.includes('{name}')
    ? es
      ? ' ({name} = ese medicamento, con el nombre exacto de sus papeles)'
      : ' ({name} = that medicine, named exactly as on their papers)'
    : '';
  const ask = options.study
    ? `  ${es ? 'Respuesta del estudio' : 'Study answer'}: ${L(lang, STUDY_DOMAIN_OF_TOPIC[item.topic])} ${es ? '(no haga la pregunta)' : '(do not ask the question)'}`
    : `  ${es ? 'Pregunte' : 'Ask'}: "${item.ask}"${nameHint}`;
  const keyPoints = `  ${L(lang, TEACH_BACK_V3_KEY_POINTS_LABEL)}: ${item.keyPoints.join('; ')}`;
  if (options.askFirst) lines.push(ask, keyPoints);
  else lines.push(keyPoints, ask);
  if (item.topic === 'RETURN_PRECAUTIONS') {
    // In the ED the stage (FOLLOW-UP PLAN, THEN WARNING SIGNS) carries the steps
    // after the answer, so they are written once (R3 duplicate item 2).
    if (options.inEdStage) {
      lines.push(
        es
          ? '  Después de su respuesta: los pasos de la etapa PLAN DE SEGUIMIENTO, LUEGO SEÑALES DE ALARMA.'
          : '  After their answer: the steps in the FOLLOW-UP PLAN, THEN WARNING SIGNS stage.'
      );
    } else {
      lines.push(...warningSignsAfterAnswer(lang, item.chestPain === true, options.whereToGo));
    }
    // With the WHERE TO GO block in the prompt, its fallback is not rendered (R3 duplicate item 3).
    if (!options.whereToGo) {
      lines.push(`  ${es ? 'Para agregar o corregir, diga' : 'To add or correct, say'}: "${item.addLine}"`);
    }
  } else {
    lines.push(`  ${es ? 'Si falta algo o algo está mal, diga' : 'If anything is missing or wrong, say'}: "${item.addLine}"`);
    if (item.addNote) lines.push(`  ${item.addNote}`);
  }
  return lines;
}

/** Group items by topic, keeping the given order. */
function groupByTopic(items: readonly TeachBackV3SectionItem[]): Array<{ topic: TeachBackTopic; items: TeachBackV3SectionItem[] }> {
  const groups: Array<{ topic: TeachBackTopic; items: TeachBackV3SectionItem[] }> = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (last && last.topic === item.topic) last.items.push(item);
    else groups.push({ topic: item.topic, items: [item] });
  }
  return groups;
}

/**
 * The module TEACH-BACK section for the in-ED session (and any contact that
 * is not an at-home reinforcement): items grouped by topic in conversation
 * order, each with where to ask it, the question, the key points and what to
 * add. Null when there is nothing to ask.
 */
export function buildTeachBackV3InEdSection(options: {
  language: TeachBackV3Language;
  items: readonly TeachBackV3SectionItem[];
  recordBaselineFirst?: boolean;
  /** A WHERE TO GO block rides this prompt (the warning signs are taught from it). */
  whereToGo?: boolean;
  /**
   * ED_STUDY_ASSESSMENT (6.3.4): a study participant's in-ED session. Their
   * open study answers are the teach-back answers, so no question is asked
   * here; Heather responds to the study answer for each topic (R3 P1-2).
   */
  study?: boolean;
}): string | null {
  const { language: lang } = options;
  if (options.items.length === 0) return null;
  const es = lang === 'es';
  const lines: string[] = [
    es ? '--- ENSEÑANZA DE RETORNO (una sola vez, por tema) ---' : '--- TEACH-BACK (one pass, by topic) ---',
    ...(options.study ? studyRulesLines(lang) : rulesLines(lang, { recordBaselineFirst: options.recordBaselineFirst })),
  ];
  for (const group of groupByTopic(orderItemsForInEd(options.items))) {
    lines.push('');
    lines.push(L(lang, inEdTopicHeading(group.topic, options.whereToGo === true)));
    if (group.items.length > 1) {
      lines.push(
        es
          ? '  Un tema, una pregunta: hágala una vez y registre cada elemento de abajo con esa misma respuesta.'
          : '  One topic, one question: ask it once and log each item below with that same answer.'
      );
    }
    group.items.forEach((item, index) => {
      if (index > 0) lines.push('');
      lines.push(
        ...itemLines(item, lang, {
          askFirst: true,
          whereToGo: options.whereToGo === true,
          inEdStage: true,
          study: options.study === true,
        })
      );
    });
  }
  return lines.join('\n');
}

/** Which at-home contact this is, for the D13 reinforcement limits. */
export type TeachBackV3Touchpoint = 'day2' | 'day7';

/**
 * R3 verify (N-07 follow-up): how the follow-up header says to give a topic's
 * key points. The warning signs go one sign per short sentence, at most three
 * before a check-in (the SLOWLY rule); any other topic in one or two sentences.
 */
function followUpSayClause(lang: TeachBackV3Language, items: readonly TeachBackV3SectionItem[]): string {
  const warning = items.some((item) => item.topic === 'RETURN_PRECAUTIONS');
  const other = items.some((item) => item.topic !== 'RETURN_PRECAUTIONS');
  if (lang === 'es') {
    if (warning && other) {
      return 'diga sus puntos clave (las señales de alarma: una señal por frase corta, como máximo tres antes de una verificación; cualquier otro tema: en una o dos frases)';
    }
    return warning
      ? 'diga sus puntos clave, una señal por frase corta (como máximo tres antes de una verificación),'
      : 'diga sus puntos clave en una o dos frases';
  }
  if (warning && other) {
    return 'say its key points (the warning signs: one sign per short sentence, at most three before a check-in; any other topic: in one or two sentences)';
  }
  return warning
    ? 'say its key points, one sign per short sentence (at most three before a check-in)'
    : 'say its key points in one or two sentences';
}

/**
 * The at-home reinforcement section (D13): one short reinforcement for each
 * topic still open, in safety order, after the symptom check; nothing for the
 * closed topics. Null when nothing is open. The goals stored on a touchpoint
 * (the Day 2 and Day 7 presets ask to re-check every item) are overridden here.
 */
export function buildTeachBackV3ReinforcementSection(options: {
  language: TeachBackV3Language;
  touchpoint: TeachBackV3Touchpoint;
  /** Already selected and ordered (selectReinforcementTopics). */
  items: readonly TeachBackV3SectionItem[];
  recordBaselineFirst?: boolean;
  /** A WHERE TO GO block rides this prompt (the warning signs are taught from it). */
  whereToGo?: boolean;
}): string | null {
  const { language: lang } = options;
  if (options.items.length === 0) return null;
  const es = lang === 'es';
  const lines: string[] = [];
  const say = followUpSayClause(lang, options.items);
  if (es) {
    lines.push(
      '--- REFUERZO DE LA ENSEÑANZA DE RETORNO (en esta llamada: solo los temas de abajo, una vez cada uno) ---',
      `Estos temas quedaron pendientes en su último repaso. Después de la revisión de síntomas, en un momento natural, tome cada uno UNA sola vez, en este orden: ${say} y luego haga su pregunta una vez. Después de su respuesta, elogie lo que está bien y corrija una vez lo que esté mal o sea peligroso, y luego agregue solo lo que le faltó, con las líneas de abajo; llame a log_teach_back_result una vez para ese elemento y siga adelante. Si solo dice "sí" o no dice nada, regístrelo como "unscorable".`,
      'No repase ningún otro tema de la enseñanza de retorno en esta llamada, aunque los objetivos de arriba pidan revisar todos los elementos. (La verificación después de una instrucción de alerta no es un tema de repaso: hágala como dicen los pasos de escalación.)'
    );
  } else {
    lines.push(
      '--- TEACH-BACK FOLLOW-UP (this call: only the topics below, once each) ---',
      `These topics were still open after their last teach-back. After the symptom check, at a natural point, take each one ONCE, in this order: ${say}, then ask its question once. After their answer, praise what is right and correct anything wrong or unsafe once, then add only what they missed, using the lines below; call log_teach_back_result once for the item, and move on. If they only say "yes" or nothing, record it as "unscorable".`,
      'Do not go back over any other teach-back topic on this call, even if the goals above ask to re-check every item. (The check after an alert instruction is not a teach-back topic: do it as the escalation steps say.)'
    );
  }
  if (options.recordBaselineFirst) {
    lines.push(
      es
        ? 'Registre primero la respuesta con record_baseline_understanding, antes de agregar o corregir nada; luego la misma respuesta con log_teach_back_result.'
        : 'Record the answer with record_baseline_understanding first, before you add or correct anything; then the same answer with log_teach_back_result.'
    );
  }
  let n = 0;
  for (const group of groupByTopic(options.items)) {
    n += 1;
    lines.push('');
    lines.push(`${n}. ${L(lang, AT_HOME_TOPIC_HEADING[group.topic])}`);
    if (group.items.length > 1) {
      lines.push(
        es
          ? '  Un tema, una pregunta: hágala una vez y registre cada elemento de abajo con esa misma respuesta.'
          : '  One topic, one question: ask it once and log each item below with that same answer.'
      );
    }
    group.items.forEach((item, index) => {
      if (index > 0) lines.push('');
      lines.push(...itemLines(item, lang, { askFirst: false, whereToGo: options.whereToGo === true }));
    });
  }
  return lines.join('\n');
}

/** The standing rule (6.3.2), re-exported for the mechanics block. */
export function teachBackV3StandingRule(lang: TeachBackV3Language): string {
  return L(lang, TEACH_BACK_V3_STANDING_RULE);
}

/** The in-ED stages in order, for tests and the replay. */
export const TEACH_BACK_V3_IN_ED_STAGES = TEACH_BACK_V3_STAGE_ORDER;
