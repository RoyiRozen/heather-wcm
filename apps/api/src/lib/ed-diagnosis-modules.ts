/**
 * ED-Discharge Diagnosis Modules — WCM ED pilot (Radhika / Sowmya / Brock)
 *
 * Why this file exists
 * --------------------
 * `ed-discharge-protocol.draft.ts` supplies the *generic* ED-discharge stage
 * prompts (greeting → appointments → medications → warning symptoms → close).
 * That generic flow is correct for "any ED discharge" but it cannot carry the
 * clinical specificity the WCM pilot needs: the three enrolled diagnoses have
 * different follow-up clocks, different red flags, different expected recovery
 * courses, and different patient misconceptions. Asking a low-risk chest-pain
 * patient the abdominal-pain questions is not just noise — it is the wrong
 * safety net.
 *
 * This module adds ONE layer on top of the existing draft: a per-diagnosis
 * content block appended to the stage prompt the draft already builds. Nothing
 * about the realtime loop, stage advancement, tool registration, or
 * session.update mechanics changes (per CLAUDE.md: extend, don't rewrite).
 *
 *   buildEdDischargeStagePrompt(...)            ← unchanged, from the draft
 *     + buildDiagnosisModuleBlock(...)          ← this file
 *     = the ED stage prompt actually sent
 *
 * Design decisions (Royi, 2026-08-05)
 * -----------------------------------
 *   1. ONE ED protocol, three clinical modules — not three protocols. Same
 *      `ed_discharge_3day` schedule and stage flow; the diagnosis is chosen at
 *      enrollment and swaps the content below.
 *   2. Teach-back is CLOSED-LOOP AND SCORED: elicit → judge → re-teach once →
 *      re-elicit → log a per-item comprehension result.
 *   3. Red flags are TIERED: a short emergent list triggers "call 911 now" plus
 *      an escalation; everything else pages the study team.
 *
 * Evidence base (full citations in docs/ED_PILOT_IMPLEMENTATION_PLAN.md)
 * ---------------------------------------------------------------------
 * The single most important finding shaping this file: Engel et al.
 * (Ann Emerg Med 2009;53:454) — ED patients recognize their own comprehension
 * deficit only **20%** of the time. A yes/no "does that make sense?" is
 * therefore worthless as a signal. Every teach-back item below must be
 * ELICITED (patient says it back in their own words), never ASSERTED.
 *
 * Second: Engel et al. (Acad Emerg Med 2012;19:E1035) — deficits by domain:
 * home care 80%, return precautions 79%, follow-up 39%, medications 22%,
 * diagnosis 14%. So the turn budget goes to return precautions and home care.
 * Confirm the diagnosis fast and move on.
 *
 * Third: every isolated "check-in" call RCT was null (Biese JAGS 2018 n=2,000;
 * van Loon-van Gaalen JAGS 2021 n=9,836; Cochrane CD004510). What worked
 * (COVID Watch Ann Intern Med 2022; Project RED Ann Intern Med 2009) paired
 * outreach with a human who could act. The escalation path is the intervention;
 * the conversation is how we find the patients who need it.
 *
 * NOT wired in yet. Gated behind ED_DISCHARGE_PROTOCOL_ENABLED like the draft,
 * and additionally requires a diagnosis on the patient record. Absent a
 * diagnosis the generic draft prompts render exactly as they do today.
 */

import type { VoiceConversationPhase } from './voice-phase-config';
import type {
  EdDischargeContext,
  EdDischargeLanguage,
} from './ed-discharge-protocol.draft';
import { topicForItemKey, type TeachBackTopic } from './teach-back-v2/topics';
import { isEdWhereToGoEnabled } from '../../../../packages/triage/src/ed-pilot/settings';
import {
  buildTeachBackV3InEdSection,
  buildTeachBackV3ReinforcementSection,
  teachBackV3PhaseOf,
  teachBackV3QuestionFor,
  type TeachBackV3SectionItem,
  type TeachBackV3Touchpoint,
} from './teach-back-v3/prompt';

// ============================================================================
// Types
// ============================================================================

/**
 * The three diagnoses enrolled in the WCM ED pilot. Values are stable strings
 * persisted on the patient record — do not rename without a migration.
 */
export type EdDiagnosisKey =
  | 'abdominal_pain_normal_workup'
  | 'chest_pain_normal_workup'
  | 'infection_antibiotics';

export const ED_DIAGNOSIS_KEYS: readonly EdDiagnosisKey[] = [
  'abdominal_pain_normal_workup',
  'chest_pain_normal_workup',
  'infection_antibiotics',
] as const;

export function isEdDiagnosisKey(value: unknown): value is EdDiagnosisKey {
  return (
    typeof value === 'string' &&
    (ED_DIAGNOSIS_KEYS as readonly string[]).includes(value)
  );
}

/**
 * A single teach-back target. `mustCover` are the concepts the patient's OWN
 * WORDS must contain for the item to score `correct` — they are grading keys
 * for the model, never a script to read aloud.
 */
export interface TeachBackItem {
  /** Stable key persisted with the comprehension result. */
  key: string;
  /** Which stage elicits this item. */
  phase: Extract<VoiceConversationPhase, 'assessment' | 'behavioral' | 'coaching'>;
  /** Priority 1 = always elicit; 2 = elicit if the call is going well on time. */
  priority: 1 | 2;
  /** How Heather opens the elicitation. Responsibility on her, never a quiz. */
  elicit: { en: string; es: string };
  /** Concepts the patient's restatement must contain to score `correct`. */
  mustCover: { en: string[]; es: string[] };
  /** What Heather re-teaches on a partial/incorrect first attempt. */
  reteach: { en: string; es: string };
  /**
   * Teach-back v3 (ED_TEACHBACK_ONE_PASS): the one-pass wording, used only
   * when the call site renders the v3 section. Omitted fields fall back to the
   * topic's question (teach-back-v3/types.ts), `mustCover` and `reteach`.
   */
  v3?: {
    elicit?: { en: string; es: string };
    keyPoints?: { en: string[]; es: string[] };
    addLine?: { en: string; es: string };
    /** The add line when a WHERE TO GO block rides the prompt (R3 P1-12: the place comes from WHERE TO GO). */
    addLineWhereToGo?: { en: string; es: string };
    /** An instruction for Heather (not a line to say) after the add line, with a WHERE TO GO block. */
    addNoteWhereToGo?: { en: string; es: string };
  };
}

export interface RedFlag {
  key: string;
  /** Patient-facing description, plain language, ≤8th grade. */
  en: string;
  es: string;
}

/** Final prompt review F-29: what to do for an urgent-tier key that is not a symptom (module v3 `notASign`). */
export interface NotASignAction {
  en: string;
  es: string;
  whereToGo?: { en: string; es: string };
}

export interface EdDiagnosisModule {
  key: EdDiagnosisKey | 'generic';
  label: { en: string; es: string };
  /**
   * How Heather names the diagnosis. Deliberately honest about uncertainty —
   * assigning an unsupported specific label is what anchors the miss on return
   * (Medford-Davis, Emerg Med J 2016).
   */
  plainLanguageFraming: { en: string; es: string };
  /**
   * The misconception this population reliably holds. Correcting it is a
   * first-class goal of the call, not a nicety: "normal test = nothing wrong,
   * no need to come back" is the dominant error in both pain cohorts.
   */
  misconception: { en: string; es: string };
  /**
   * The one question with the highest diagnostic yield for this cohort. Ask it
   * early in assessment, in these words, every call.
   */
  keyQuestion: { en: string; es: string };
  /**
   * The Day-0 in-ED session (callVariant 'teach_back'), where the patient has
   * not left the emergency department yet. `keyQuestion` and some framing are
   * written for the call after they get home ("Since you left…"), which on the
   * Oct 14, 2026 test call had Heather asking a patient still in the ED what
   * had changed since they left. Same clinical content, present/future tense.
   * Pending Brock/Nadine review (phrasing only; no tier or concept changes).
   */
  inEd?: {
    /** Replaces plainLanguageFraming when it assumes the visit is over. */
    plainLanguageFraming?: { en: string; es: string };
    /** Replaces keyQuestion: teach the sign to watch for after they leave. */
    keyPoint: { en: string; es: string };
  };
  /** Guideline-anchored follow-up clock, stated to the patient. */
  followUpGuidance: { en: string; es: string };
  /**
   * What is EXPECTED and must NOT trigger escalation. Omitting this is how a
   * follow-up program floods the ED with false positives (see cellulitis day-1
   * inflammation and post-pneumonia cough below).
   */
  expectedCourse: { en: string[]; es: string[] };
  redFlags: {
    /** "Call 911 now" + escalation. Keep this list SHORT and unambiguous. */
    emergent: RedFlag[];
    /** Escalate to the study/ED team; patient advised to be seen today. */
    urgent: RedFlag[];
  };
  teachBackItems: TeachBackItem[];
  /**
   * Teach-back v3 (WS-C, ED_TEACHBACK_ONE_PASS): module text used instead of
   * today's when the call site passes the v3 option (the R3 and R1 review
   * fixes). Omitted fields keep today's text. Switch off never reads it.
   */
  v3?: {
    plainLanguageFraming?: { en: string; es: string };
    inEdPlainLanguageFraming?: { en: string; es: string };
    inEdKeyPoint?: { en: string; es: string };
    /** In-ED key point on a study participant's session (ED_STUDY_ASSESSMENT). */
    inEdKeyPointStudy?: { en: string; es: string };
    followUpGuidance?: { en: string; es: string };
    /** At home. */
    expectedCourse?: { en: string[]; es: string[] };
    /** In the emergency department. */
    inEdExpectedCourse?: { en: string[]; es: string[] };
    /** Red flag wording by key (the tier never changes). */
    redFlagText?: Record<string, { en: string; es: string }>;
    /**
     * Final prompt review F-29: urgent-tier keys that are not symptoms (a
     * missing follow-up visit, an antibiotic not picked up), each with what to
     * do. At home they leave the warning-sign list and get their own line after
     * its rule, so no 911 or emergency-department wording attaches to them; in
     * the ED they are left out (the follow-up and medicine topics cover them).
     * `{team}` is the care team (the study team for a study participant);
     * `whereToGo` is used when the WHERE TO GO block rides the prompt.
     */
    notASign?: Record<string, NotASignAction>;
    /** The misconception when the patient's own expected list (WHERE TO GO) replaces the generic expected course. */
    misconceptionWithOwnExpected?: { en: string; es: string };
  };
  source?: 'discharge_document';
  /** Cross-routing note surfaced to the model when demographics warrant it. */
  crossRouteNote?: { en: string; es: string };
}

// ============================================================================
// Module 1 — Abdominal pain with normal labs/imaging
// ============================================================================
//
// Clinical anchors:
//  - Toorenvliet, World J Surg 2010 (n=500): structured re-evaluation at 24h
//    changed the diagnosis in 30%, changed management in 17%, and sent 4% to
//    the OR — with only 1.2% delayed diagnosis and no added morbidity. The
//    24-hour re-check IS the intervention for this cohort.
//  - Dutch national guideline (Dig Surg 2015): patients with no specific
//    diagnosis "can safely be reevaluated the next day."
//  - Mahajan, JAMA Netw Open 2020: appendicitis missed in 6.0% of adults,
//    most within seven days; associated with misdiagnosis as constipation and
//    with imaging limited to plain film.
//  - Ochsner J 2023: a missed appendicitis roughly doubles the complicated-
//    appendicitis rate (54.4% vs 27.5%).
//  - WBC is elevated in only 70–90% of appendicitis; CT sensitivity in
//    practice is 80–96% (AHRQ PSNet). "Normal workup" does not exclude it.
//
// ⚠️ The 12–24h re-check interval rests on European observational data plus a
// Dutch national guideline plus US teaching consensus — there is NO graded US
// society recommendation. Flagged for Radhika/Sowmya sign-off.

const ABDOMINAL_PAIN: EdDiagnosisModule = {
  key: 'abdominal_pain_normal_workup',
  label: {
    en: 'Abdominal pain, normal labs and imaging',
    es: 'Dolor abdominal, laboratorios e imágenes normales',
  },
  plainLanguageFraming: {
    en: "Your tests in the emergency department didn't show a cause for the pain. That's good news — it means they didn't find anything that needed emergency treatment that day. It doesn't mean nothing is wrong, and it doesn't mean the pain isn't real. Belly pain often takes a day or two to show what it is, which is exactly why we're checking on you.",
    es: 'Sus pruebas en la sala de emergencias no mostraron una causa del dolor. Eso es una buena noticia: significa que no encontraron nada que necesitara tratamiento de emergencia ese día. No significa que no pase nada, ni que el dolor no sea real. El dolor abdominal a menudo tarda uno o dos días en mostrar qué es, y por eso lo estamos llamando.',
  },
  misconception: {
    en: 'This patient likely believes "my tests were normal, so there is nothing wrong and I should not go back." That belief is the main risk. Correct it warmly and explicitly: a normal emergency workup is a snapshot of that hour, not a conclusion, and coming back when the pain changes is the RIGHT thing to do — not an overreaction.',
    es: 'Es probable que este paciente crea "mis pruebas salieron normales, así que no pasa nada y no debo regresar". Esa creencia es el riesgo principal. Corríjala con calidez y claridad: una evaluación de emergencia normal es una foto de ese momento, no una conclusión, y regresar cuando el dolor cambia es lo CORRECTO, no una exageración.',
  },
  keyQuestion: {
    en: 'Since you left the emergency department, has the pain moved, or has it become focused in one spot?',
    es: 'Desde que salió de emergencias, ¿el dolor se ha movido o se ha concentrado en un solo lugar?',
  },
  inEd: {
    plainLanguageFraming: {
      en: "Your tests here today didn't show a cause for the pain. That's good news — it means they didn't find anything that needed emergency treatment today. It doesn't mean nothing is wrong, and it doesn't mean the pain isn't real. Belly pain often takes a day or two to show what it is, which is why it matters to know what to watch for once you're home.",
      es: 'Sus pruebas de hoy aquí no mostraron una causa del dolor. Eso es una buena noticia: significa que no encontraron nada que necesitara tratamiento de emergencia hoy. No significa que no pase nada, ni que el dolor no sea real. El dolor abdominal a menudo tarda uno o dos días en mostrar qué es, por eso importa saber qué vigilar cuando esté en casa.',
    },
    keyPoint: {
      en: "Once you're home, the change that matters most is pain that moves, or settles into one spot, especially the lower right side of your belly. If that happens, come back to the emergency department.",
      es: 'Cuando esté en casa, el cambio que más importa es un dolor que se mueve o se concentra en un solo lugar, sobre todo en el lado inferior derecho del abdomen. Si eso pasa, regrese a emergencias.',
    },
  },
  followUpGuidance: {
    en: "If the pain isn't getting better over the next day or two, they should get re-checked — with their regular doctor or an urgent care. Any warning sign means back to the emergency department right away. Pain that is gone and stayed gone does not need a re-check.",
    es: 'Si el dolor no mejora en uno o dos días, deben ser reevaluados por su médico de cabecera o en un centro de atención de urgencia. Cualquier señal de alarma significa regresar a emergencias de inmediato. Si el dolor desapareció y no ha vuelto, no necesita reevaluación.',
  },
  expectedCourse: {
    en: [
      'Pain that is slowly getting better day over day is the expected course.',
      'Mild soreness that comes and goes without fever, vomiting, or localization is not an emergency on its own.',
    ],
    es: [
      'Un dolor que mejora poco a poco día tras día es la evolución esperada.',
      'Molestia leve que va y viene, sin fiebre, vómito ni localización, no es una emergencia por sí sola.',
    ],
  },
  redFlags: {
    emergent: [
      { key: 'abd_severe_pain', en: 'Severe belly pain, or a belly that is hard and rigid to touch', es: 'Dolor abdominal severo, o un abdomen duro y rígido al tacto' },
      { key: 'abd_gi_bleed', en: 'Vomiting blood or material that looks like coffee grounds, or stools that are black, tarry, or very bloody', es: 'Vomitar sangre o material que parece café molido, o heces negras, alquitranadas o con mucha sangre' },
      { key: 'abd_syncope', en: 'Passing out, or feeling like they are about to pass out', es: 'Desmayarse, o sentir que se va a desmayar' },
    ],
    urgent: [
      { key: 'abd_localized', en: 'Pain that has moved or become focused in one area — especially the lower right side', es: 'Dolor que se ha movido o se ha concentrado en un área, especialmente el lado inferior derecho' },
      { key: 'abd_fever', en: 'A new fever, or a fever that is climbing', es: 'Fiebre nueva, o fiebre que va subiendo' },
      { key: 'abd_vomiting', en: 'Vomiting that will not stop, or not being able to keep fluids down', es: 'Vómito que no para, o no poder retener líquidos' },
      { key: 'abd_obstipation', en: 'Not being able to pass stool or gas', es: 'No poder evacuar ni expulsar gases' },
      { key: 'abd_worsening', en: 'Pain that is getting worse instead of better', es: 'Dolor que empeora en lugar de mejorar' },
    ],
  },
  crossRouteNote: {
    en: 'If this patient is over 65 and describes UPPER abdominal pain, treat a cardiac cause as possible — older adults commonly present that way. Ask about chest pressure, shortness of breath, sweating, and pain into the jaw, back, or arm, and escalate if present. (Geriatric ED Collaborative; 2021 AHA/ACC Chest Pain Guideline.)',
    es: 'Si este paciente tiene más de 65 años y describe dolor abdominal SUPERIOR, considere una causa cardíaca posible: los adultos mayores se presentan así con frecuencia. Pregunte por presión en el pecho, falta de aire, sudoración y dolor hacia la mandíbula, la espalda o el brazo, y escale si están presentes.',
  },
  teachBackItems: [
    {
      key: 'abd_return_precautions',
      phase: 'coaching',
      priority: 1,
      elicit: {
        en: "I want to make sure I explained this part clearly, because it's the part that matters most. If you were telling a family member what would make you go straight back to the emergency room — what would you tell them?",
        es: 'Quiero asegurarme de haber explicado bien esta parte, porque es la más importante. Si le estuviera diciendo a un familiar qué lo haría regresar de inmediato a emergencias, ¿qué le diría?',
      },
      mustCover: {
        en: ['pain moving or localizing to one spot', 'fever', 'persistent vomiting', 'severe or worsening pain'],
        es: ['dolor que se mueve o se localiza', 'fiebre', 'vómito persistente', 'dolor severo o que empeora'],
      },
      reteach: {
        en: "Let me go over the big ones again. Go back if the pain moves or settles into one spot — especially the lower right side. Go back if you get a fever, if you can't stop vomiting, or if the pain gets worse instead of better. And if the pain becomes severe, or your belly gets hard, call 911.",
        es: 'Repasemos los principales. Regrese si el dolor se mueve o se concentra en un punto, especialmente el lado inferior derecho. Regrese si le da fiebre, si no puede dejar de vomitar, o si el dolor empeora en lugar de mejorar. Y si el dolor se vuelve severo o su abdomen se pone duro, llame al 911.',
      },
      // Teach-back v3 (WS-C): the warning-signs question (L10); the key signs
      // come from WHERE TO GO, this list and line only when there is none.
      v3: {
        elicit: {
          en: "What's the most important thing that would make you come back to the ER?",
          es: '¿Qué es lo más importante que le haría volver a la sala de emergencias?',
        },
        addLine: {
          en: "The main ones are pain that moves or settles in one spot, especially the lower right side; a fever; vomiting that won't stop; and pain that gets worse instead of better. If any of these happen, go back to the emergency department now. If the pain becomes severe, or your belly gets hard, call 911.",
          es: 'Las principales son un dolor que se mueve o se concentra en un solo lugar, sobre todo en el lado inferior derecho; fiebre; vómito que no para; y un dolor que empeora en lugar de mejorar. Si pasa alguna de estas, regrese ahora a la sala de emergencias. Si el dolor se vuelve intenso, o su abdomen se pone duro, llame al 911.',
        },
      },
    },
    {
      key: 'abd_recheck_window',
      phase: 'assessment',
      priority: 1,
      // Sept 28, 2026 (approved by Royi; pending Brock/Nadine confirmation):
      // follows Dele's handout ("return ... for re-evaluation if your symptoms
      // are not improving"; belly pain takes time to declare itself). The old
      // text taught "looked at again within about a day ... come back to us",
      // which sent a patient with mild, improving pain back to the ED.
      elicit: {
        en: "If the pain isn't getting better over the next day or two, what's your plan?",
        es: 'Si el dolor no mejora en el próximo día o dos, ¿cuál es su plan?',
      },
      mustCover: {
        en: [
          'get re-checked if it is not improving over the next day or two',
          'regular doctor or urgent care, and the emergency department right away for the warning signs',
        ],
        es: [
          'volver a revisarse si no mejora en el próximo día o dos',
          'su médico de cabecera o una clínica de urgencias (urgent care), y el departamento de emergencias de inmediato ante las señales de alarma',
        ],
      },
      reteach: {
        en: "If the pain isn't getting better over the next day or two, get it checked again, with your regular doctor or an urgent care. If any of the warning signs show up, come back to the emergency department right away. Belly pain can take a day or two to show what it is, even when the first tests were fine.",
        es: 'Si el dolor no mejora en el próximo día o dos, vuelva a revisarse con su médico de cabecera o en una clínica de urgencias (urgent care). Si aparece alguna de las señales de alarma, regrese de inmediato al departamento de emergencias. El dolor abdominal puede tardar uno o dos días en mostrar qué es, aunque las primeras pruebas hayan salido bien.',
      },
      // Teach-back v3 (WS-C): the follow-up question (L6). The second key point
      // no longer carries the emergency department (the warning signs are their
      // own topic now: one question, one answer).
      v3: {
        elicit: {
          en: 'Who will you see next, and when?',
          es: '¿A quién va a ver después, y cuándo?',
        },
        // R3 P2-1 / R1-18: the key points answer "who and when"; the add line
        // drops the warning-signs sentence (its own topic) and urgent care
        // (WHERE TO GO sends a pain that is not improving to their regular doctor).
        keyPoints: {
          en: [
            'the follow-up their papers list, usually their primary care doctor, within the time the papers give',
            'their regular doctor checks it again if the pain is not getting better over the next day or two',
          ],
          es: [
            'el seguimiento que indican sus papeles, normalmente su médico de cabecera, en el plazo que dan los papeles',
            'su médico de siempre lo vuelve a revisar si el dolor no mejora en el próximo día o dos',
          ],
        },
        addLine: {
          en: "Please see your primary care doctor within the time your papers give. If the pain isn't getting better over the next day or two, have your regular doctor check it again. Belly pain can take a day or two to show what it is, even when the first tests were fine.",
          es: 'Por favor vea a su médico de cabecera en el plazo que dan sus papeles. Si el dolor no mejora en el próximo día o dos, pida a su médico de siempre que lo vuelva a revisar. El dolor abdominal puede tardar uno o dos días en mostrar qué es, aunque las primeras pruebas hayan salido bien.',
        },
      },
    },
    {
      key: 'abd_normal_not_nothing',
      phase: 'coaching',
      priority: 2,
      elicit: {
        en: 'And how would you explain what your test results meant, in your own words?',
        es: 'Y ¿cómo explicaría, en sus propias palabras, lo que significaron sus resultados?',
      },
      mustCover: {
        en: ['no emergency found that day', 'not a guarantee nothing is wrong', 'returning is appropriate if things change'],
        es: ['no se encontró una emergencia ese día', 'no garantiza que no pase nada', 'regresar es apropiado si algo cambia'],
      },
      reteach: {
        en: "The way I'd put it: they checked for the dangerous causes that day and didn't find one. That's real reassurance. But it's a snapshot, not a promise — so if things change, coming back is the right call, not a bother.",
        es: 'Yo lo diría así: ese día revisaron las causas peligrosas y no encontraron ninguna. Eso es una tranquilidad real. Pero es una foto del momento, no una promesa. Así que si algo cambia, regresar es lo correcto, no una molestia.',
      },
      // Teach-back v3 (WS-C): the diagnosis question (L2).
      v3: {
        elicit: {
          en: 'In your own words, what did the team find today, and what is still not certain?',
          es: 'En sus propias palabras, ¿qué encontró hoy el equipo y qué todavía no es seguro?',
        },
        keyPoints: {
          en: ['no dangerous cause was found in the emergency department', 'not a guarantee nothing is wrong', 'coming back is right if things change'],
          es: ['no se encontró una causa peligrosa en emergencias', 'no garantiza que no pase nada', 'regresar es lo correcto si algo cambia'],
        },
        addLine: {
          en: "The tests ruled out the dangerous causes they look for. That's real reassurance, but it's a snapshot, not a promise, so if things change, coming back is the right call, not a bother.",
          es: 'Las pruebas descartaron las causas peligrosas que buscan. Eso es una tranquilidad real, pero es una foto del momento, no una promesa; así que si algo cambia, regresar es lo correcto, no una molestia.',
        },
      },
    },
  ],
};

// ============================================================================
// Module 2 — Chest pain with normal labs/imaging (low-risk, ruled out)
// ============================================================================
//
// Clinical anchors:
//  - 2021 AHA/ACC Chest Pain Guideline (Circulation): low risk = <1% 30-day
//    death/MACE; discharge without urgent cardiac testing is reasonable
//    (COR 2a, LOE B-R). "There is no evidence that stress testing or cardiac
//    imaging within 30 days of the index ED visit improves outcomes."
//    Patient decision aids to improve understanding are COR 1, LOE B-R —
//    an explicit Class 1 mandate for exactly what this call does.
//  - ACEP Clinical Policy NSTE-ACS (Ann Emerg Med 2018), Level C consensus:
//    "Arrange follow-up in 1 to 2 weeks for low-risk patients in whom MI has
//    been ruled out."
//  - Natsui, Ann Emerg Med 2019 (n=7,988): ~10% never completed a referred
//    outpatient stress test; NONE of them went on to revascularization, and
//    there were no deaths. Chasing the stress test is low-yield.
//  - J Gen Intern Med 2024 (n=14,310): only 30.7% complete PCP follow-up at
//    14 days after ED discharge. THAT is the gap worth closing on this call.
//  - "Low risk is not no risk": ~1 in 100 to 1 in 50 has a 30-day event, and
//    MI is the #2 contributor to serious misdiagnosis-related harm in US EDs
//    (AHRQ 2022, miss rate 1.5%).
//
// So this module's job is: confirm a booked follow-up, reinforce risk-factor
// medications, and own the "new or different chest pain" trigger — NOT chase
// cardiac testing.

const CHEST_PAIN: EdDiagnosisModule = {
  key: 'chest_pain_normal_workup',
  label: {
    en: 'Chest pain, normal labs and imaging',
    es: 'Dolor de pecho, laboratorios e imágenes normales',
  },
  plainLanguageFraming: {
    en: "In the emergency department they checked your heart with blood tests and a heart tracing, and those looked normal. That means they ruled out a heart attack that day, and that your risk over the next month is low. It doesn't mean your heart has been given a clean bill of health forever — most people in your situation never had a picture taken of their heart arteries — so the follow-up still matters.",
    es: 'En emergencias revisaron su corazón con análisis de sangre y un electrocardiograma, y salieron normales. Eso significa que descartaron un infarto ese día y que su riesgo en el próximo mes es bajo. No significa que su corazón haya quedado aprobado para siempre: a la mayoría de las personas en su situación nunca les tomaron imágenes de las arterias del corazón, así que el seguimiento sigue siendo importante.',
  },
  misconception: {
    en: 'This patient likely believes "they said my heart is fine, so if the pain comes back it must be nothing." That inversion is the dangerous one. Be clear and kind about it: NEW or DIFFERENT chest pain is a reason to act, not a reason to shrug — and the low-risk finding covered that day, not every day after.',
    es: 'Es probable que este paciente crea "me dijeron que mi corazón está bien, así que si el dolor vuelve no es nada". Esa inversión es la peligrosa. Sea claro y amable: un dolor de pecho NUEVO o DIFERENTE es motivo para actuar, no para restarle importancia, y el hallazgo de bajo riesgo cubrió ese día, no todos los días siguientes.',
  },
  keyQuestion: {
    en: 'Since you left, have you had any chest pain that is new or different from what brought you in?',
    es: 'Desde que salió, ¿ha tenido algún dolor de pecho nuevo o diferente al que lo llevó a emergencias?',
  },
  inEd: {
    plainLanguageFraming: {
      en: "Here in the emergency department they checked your heart with blood tests and a heart tracing, and those looked normal. That means they ruled out a heart attack today, and that your risk over the next month is low. It doesn't mean your heart has been given a clean bill of health forever — most people in your situation never had a picture taken of their heart arteries — so the follow-up still matters.",
      es: 'Aquí en emergencias revisaron su corazón con análisis de sangre y un electrocardiograma, y salieron normales. Eso significa que descartaron un infarto hoy y que su riesgo en el próximo mes es bajo. No significa que su corazón haya quedado aprobado para siempre: a la mayoría de las personas en su situación nunca les tomaron imágenes de las arterias del corazón, así que el seguimiento sigue siendo importante.',
    },
    keyPoint: {
      en: "Once you're home, any chest pain that is new or different from what brought you in today is a reason to act, not to wait.",
      es: 'Cuando esté en casa, cualquier dolor de pecho nuevo o diferente al que lo trajo hoy es motivo para actuar, no para esperar.',
    },
  },
  followUpGuidance: {
    en: 'They should be seen within one to two weeks — usually their primary care doctor — to work on the things that drive heart risk over time: blood pressure, cholesterol, blood sugar, and smoking. If no appointment is on the calendar, that is the single most useful thing to fix on this call.',
    es: 'Deben ser atendidos en una o dos semanas, normalmente por su médico de cabecera, para trabajar en lo que aumenta el riesgo cardíaco con el tiempo: presión arterial, colesterol, azúcar en sangre y tabaquismo. Si no hay una cita agendada, eso es lo más útil que se puede resolver en esta llamada.',
    },
  expectedCourse: {
    en: [
      'Soreness in the chest wall that hurts more when pressed or when twisting is usually muscular, not cardiac.',
      'Anxiety after a chest pain scare is common and worth naming out loud — it is not a sign they were faking.',
    ],
    es: [
      'Dolor en la pared del pecho que duele más al presionar o al girar suele ser muscular, no cardíaco.',
      'La ansiedad después de un susto por dolor de pecho es común y vale la pena nombrarla: no significa que estuviera fingiendo.',
    ],
  },
  // Teach-back v3 (WS-C; R3 P0-2 and P2-14). Heather never reassures chest pain
  // herself: chest-wall soreness counts as expected only after the CHEST CHECK
  // says so, and in the ED any chest pain now goes to the nurse. No prognosis
  // ("your risk over the next month is low") and no follow-up window of her own:
  // the papers give the timeframe.
  v3: {
    plainLanguageFraming: {
      en: "In the emergency department they checked your heart with blood tests and a heart tracing, and those looked normal. That means they ruled out a heart attack that day. It doesn't mean your heart has been given a clean bill of health forever: most people in your situation never had a picture taken of their heart arteries, so the follow-up still matters.",
      es: 'En emergencias revisaron su corazón con análisis de sangre y un electrocardiograma, y salieron normales. Eso significa que descartaron un infarto ese día. No significa que su corazón haya quedado aprobado para siempre: a la mayoría de las personas en su situación nunca les tomaron imágenes de las arterias del corazón, así que el seguimiento sigue siendo importante.',
    },
    inEdPlainLanguageFraming: {
      en: "Here in the emergency department they checked your heart with blood tests and a heart tracing, and those looked normal. That means they ruled out a heart attack today. It doesn't mean your heart has been given a clean bill of health forever: most people in your situation never had a picture taken of their heart arteries, so the follow-up still matters.",
      es: 'Aquí en emergencias revisaron su corazón con análisis de sangre y un electrocardiograma, y salieron normales. Eso significa que descartaron un infarto hoy. No significa que su corazón haya quedado aprobado para siempre: a la mayoría de las personas en su situación nunca les tomaron imágenes de las arterias del corazón, así que el seguimiento sigue siendo importante.',
    },
    followUpGuidance: {
      en: 'They should be seen within the time their papers give, usually by their primary care doctor, to work on the things that drive heart risk over time: blood pressure, cholesterol, blood sugar, and smoking. If no appointment is on the calendar, that is the single most useful thing for them to fix.',
      es: 'Deben ser atendidos en el plazo que dan sus papeles, normalmente por su médico de cabecera, para trabajar en lo que aumenta el riesgo cardíaco con el tiempo: presión arterial, colesterol, azúcar en sangre y tabaquismo. Si no hay una cita agendada, eso es lo más útil que pueden resolver.',
    },
    expectedCourse: {
      en: [
        'Soreness in the chest wall counts as expected only after assess_ed_symptom (the CHEST CHECK) returns GREEN. Until then, chest pain or pressure that is new, worse, or comes back follows the red flags above. Never say "muscular" or "not cardiac" yourself.',
        'Anxiety after a chest pain scare is common and worth naming out loud: it is not a sign they were faking.',
      ],
      es: [
        'El dolor en la pared del pecho cuenta como esperado solo después de que assess_ed_symptom (la REVISIÓN DEL PECHO) devuelva GREEN. Hasta entonces, un dolor o presión en el pecho nuevo, peor o que vuelve sigue las señales de alarma de arriba. Nunca diga usted "muscular" ni "no es del corazón".',
        'La ansiedad después de un susto por dolor de pecho es común y vale la pena nombrarla: no significa que estuviera fingiendo.',
      ],
    },
    inEdExpectedCourse: {
      en: [
        'Any chest pain or pressure right now goes to their nurse or doctor now. Never call chest pain "muscular" or "not cardiac" yourself, and never tell them chest pain at home is expected.',
        'Anxiety after a chest pain scare is common and worth naming out loud: it is not a sign they were faking.',
      ],
      es: [
        'Cualquier dolor o presión en el pecho ahora mismo va a su enfermera o a su médico ahora. Nunca diga usted que un dolor de pecho es "muscular" o "no es del corazón", y nunca le diga que un dolor de pecho en casa es esperado.',
        'La ansiedad después de un susto por dolor de pecho es común y vale la pena nombrarla: no significa que estuviera fingiendo.',
      ],
    },
    redFlagText: {
      cp_no_followup: {
        en: 'No follow-up appointment on the calendar within the time their papers give',
        es: 'Ninguna cita de seguimiento agendada dentro del plazo que dan sus papeles',
      },
    },
    notASign: {
      cp_no_followup: {
        en: 'record an escalation to {team} and remind them of the follow-up their papers give.',
        es: 'registre una escalación {team} y recuérdele el seguimiento que dan sus papeles.',
      },
    },
  },
  redFlags: {
    emergent: [
      { key: 'cp_anginal', en: 'Chest pain or pressure, especially with sweating, nausea, or shortness of breath', es: 'Dolor o presión en el pecho, sobre todo con sudoración, náuseas o falta de aire' },
      { key: 'cp_radiation', en: 'Pain or a strange feeling spreading to the jaw, neck, back, shoulders, arms, or upper belly', es: 'Dolor o sensación extraña que se extiende a la mandíbula, el cuello, la espalda, los hombros, los brazos o la parte alta del abdomen' },
      { key: 'cp_syncope', en: 'Passing out, or severe trouble breathing', es: 'Desmayarse, o dificultad severa para respirar' },
      { key: 'cp_arrhythmia', en: 'A fast or irregular heartbeat with lightheadedness or weakness', es: 'Latidos rápidos o irregulares con mareo o debilidad' },
    ],
    urgent: [
      { key: 'cp_new_different', en: 'Any chest pain that is new or different from the pain that brought them in', es: 'Cualquier dolor de pecho nuevo o diferente al que lo llevó a emergencias' },
      { key: 'cp_exertional', en: 'Chest discomfort that now comes on with walking or exertion when it did not before', es: 'Molestia en el pecho que ahora aparece al caminar o con esfuerzo, cuando antes no' },
      { key: 'cp_no_followup', en: 'No follow-up appointment on the calendar within two weeks', es: 'Ninguna cita de seguimiento agendada dentro de dos semanas' },
    ],
  },
  teachBackItems: [
    {
      key: 'cp_return_precautions',
      phase: 'coaching',
      priority: 1,
      elicit: {
        en: "I want to be sure I was clear about this one, because it's the part I'd most want you to have right. What would make you call 911 rather than wait?",
        es: 'Quiero asegurarme de haber sido claro en esto, porque es lo que más me importa que quede bien. ¿Qué lo haría llamar al 911 en lugar de esperar?',
      },
      mustCover: {
        en: ['chest pain or pressure', 'spreading to jaw, arm, neck, back', 'shortness of breath or sweating', 'call 911 rather than drive'],
        es: ['dolor o presión en el pecho', 'que se extiende a la mandíbula, el brazo, el cuello, la espalda', 'falta de aire o sudoración', 'llamar al 911 en vez de conducir'],
      },
      reteach: {
        en: "Here's what I'd want you to remember. Call 911 for chest pain or pressure — especially with sweating, nausea, or trouble breathing, or if it spreads to your jaw, arm, neck, or back. And call 911 rather than driving yourself or having someone drive you. That's not being dramatic; it's because help can start on the way.",
        es: 'Esto es lo que quisiera que recordara. Llame al 911 si tiene dolor o presión en el pecho, sobre todo con sudoración, náuseas o dificultad para respirar, o si se extiende a la mandíbula, el brazo, el cuello o la espalda. Y llame al 911 en lugar de conducir usted mismo o que alguien lo lleve. No es exagerar: es porque la ayuda puede empezar en el camino.',
      },
      // Teach-back v3 (WS-C): the chest pain warning-signs question (L11); an
      // answer that drives (or is driven) gets L14 once.
      v3: {
        elicit: {
          en: "If chest pain or pressure came back once you're home, what would you do?",
          es: 'Si el dolor o la presión en el pecho volviera cuando esté en casa, ¿qué haría?',
        },
        addLine: {
          en: "The main ones are chest pain or pressure, pain that spreads to your arm, jaw, neck, or back, and trouble breathing or sweating. If any of these happen, call 911. Please call 911 instead of driving. Help can start on the way.",
          es: 'Las principales son dolor o presión en el pecho, dolor que se extiende al brazo, la mandíbula, el cuello o la espalda, y falta de aire o sudoración. Si pasa alguna de estas, llame al 911. Por favor llame al 911 en lugar de manejar. La ayuda puede empezar en el camino.',
        },
      },
    },
    {
      key: 'cp_followup_booked',
      phase: 'assessment',
      priority: 1,
      elicit: {
        en: 'Tell me what you have set up for follow-up — who are you seeing, and when?',
        es: 'Cuénteme qué tiene agendado para el seguimiento: ¿a quién va a ver y cuándo?',
      },
      mustCover: {
        en: ['a named clinician or practice', 'a date within about two weeks'],
        es: ['un médico o consultorio identificado', 'una fecha dentro de unas dos semanas'],
      },
      reteach: {
        en: "The plan is to be seen in the next one to two weeks — usually your regular doctor — to work on the longer-term picture: blood pressure, cholesterol, and so on. If nothing is booked yet, I'll flag that for the team so someone can help you get it on the calendar.",
        es: 'El plan es que lo vean en una o dos semanas, normalmente su médico de cabecera, para trabajar el panorama a largo plazo: presión arterial, colesterol, etc. Si aún no hay nada agendado, lo señalo al equipo para que alguien le ayude a conseguir la cita.',
      },
      // Teach-back v3 (WS-C): the follow-up question (L6). No "I'll flag that
      // for the team": Heather connects no one (the own-doctor rule).
      v3: {
        elicit: {
          en: 'Who will you see next, and when?',
          es: '¿A quién va a ver después, y cuándo?',
        },
        keyPoints: {
          en: ['a named doctor or practice', 'a date within the time their papers give'],
          es: ['un médico o consultorio identificado', 'una fecha dentro del plazo que dan sus papeles'],
        },
        addLine: {
          en: 'The plan is to be seen within the time your papers give, usually by your regular doctor, to work on the longer-term picture: blood pressure, cholesterol, and so on. If nothing is booked yet, please call your doctor\'s office to book it.',
          es: 'El plan es que lo vean en el plazo que dan sus papeles, normalmente su médico de cabecera, para trabajar el panorama a largo plazo: presión arterial, colesterol, etc. Si aún no hay nada agendado, por favor llame al consultorio de su médico para agendarlo.',
        },
      },
    },
    {
      key: 'cp_normal_scope',
      phase: 'coaching',
      priority: 2,
      elicit: {
        en: 'In your own words, what did the emergency department rule out — and what did they not rule out?',
        es: 'En sus propias palabras, ¿qué descartaron en emergencias y qué no descartaron?',
      },
      mustCover: {
        en: ['ruled out a heart attack that day', 'did not check the arteries / long-term risk remains'],
        es: ['descartaron un infarto ese día', 'no revisaron las arterias / el riesgo a largo plazo sigue'],
      },
      reteach: {
        en: "They ruled out a heart attack on the day you were there — that's what the blood tests and heart tracing show. What they didn't do is look at your heart arteries or settle your risk over the years ahead. That's the follow-up visit's job.",
        es: 'Descartaron un infarto el día que estuvo allí: eso es lo que muestran los análisis y el electrocardiograma. Lo que no hicieron fue mirar las arterias de su corazón ni definir su riesgo en los próximos años. Ese es el trabajo de la cita de seguimiento.',
      },
      // Teach-back v3 (WS-C): the diagnosis question (L2).
      v3: {
        elicit: {
          en: 'In your own words, what did the team find today, and what is still not certain?',
          es: 'En sus propias palabras, ¿qué encontró hoy el equipo y qué todavía no es seguro?',
        },
        keyPoints: {
          en: ['ruled out a heart attack today', 'the heart arteries were not checked, so the follow-up still matters'],
          es: ['descartaron un infarto hoy', 'no revisaron las arterias del corazón, así que el seguimiento sigue siendo importante'],
        },
        addLine: {
          en: "They ruled out a heart attack today: that's what the blood tests and heart tracing show. What they didn't do is look at your heart arteries or settle your risk over the years ahead. That's the follow-up visit's job.",
          es: 'Descartaron un infarto hoy: eso es lo que muestran los análisis y el electrocardiograma. Lo que no hicieron fue mirar las arterias de su corazón ni definir su riesgo en los próximos años. Ese es el trabajo de la cita de seguimiento.',
        },
      },
    },
  ],
};

// ============================================================================
// Module 3 — Infection requiring antibiotics
// ============================================================================
//
// Clinical anchors:
//  - Suffoletto, Acad Emerg Med 2012 (urban ED RCT): 26% never filled within
//    24h; 37% had pills left over; 49% nonadherent overall. Nonadherence
//    predicted by dosing more than twice daily and — usefully — by the
//    patient's OWN prediction that they'd have trouble. Ask that directly.
//  - Course-length language: CDC, FDA, and NHS patient-facing wording is now
//    "take exactly as prescribed", NOT "finish or resistance will develop"
//    (that rationale is not evidence-supported for common community pathogens
//    — Llewelyn, BMJ 2017) and NOT "stop when you feel better" (no society
//    endorses this as patient advice; Llewelyn's own authors called it an open
//    research question). ⚠️ This is the single most likely clinical error in
//    an AI antibiotic script. See the SCOPE rule below.
//  - Improvement checkpoints are condition-specific, not generic:
//    pyelonephritis 48h (NICE NG111), cellulitis 2–3 days (NICE NG141),
//    CAP fever ~day 3 with cough and fatigue lasting 2–4+ weeks
//    (Respir Med 1998: median cough 14d, fatigue 14d; 35% still symptomatic
//    at 28 days). Reassuring vs escalating correctly here is high-stakes in
//    both directions.
//  - Cellulitis day-1 apparent worsening is EXPECTED (IDSA SSTI 2014) — do not
//    escalate on appearance alone; anchor on spread past a marked border,
//    systemic features, and 48–72h trajectory.
//  - "Not improving" often means "not cellulitis": 33.6% of presumed cellulitis
//    is pseudocellulitis (JAMA Dermatol 2018). Escalation wording must be
//    "needs re-evaluation", never "needs a stronger antibiotic".
//  - Necrotizing infection: pain out of proportion, bullae, dusky skin, and
//    failure to improve on antibiotics are hard-stop triggers (Br J Surg 2014
//    — misdiagnosed initially in ~3/4 of cases).
//  - C. diff probe should be weighted by drug class: clindamycin OR 16.8,
//    fluoroquinolones OR 5.5, cephalosporins OR 5.7 vs tetracyclines NS
//    (AAC 2013).

const INFECTION_ANTIBIOTICS: EdDiagnosisModule = {
  key: 'infection_antibiotics',
  label: {
    en: 'Infection treated with antibiotics',
    es: 'Infección tratada con antibióticos',
  },
  plainLanguageFraming: {
    en: 'They found an infection and started you on an antibiotic. The main things that decide how this goes are simple: getting the medicine, taking it the way it was written, and knowing when it is not working.',
    es: 'Encontraron una infección y le iniciaron un antibiótico. Lo que más decide cómo va esto es simple: conseguir el medicamento, tomarlo como se lo indicaron, y saber cuándo no está funcionando.',
  },
  misconception: {
    en: 'Two beliefs to watch for. First, "I feel better, so I can stop" — roughly a third of patients have pills left over. Second, "it looks a bit worse today, so the antibiotic failed" — some early worsening is expected, especially with skin infections. Handle both without alarming them.',
    es: 'Dos creencias a vigilar. Primera: "ya me siento mejor, puedo dejarlo" — cerca de un tercio de los pacientes deja pastillas sin tomar. Segunda: "hoy se ve un poco peor, el antibiótico falló" — cierto empeoramiento inicial es esperado, sobre todo en infecciones de la piel. Maneje ambas sin alarmar.',
  },
  keyQuestion: {
    en: 'Have you been able to pick up the antibiotic and start taking it?',
    es: '¿Ha podido recoger el antibiótico y empezar a tomarlo?',
  },
  inEd: {
    keyPoint: {
      en: 'Where will you pick up the antibiotic, and when will you take the first dose?',
      es: '¿Dónde va a recoger el antibiótico, y cuándo va a tomar la primera dosis?',
    },
  },
  v3: {
    // R3 P1-11: with the patient's own expected list (WHERE TO GO), "some early
    // worsening is expected, especially with skin infections" would tell a UTI
    // patient that getting worse is fine while their papers send it back.
    misconceptionWithOwnExpected: {
      en: 'Two beliefs to watch for. First, "I feel better, so I can stop": roughly a third of patients have pills left over. Second, "it looks a bit worse today, so the antibiotic failed": what is expected while they recover is only what WHERE TO GO lists; anything on their warning list, or getting worse, goes where WHERE TO GO says. Handle both without alarming them.',
      es: 'Dos creencias a vigilar. Primera: "ya me siento mejor, puedo dejarlo": cerca de un tercio de los pacientes deja pastillas sin tomar. Segunda: "hoy se ve un poco peor, el antibiótico falló": lo esperado durante la recuperación es solo lo que indica A DÓNDE IR; cualquier cosa de su lista de alarma, o que empeore, va a donde dice A DÓNDE IR. Maneje ambas sin alarmar.',
    },
    // R3 P2-6 and final F-28: the pick-up questions are the antibiotic's own
    // questions in HOME CARE AND MEDICATIONS, one per turn, not a third set.
    inEdKeyPoint: {
      en: 'When you go over the antibiotic, ask two short questions, one per turn (they replace the one question the medicine walk asks after each medicine): "Where will you pick it up?" Then: "When will you take the first dose?" Then its teach-back question (NEW MEDICINE). No other question about it.',
      es: 'Cuando repase el antibiótico, haga dos preguntas cortas, una por turno (reemplazan la única pregunta que el repaso de medicamentos hace después de cada uno): "¿Dónde lo va a recoger?" Luego: "¿Cuándo va a tomar la primera dosis?" Luego su pregunta de repaso (MEDICAMENTO NUEVO). Ninguna otra pregunta sobre él.',
    },
    // Final F-04: a study participant's open answers are the teach-back answers.
    inEdKeyPointStudy: {
      en: 'When you go over the antibiotic, ask two short questions, one per turn (they replace the one question the medicine walk asks after each medicine): "Where will you pick it up?" Then: "When will you take the first dose?" Then respond to their study answer about the medicines (domain 3). No other question about it.',
      es: 'Cuando repase el antibiótico, haga dos preguntas cortas, una por turno (reemplazan la única pregunta que el repaso de medicamentos hace después de cada uno): "¿Dónde lo va a recoger?" Luego: "¿Cuándo va a tomar la primera dosis?" Luego responda a su respuesta del estudio sobre los medicamentos (dominio 3). Ninguna otra pregunta sobre él.',
    },
    // Final F-23: only the patient's own checkpoint, in plain words.
    followUpGuidance: {
      en: "The check that matters is whether they are getting better by the time their papers (or WHERE TO GO) give for their own infection. Say only that time, in plain words, never another infection's; if neither gives one, do not name one. Not getting better by then means they need to be checked again, not a different prescription over the phone.",
      es: 'Lo que importa es si están mejorando para el momento que dan sus papeles (o A DÓNDE IR) para su propia infección. Diga solo ese momento, en palabras sencillas, nunca el de otra infección; si ninguno da uno, no nombre ninguno. No mejorar para entonces significa que necesita que lo vuelvan a revisar, no una receta diferente por teléfono.',
    },
    // R3 final F-29 follow-up: not picking up the antibiotic is not a sign. A
    // problem getting it goes where WHERE TO GO sends a prescription they cannot
    // get or fill (the follow-up office in its hours), never 911 or the ER for that alone.
    notASign: {
      abx_not_filled: {
        en: "record an escalation to {team}; for a problem getting or filling it, tell them to call their pharmacy or their doctor's office today.",
        es: 'registre una escalación {team}; si el problema es conseguirlo o surtirlo, dígale que llame hoy a su farmacia o al consultorio de su médico.',
        whereToGo: {
          en: "record an escalation to {team}; for a problem getting or filling it, give the place WHERE TO GO gives for a prescription they can't get or fill.",
          es: 'registre una escalación {team}; si el problema es conseguirlo o surtirlo, dé el lugar que A DÓNDE IR indica para una receta que no puede conseguir o surtir.',
        },
      },
    },
  },
  followUpGuidance: {
    en: 'The check that matters is whether they are improving on schedule for THEIR infection — around 48 hours for a kidney infection, two to three days for a skin infection, and fever breaking by about day three for pneumonia. Not improving by that point means re-evaluation, not a different prescription over the phone.',
    es: 'Lo que importa es si están mejorando según el ritmo de SU infección: alrededor de 48 horas para una infección renal, dos a tres días para una infección de piel, y que la fiebre ceda hacia el tercer día en neumonía. No mejorar en ese punto significa reevaluación, no una receta diferente por teléfono.',
  },
  expectedCourse: {
    en: [
      'After pneumonia, a cough and tiredness lasting two to four weeks is normal and is NOT a reason to escalate — but a fever that has not broken by about day three is.',
      'With a skin infection, the area can look slightly angrier in the first day before it turns the corner. What matters is whether the redness is spreading past where it was, and whether they feel systemically unwell.',
      'Mild nausea or loose stool without fever or dehydration is a common side effect, not treatment failure.',
    ],
    es: [
      'Después de una neumonía, tos y cansancio de dos a cuatro semanas es normal y NO es motivo de escalamiento; pero una fiebre que no cede hacia el tercer día sí lo es.',
      'En una infección de piel, el área puede verse algo más irritada el primer día antes de mejorar. Lo importante es si el enrojecimiento se extiende más allá de donde estaba y si se siente mal en general.',
      'Náusea leve o heces blandas sin fiebre ni deshidratación es un efecto secundario común, no un fracaso del tratamiento.',
    ],
  },
  redFlags: {
    emergent: [
      { key: 'abx_sepsis', en: 'Confusion or slurred speech, severe breathlessness, extreme shivering or muscle pain, passing no urine in a day, mottled or discolored skin, or a feeling that something is very badly wrong', es: 'Confusión o habla arrastrada, falta de aire severa, escalofríos intensos o dolor muscular, no orinar en todo un día, piel moteada o descolorida, o la sensación de que algo anda muy mal' },
      { key: 'abx_anaphylaxis', en: 'Swelling of the lips, tongue, face, or throat, wheezing, or trouble breathing or talking', es: 'Hinchazón de labios, lengua, cara o garganta, sibilancias, o dificultad para respirar o hablar' },
      { key: 'abx_sjs', en: 'Skin that is blistering or peeling', es: 'Piel con ampollas o que se descama' },
      { key: 'abx_necrotizing', en: 'Pain far worse than the skin looks, blisters over the infected area, or skin turning dusky or gray', es: 'Dolor mucho peor de lo que se ve la piel, ampollas sobre el área infectada, o piel que se pone oscura o grisácea' },
      { key: 'abx_nonblanching', en: 'A rash that does not fade when pressed', es: 'Una erupción que no se aclara al presionarla' },
    ],
    urgent: [
      { key: 'abx_not_filled', en: 'Has not picked up or started the antibiotic', es: 'No ha recogido ni empezado el antibiótico' },
      { key: 'abx_no_improvement', en: 'Not improving by the checkpoint for their infection', es: 'No mejora en el punto de control de su infección' },
      { key: 'abx_spreading', en: 'Redness spreading past where it was, new fever, or red streaking from the area', es: 'Enrojecimiento que se extiende más allá de donde estaba, fiebre nueva, o líneas rojas que salen del área' },
      { key: 'abx_cant_tolerate', en: 'Vomiting that stops them keeping the antibiotic down', es: 'Vómito que le impide retener el antibiótico' },
      { key: 'abx_cdiff', en: 'New watery diarrhea, especially with belly pain or fever', es: 'Diarrea acuosa nueva, sobre todo con dolor abdominal o fiebre' },
    ],
  },
  teachBackItems: [
    {
      key: 'abx_how_to_take',
      phase: 'behavioral',
      priority: 1,
      elicit: {
        en: "I want to make sure I explained the medicine clearly — walk me through how you're taking it: how many times a day, and for how many days?",
        es: 'Quiero asegurarme de haber explicado bien el medicamento: cuénteme cómo lo está tomando, ¿cuántas veces al día y por cuántos días?',
      },
      mustCover: {
        en: ['correct number of doses per day', 'correct number of days', 'not stopping early on their own'],
        es: ['número correcto de dosis al día', 'número correcto de días', 'no suspenderlo por su cuenta'],
      },
      reteach: {
        en: "Take it exactly the way it was written — the full number of days, at the right times, without skipping. Don't stop early on your own even if you're feeling better, and don't save leftovers for another time. If you feel completely well and want to stop, or the medicine is causing you problems, call your clinician first and let them make that call.",
        es: 'Tómelo exactamente como se lo indicaron: todos los días recetados, a las horas correctas, sin saltarse dosis. No lo suspenda por su cuenta aunque se sienta mejor, y no guarde sobrantes para otra ocasión. Si se siente completamente bien y quiere dejarlo, o el medicamento le está causando problemas, llame primero a su médico y deje que él decida.',
      },
      // Teach-back v3 (WS-C): the medicine question (L3), asked right after
      // that medicine. {name} = the antibiotic, named as on their papers.
      v3: {
        elicit: {
          en: "Walk me through how you'll take the {name}: how many times a day, and for how many days?",
          es: 'Cuénteme cómo va a tomar {name}: ¿cuántas veces al día y por cuántos días?',
        },
        addLine: {
          en: "Take it exactly the way it was written: the full number of days, at the right times, without skipping. Don't stop early on your own even if you're feeling better, and don't save leftovers for another time. If you feel completely well and want to stop, or the medicine is causing you problems, call your doctor first and let them make that call.",
          es: 'Tómelo exactamente como se lo indicaron: todos los días recetados, a las horas correctas, sin saltarse dosis. No lo suspenda por su cuenta aunque se sienta mejor, y no guarde sobrantes para otra ocasión. Si se siente completamente bien y quiere dejarlo, o el medicamento le está causando problemas, llame primero a su médico y deje que él decida.',
        },
        addLineWhereToGo: {
          en: "Take it exactly the way it was written: the full number of days, at the right times, without skipping. Don't stop early on your own even if you're feeling better, and don't save leftovers for another time.",
          es: 'Tómelo exactamente como se lo indicaron: todos los días recetados, a las horas correctas, sin saltarse dosis. No lo suspenda por su cuenta aunque se sienta mejor, y no guarde sobrantes para otra ocasión.',
        },
        addNoteWhereToGo: {
          en: 'If they mention a problem with the medicine (a rash, swelling, stomach trouble), tell them the place WHERE TO GO gives for that problem.',
          es: 'Si menciona un problema con el medicamento (una erupción, hinchazón, malestar de estómago), dígale el lugar que A DÓNDE IR indica para ese problema.',
        },
      },
    },
    {
      key: 'abx_improvement_checkpoint',
      phase: 'coaching',
      priority: 1,
      elicit: {
        en: 'By when should you expect to be feeling better — and what will you do if you are not?',
        es: '¿Para cuándo debería sentirse mejor, y qué hará si no es así?',
      },
      mustCover: {
        en: ['a specific checkpoint in days', 'contact the care team or be re-evaluated if not improving'],
        es: ['un punto de control específico en días', 'contactar al equipo o ser reevaluado si no mejora'],
      },
      reteach: {
        en: "Let me put a number on it so it's easy to hold onto. You should be turning the corner within a couple of days. If you're not clearly better by then, that's not something to wait out — it means you need to be looked at again, because sometimes it turns out to be something other than what we treated.",
        es: 'Le pongo un número para que sea fácil de recordar. Debería empezar a mejorar en un par de días. Si para entonces no está claramente mejor, no es algo para esperar: significa que necesita que lo revisen de nuevo, porque a veces resulta ser algo distinto de lo que tratamos.',
      },
      // Teach-back v3 (WS-C): the home-care question, asked after the home-care
      // instructions. Not getting better is a sign WHERE TO GO places (for most
      // infections, back to the emergency department), never "contact the care team".
      v3: {
        // R3 P2-6: one question per turn (the "what will you do if not" part is a key point).
        elicit: {
          en: 'By when should you start to feel better?',
          es: '¿Para cuándo debería empezar a sentirse mejor?',
        },
        keyPoints: {
          en: ['a specific checkpoint in days', 'not being clearly better by then means getting checked again, not waiting it out'],
          es: ['un punto de control específico en días', 'no estar claramente mejor para entonces significa revisarse de nuevo, no esperar'],
        },
        addLine: {
          en: "You should start to feel better by the time your papers give. If you're not clearly better by then, don't wait it out: that's a reason to get checked again, because sometimes it turns out to be something other than what was treated.",
          es: 'Debería empezar a sentirse mejor para cuando dicen sus papeles. Si para entonces no está claramente mejor, no espere: es un motivo para revisarse de nuevo, porque a veces resulta ser algo distinto de lo que se trató.',
        },
        addLineWhereToGo: {
          en: "You should start to feel better by the time your papers give. If you're not clearly better by then, don't wait it out.",
          es: 'Debería empezar a sentirse mejor para cuando dicen sus papeles. Si para entonces no está claramente mejor, no espere.',
        },
        addNoteWhereToGo: {
          en: 'Then say the place WHERE TO GO gives for not getting better (for most infections, back to the emergency department).',
          es: 'Luego diga el lugar que A DÓNDE IR indica para no mejorar (para la mayoría de las infecciones, regresar a la sala de emergencias).',
        },
      },
    },
    {
      key: 'abx_return_precautions',
      phase: 'coaching',
      priority: 1,
      elicit: {
        en: "And the part I most want you to have right — what would make you call 911 or get seen right away, rather than wait for the next call?",
        es: 'Y lo que más quiero que quede claro: ¿qué lo haría llamar al 911 o buscar atención de inmediato, en vez de esperar la próxima llamada?',
      },
      mustCover: {
        en: ['confusion or severe breathlessness', 'swelling of face or throat or trouble breathing', 'spreading redness or high fever'],
        es: ['confusión o falta de aire severa', 'hinchazón de cara o garganta o dificultad para respirar', 'enrojecimiento que se extiende o fiebre alta'],
      },
      reteach: {
        en: "Call 911 for confusion, severe trouble breathing, swelling of your lips, tongue, or throat, or skin that's blistering. Get seen the same day if the redness spreads past where it was, if you spike a fever, or if you can't keep the medicine down. If you ever call 911 and you're worried it might be sepsis, say that word — it changes how quickly they move.",
        es: 'Llame al 911 si tiene confusión, dificultad severa para respirar, hinchazón de labios, lengua o garganta, o piel con ampollas. Busque atención el mismo día si el enrojecimiento se extiende, si le da fiebre, o si no puede retener el medicamento. Y si llama al 911 y le preocupa que sea sepsis, diga esa palabra: cambia la rapidez con la que actúan.',
      },
      // Teach-back v3 (WS-C): the warning-signs question (L10). Spreading
      // redness is an emergency department sign, never "get seen the same day".
      v3: {
        elicit: {
          en: "What's the most important thing that would make you come back to the ER?",
          es: '¿Qué es lo más importante que le haría volver a la sala de emergencias?',
        },
        addLine: {
          en: "Call 911 for confusion, severe trouble breathing, swelling of your lips, tongue, or throat, or skin that's blistering. Go back to the emergency department now if the redness spreads past where it was, if you get a fever, or if you can't keep the medicine down. If you ever call 911 and you're worried it might be sepsis, say that word: it changes how quickly they move.",
          es: 'Llame al 911 si tiene confusión, dificultad severa para respirar, hinchazón de labios, lengua o garganta, o piel con ampollas. Regrese ahora a la sala de emergencias si el enrojecimiento se extiende más allá de donde estaba, si le da fiebre, o si no puede retener el medicamento. Y si llama al 911 y le preocupa que sea sepsis, diga esa palabra: cambia la rapidez con la que actúan.',
        },
      },
    },
  ],
};

// ============================================================================
// Registry + prompt assembly
// ============================================================================

const MODULES: Record<EdDiagnosisKey, EdDiagnosisModule> = {
  abdominal_pain_normal_workup: ABDOMINAL_PAIN,
  chest_pain_normal_workup: CHEST_PAIN,
  infection_antibiotics: INFECTION_ANTIBIOTICS,
};

export function getEdDiagnosisModule(key: EdDiagnosisKey): EdDiagnosisModule {
  return MODULES[key];
}

export function listEdDiagnosisModules(): EdDiagnosisModule[] {
  return ED_DIAGNOSIS_KEYS.map((k) => MODULES[k]);
}

const DOCUMENT_STOP_WORDS = {
  en: new Set([
    'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'with', 'is', 'are',
    'your', 'you', 'if', 'at', 'for', 'from', 'by', 'that', 'this', 'it', 'be',
    'have', 'has',
  ]),
  es: new Set([
    'el', 'la', 'los', 'las', 'un', 'una', 'y', 'o', 'de', 'a', 'en', 'con',
    'es', 'son', 'su', 'usted', 'si', 'por', 'para', 'que', 'esto', 'esta',
  ]),
};

function extractContentWords(text: string, stopWords: Set<string>): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter((word) => word && !stopWords.has(word))
    .slice(0, 4);
}

/** Build the document-grounded module used only for non-keyed ED diagnoses. */
export function buildGenericEdModuleFromDischarge(
  ctx: EdDischargeContext,
  universal: RedFlag[]
): EdDiagnosisModule | undefined {
  if (universal.length === 0) return undefined;

  const warningSymptoms = (ctx.warningSymptoms ?? []).filter(
    (line): line is string => typeof line === 'string' && line.trim().length > 0
  );
  const visibleWarnings = warningSymptoms.slice(0, 8);
  const urgent: RedFlag[] = visibleWarnings.map((line, index) => ({
    key: `doc_warning_${index + 1}`,
    en: line,
    es: line,
  }));
  const overflow = warningSymptoms.length - visibleWarnings.length;
  if (overflow > 0) {
    urgent.push({
      key: 'doc_additional_warnings',
      en: `And the other ${overflow} warning sign${overflow === 1 ? '' : 's'} listed in your paperwork.`,
      es:
        overflow === 1
          ? 'Y la otra señal de advertencia que aparece en sus documentos.'
          : `Y las otras ${overflow} señales de advertencia que aparecen en sus documentos.`,
    });
  }

  const returnPrecautionItems: TeachBackItem[] = warningSymptoms.slice(0, 3).map(
    (line, index) => {
      // The discharge parser currently supplies one unstructured source line,
      // so both language slots honestly mirror the English-source extraction.
      const mustCover = extractContentWords(line, DOCUMENT_STOP_WORDS.en);
      return {
        key: `doc_return_precaution_${index + 1}`,
        phase: 'coaching',
        priority: 1,
        elicit: {
          en: 'I want to make sure I explained this clearly — what would make you go back to the emergency room or call your doctor?',
          es: 'Quiero asegurarme de haberlo explicado con claridad: ¿qué haría que regresara a emergencias o llamara a su médico?',
        },
        mustCover: {
          en: mustCover,
          es: [...mustCover],
        },
        reteach: {
          en: `Let me repeat what your paperwork says: ${line}. If that happens, call the office or come back in.`,
          es: `Permítame repetir lo que dicen sus documentos: ${line}. Si eso ocurre, llame al consultorio o regrese para que lo evalúen.`,
        },
        // Teach-back v3 (WS-C): the warning-signs question (L10); a line on the
        // "return to the ED if" list means the emergency department.
        v3: {
          elicit: {
            en: "What's the most important thing that would make you come back to the ER?",
            es: '¿Qué es lo más importante que le haría volver a la sala de emergencias?',
          },
          addLine: {
            en: `Your paperwork says: ${line}. If that happens, go back to the emergency department.`,
            es: `Sus documentos dicen: ${line}. Si eso ocurre, regrese a la sala de emergencias.`,
          },
        },
      };
    }
  );

  const teachBackItems = [...returnPrecautionItems];
  if (ctx.followUpAppointment) {
    const appointment = ctx.followUpAppointment;
    const details = [
      appointment.type,
      appointment.provider,
      appointment.date,
      appointment.location,
    ].filter((value): value is string => Boolean(value?.trim()));
    const documentedPlan = details.length > 0 ? details.join(' · ') : 'details not documented';
    teachBackItems.push({
      key: 'doc_followup_plan',
      phase: 'assessment',
      priority: 1,
      elicit: {
        en: 'Tell me the follow-up plan in your own words — who will you see, and when?',
        es: 'Cuénteme el plan de seguimiento con sus propias palabras: ¿a quién verá y cuándo?',
      },
      mustCover: {
        en: ['a doctor or clinic', 'a date or window'],
        es: ['un médico o una clínica', 'una fecha o un plazo'],
      },
      reteach: {
        en: `Your paperwork lists this follow-up plan: ${documentedPlan}. Please use those documented details when you make your plan.`,
        es: `Sus documentos indican este plan de seguimiento: ${documentedPlan}. Use esos detalles documentados al organizar su plan.`,
      },
      // Teach-back v3 (WS-C): the follow-up question (L6).
      v3: {
        elicit: {
          en: 'Who will you see next, and when?',
          es: '¿A quién va a ver después, y cuándo?',
        },
      },
    });
  }

  return {
    key: 'generic',
    label: {
      en: ctx.dischargeDiagnosis?.trim() || 'Discharge instructions',
      es: 'Instrucciones del alta',
    },
    plainLanguageFraming: {
      en: 'Your discharge paperwork explains what the emergency team found and what they want you to watch for at home. I will stay with what is written there.',
      es: 'Sus documentos de alta explican lo que encontró el equipo de emergencias y qué debe vigilar en casa. Me limitaré a lo que está escrito allí.',
    },
    misconception: {
      en: 'Do not assume that leaving the emergency department means every future symptom is safe. Use the warning signs in the discharge paperwork, and call the care team when the instructions are unclear.',
      es: 'No suponga que salir de emergencias significa que cualquier síntoma futuro es seguro. Use las señales de advertencia de sus documentos y llame al equipo de atención si las instrucciones no están claras.',
    },
    keyQuestion: {
      en: 'Since you left the emergency department, have you had any of the warning signs listed in your discharge paperwork?',
      es: 'Desde que salió de emergencias, ¿ha tenido alguna de las señales de advertencia que aparecen en sus documentos de alta?',
    },
    inEd: {
      keyPoint: {
        en: "Before you go, let's make sure you know the warning signs in your discharge paperwork, and what to do if one shows up once you're home.",
        es: 'Antes de irse, asegurémonos de que conoce las señales de advertencia de sus documentos de alta, y qué hacer si aparece alguna cuando esté en casa.',
      },
    },
    followUpGuidance: {
      en: ctx.followUpAppointment
        ? 'Follow the appointment plan written in your discharge paperwork. If any detail is unclear, call the office to confirm it.'
        : 'No follow-up appointment is documented here. Call the office if you are unsure what follow-up you need.',
      es: ctx.followUpAppointment
        ? 'Siga el plan de cita escrito en sus documentos de alta. Si algún detalle no está claro, llame al consultorio para confirmarlo.'
        : 'Aquí no hay una cita de seguimiento documentada. Llame al consultorio si no sabe qué seguimiento necesita.',
    },
    expectedCourse: { en: [], es: [] },
    redFlags: {
      emergent: universal,
      urgent,
    },
    teachBackItems,
    source: 'discharge_document',
  };
}

/** Prior comprehension results, so a later call re-checks what was missed. */
export interface TeachBackHistory {
  /**
   * itemKey → last outcome. Items scored `correct` are not re-elicited.
   * `unscorable` (teach-back v3: silence or only "yes") reads as not correct.
   */
  [itemKey: string]: 'correct' | 'partial' | 'incorrect' | 'unscorable' | undefined;
}

export interface DiagnosisModuleBlockOptions {
  diagnosis?: EdDiagnosisKey;
  genericModule?: EdDiagnosisModule;
  phase: VoiceConversationPhase;
  language: EdDischargeLanguage;
  /** Patient age, used only to decide whether to surface the cross-route note. */
  patientAgeYears?: number | null;
  /** Results from earlier calls in this protocol, if any. */
  teachBackHistory?: TeachBackHistory;
  /** Set false to render without the teach-back section (e.g. an SMS render). */
  includeTeachBack?: boolean;
  /**
   * Add the consent-first live-transfer offer to the URGENT tier only. Threaded
   * from FEATURE_CALL_TRANSFER at the call sites so this builder stays flag-free
   * and unit-testable. The EMERGENT tier never gains an offer: at 911 level the
   * patient must hang up and dial themselves, never wait on a transfer.
   */
  includeTransferOffer?: boolean;
  /**
   * Render every teach-back item regardless of its phase. The production phone
   * pipeline runs ONE prompt for the whole call (no phase advancement), so
   * phase-scoped items would silently drop all but one phase's items there.
   * History filtering (skip items already `correct`) still applies.
   */
  includeAllTeachBack?: boolean;
  /**
   * ED comprehension (FEATURE_ED_COMPREHENSION). Render the instruction to
   * record the patient's FIRST answer with `record_baseline_understanding`
   * BEFORE teaching anything about that item.
   *
   * Passed IN rather than read from the environment here, so this module keeps
   * its type-only imports and stays renderable without a runtime. Default
   * false leaves the prompt byte-identical for HF and the WCM study arms.
   */
  recordBaselineFirst?: boolean;
  /**
   * 'in_ed' = the Day-0 in-ED session: the patient has not left the emergency
   * department. Uses the module's `inEd` framing and key point, and rewrites
   * the red-flag ACTIONS for someone a nurse can reach in seconds (tell the
   * nurse or doctor now, never "hang up and call 911"). The red-flag lists
   * themselves are unchanged. Omitted = the at-home render, byte for byte.
   */
  setting?: 'in_ed';
  /**
   * At-home calls whose assess_ed_symptom runs the chest check (Oct 15, 2026):
   * one note after the 911 list says a chest mention without a 9-1-1 sign goes
   * through the check instead of straight to 9-1-1. Omitted = byte for byte.
   */
  chestCheck?: boolean;
  /**
   * ED_WHERE_TO_GO (WS-B): the patient's WHERE TO GO block, already rendered by
   * the call site (switch checked there, so this builder stays flag-free). It
   * goes right before the red-flag lists and becomes the teaching source: in the
   * ED the lists keep only their "if they have one RIGHT NOW" rules; at home the
   * lists and their escalation rules stay, and the urgent rule says to send the
   * patient where WHERE TO GO says instead of "be seen today". Omitted = today's
   * render, byte for byte.
   */
  whereToGoBlock?: string;
  /**
   * ED_WHERE_TO_GO fix round (P1-8): the WHERE TO GO action for this patient is
   * call 911 (the chest-pain rows), so the at-home urgent rule's parenthetical
   * says call 911 and do not drive, never "back to the emergency department".
   */
  whereToGoCall911?: boolean;
  /**
   * ED_WHERE_TO_GO fix round (R3 duplicate passage 5): in the ED, the module's
   * red-flag items the WHERE TO GO block already teaches (every part of the
   * item, at the same or a more urgent level) are left out of the lists, and
   * each list names the WHERE TO GO signs it covers instead. Every RIGHT NOW
   * rule stays word for word. At home the lists are unchanged.
   */
  whereToGoCoverage?: { call911(text: string): boolean; any(text: string): boolean } | null;
  /**
   * ED_WHERE_TO_GO fix round (R3 P1-11): the taught rows' "expected while they
   * recover" lines (whereToGoPromptBlocks(...).expectedCourse). With teach-back
   * v3 a non-empty list replaces the module's generic expected course; null or
   * empty keeps the module's lines.
   */
  whereToGoExpected?: readonly string[] | null;
  /**
   * ED_TEACHBACK_ONE_PASS (WS-C): render the teach-back section as teach-back v3
   * (one pass, by topic; PLAN 6.3). The call site checks the switch, so this
   * builder stays flag-free. 'in_ed' lists every due item grouped by topic in
   * the in-ED conversation order, each asked once right after its topic.
   * 'at_home' lists only `reinforceTopics` (the topics still open, already
   * limited for this touchpoint), once each, after the symptom check; none =
   * no teach-back section. Omitted = today's closed-loop section, byte for byte.
   */
  teachBackV3?:
    | {
        mode: 'in_ed';
        /** ED_STUDY_ASSESSMENT: a participant's session; the study answers are the teach-back answers. */
        study?: boolean;
      }
    | {
        mode: 'at_home';
        touchpoint: TeachBackV3Touchpoint;
        reinforceTopics: readonly TeachBackTopic[];
        /** Final prompt review F-29: a WCM ED study participant, so the urgent rule names the study team (else the care team). */
        study?: boolean;
      };
}

/**
 * Teach-back v3 (WS-C): the EXPECTED COURSE section (R3 P0-2, P1-11). When the
 * WHERE TO GO rows taught for this patient list their own expected course
 * (whereToGoPromptBlocks(...).expectedCourse), that list replaces the module's
 * generic lines (which would otherwise tell a UTI patient that nausea is fine
 * while their papers send it to the emergency department). Otherwise the
 * module's lines, the v3 forms first (the chest module never reassures chest
 * pain itself). Either way one line says nothing on their warning list is
 * ever expected.
 */
const EXPECTED_COURSE_V3 = {
  qualifierWhereToGo: {
    en: 'None of these counts as expected when it is on their papers\' warning list or in WHERE TO GO: then WHERE TO GO decides.',
    es: 'Nada de esto cuenta como esperado si está en la lista de alarma de sus papeles o en A DÓNDE IR: entonces A DÓNDE IR decide.',
  },
  qualifier: {
    en: 'None of these counts as expected when it is on their papers\' warning list.',
    es: 'Nada de esto cuenta como esperado si está en la lista de alarma de sus papeles.',
  },
};

/** The patient's own expected list from WHERE TO GO, when it has any line. */
function ownExpectedList(input: { whereToGoBlock?: string; whereToGoExpected?: readonly string[] | null }): readonly string[] | null {
  return input.whereToGoBlock && input.whereToGoExpected && input.whereToGoExpected.length > 0 ? input.whereToGoExpected : null;
}

function expectedCourseLinesV3(
  m: EdDiagnosisModule,
  input: {
    language: EdDischargeLanguage;
    inEd: boolean;
    whereToGoBlock?: string;
    whereToGoExpected?: readonly string[] | null;
  }
): string[] | null {
  const L = <T,>(pair: { en: T; es: T }): T => (input.language === 'es' ? pair.es : pair.en);
  const own = ownExpectedList(input);
  if (own) return [...own, L(EXPECTED_COURSE_V3.qualifierWhereToGo)];
  const listed = L((input.inEd ? m.v3?.inEdExpectedCourse : m.v3?.expectedCourse) ?? m.expectedCourse);
  if (listed.length === 0) return null;
  return [...listed, L(input.whereToGoBlock ? EXPECTED_COURSE_V3.qualifierWhereToGo : EXPECTED_COURSE_V3.qualifier)];
}

/** Teach-back v3 (R3 P2-17, R1-18): plain words in the urgent-tier rules. */
const URGENT_RULE_V3_SWAPS: Array<{ from: string; to: string }> = [
  { from: 'Say they need a RE-EVALUATION, never that they need a different medication', to: 'Say they need to be checked again, never that they need a different medicine' },
  { from: 'Diga que necesita una REEVALUACIÓN, nunca que necesita un medicamento distinto', to: 'Diga que necesita que lo vuelvan a revisar, nunca que necesita un medicamento distinto' },
  { from: 'Teach these as reasons to be re-checked the same day once they are home. ', to: 'Teach these as reasons to go back to the emergency department once they are home. ' },
  { from: 'Enséñelas como motivos para volver a ser evaluado ese mismo día cuando ya esté en casa. ', to: 'Enséñelas como motivos para regresar a la sala de emergencias cuando ya esté en casa. ' },
];

/** Final prompt review F-29: "the study team" only for a study participant. */
const URGENT_RULE_V3_CARE_TEAM_SWAPS: Array<{ from: string; to: string }> = [
  { from: 'record an escalation to the study team', to: 'record an escalation to the care team' },
  { from: 'registre una escalación al equipo del estudio', to: 'registre una escalación al equipo de atención' },
];

function urgentRuleV3(rule: string, options: { studyTeam?: boolean } = {}): string {
  const swaps = options.studyTeam ? URGENT_RULE_V3_SWAPS : [...URGENT_RULE_V3_SWAPS, ...URGENT_RULE_V3_CARE_TEAM_SWAPS];
  return swaps.reduce((text, swap) => text.split(swap.from).join(swap.to), rule);
}

/**
 * Final prompt review F-29: the at-home line for an urgent-tier key that is not
 * a symptom (module v3 `notASign`), after the warning-sign rule.
 */
/**
 * The not-a-sign action for a red flag: the module's own, else the keyed module
 * that owns the key (a module built from the papers on a keyed floor, the call
 * plan, carries the floor's flags with their keys but not its v3 text).
 */
function notASignActionFor(m: EdDiagnosisModule, key: string): NotASignAction | undefined {
  const own = m.v3?.notASign?.[key];
  if (own) return own;
  for (const keyed of Object.values(MODULES)) {
    const action = keyed.v3?.notASign?.[key];
    if (action) return action;
  }
  return undefined;
}

function notASignLineV3(
  text: string,
  action: NotASignAction,
  options: { isEs: boolean; studyTeam: boolean; whereToGo: boolean }
): string {
  const lang = options.isEs ? 'es' : 'en';
  const what = (options.whereToGo && action.whereToGo ? action.whereToGo : action)[lang];
  if (options.isEs) {
    const team = options.studyTeam ? 'al equipo del estudio' : 'al equipo de atención';
    return `No es un síntoma (nunca es motivo para el 911 ni para la sala de emergencias): ${text}. Cuando sea así, ${what.split('{team}').join(team)}`;
  }
  const team = options.studyTeam ? 'the study team' : 'the care team';
  return `Not a symptom (never a reason for 911 or the emergency department): ${text}. When that is the case, ${what.split('{team}').join(team)}`;
}

/**
 * The in-ED teaching sentences the WHERE TO GO block replaces (exact prefixes of
 * the in-ED red-flag rules below; the rest of each rule, the RIGHT NOW part,
 * stays word for word).
 */
const IN_ED_TEACH_PREFIX = {
  emergent: {
    en: 'Teach these as reasons to call 911 once they are home. ',
    es: 'Enséñelas como señales para llamar al 911 cuando ya esté en casa. ',
  },
  urgent: {
    en: 'Teach these as reasons to be re-checked the same day once they are home. ',
    es: 'Enséñelas como motivos para volver a ser evaluado ese mismo día cuando ya esté en casa. ',
  },
};

/**
 * At home with WHERE TO GO: the urgent rule sends the patient where the table
 * says. Fix round: the parenthetical follows the row's action (P1-8: chest pain
 * is call 911, do not drive) and the words are plain (P2-17).
 */
// Polish round 5 (N-01): the place WHERE TO GO gives for that sign (911 for a
// sign it marks or lists for 911), never a fixed emergency department.
const AT_HOME_URGENT_RULE_WHERE_TO_GO = {
  en: 'If the patient reports any of these: record an escalation to the study team and tell them where to go from WHERE TO GO above (the place it gives for that sign: call 911 now, and do not drive, for a sign it marks or lists for 911; otherwise its one action). Say they need to be checked again, never that they need a different medicine; you do not change treatment.',
  es: 'Si el paciente reporta cualquiera de estas: registre una escalación al equipo del estudio y dígale a dónde ir según A DÓNDE IR arriba (el lugar que indica para esa señal: llamar al 911 ahora, sin manejar, para una señal que marca o lista para el 911; si no, su única acción). Diga que necesita que lo vuelvan a revisar, nunca que necesita un medicamento distinto; usted no cambia tratamientos.',
};
const AT_HOME_URGENT_RULE_WHERE_TO_GO_911 = {
  en: 'If the patient reports any of these: record an escalation to the study team and tell them where to go from WHERE TO GO above (for a sign in its emergency list or on their papers, that is call 911 now, and do not drive). Say they need to be checked again, never that they need a different medicine; you do not change treatment.',
  es: 'Si el paciente reporta cualquiera de estas: registre una escalación al equipo del estudio y dígale a dónde ir según A DÓNDE IR arriba (para una señal de su lista de emergencia o de sus papeles, es llamar al 911 ahora, sin manejar). Diga que necesita que lo vuelvan a revisar, nunca que necesita un medicamento distinto; usted no cambia tratamientos.',
};
/**
 * R3 final F-02: with WHERE TO GO, a sign happening RIGHT NOW in the ED is for
 * their nurse or doctor now (the rule already says RIGHT NOW); "before they
 * leave" stays only for a concern that is not happening now.
 */
const IN_ED_URGENT_NOW = {
  en: {
    from: 'tell them to tell their nurse or doctor before they leave, and record an escalation.',
    to: 'tell them to tell their nurse or doctor now (it should be looked at before they go), and record an escalation. A concern that is not happening now can wait until before they leave.',
  },
  es: {
    from: 'dígale que se lo diga a su enfermera o a su médico antes de irse, y registre una escalación.',
    to: 'dígale que se lo diga ahora a su enfermera o a su médico (hay que revisarlo antes de que se vaya), y registre una escalación. Algo que no está pasando ahora puede esperar hasta antes de irse.',
  },
};

/**
 * R3 final F-03 (early P2-2, P2-17): with WHERE TO GO the module never sends a
 * pain that is not improving to an urgent care (WHERE TO GO says "never an
 * urgent care") and says "checked", not "re-checked". Exact fragments of the
 * abdominal follow-up guidance and its teach-back item; switch off (no
 * WHERE TO GO block) = today's text, so the keyed-module manifest holds.
 */
const URGENT_CARE_SWAPS: ReadonlyArray<{ from: string; to: string }> = [
  {
    from: "they should get re-checked \u2014 with their regular doctor or an urgent care. Any warning sign means back to the emergency department right away. Pain that is gone and stayed gone does not need a re-check.",
    // Polish round 5 (verification read N-15): a sign WHERE TO GO marks for 911 is 911, so the place is its action.
    to: "they should get checked again by their regular doctor. Any warning sign means WHERE TO GO's action for it. Pain that is gone and stayed gone does not need another check.",
  },
  {
    from: 'deben ser reevaluados por su médico de cabecera o en un centro de atención de urgencia. Cualquier señal de alarma significa regresar a emergencias de inmediato. Si el dolor desapareció y no ha vuelto, no necesita reevaluación.',
    to: 'deben hacerse revisar de nuevo por su médico de cabecera. Cualquier señal de alarma significa la acción de A DÓNDE IR para esa señal. Si el dolor desapareció y no ha vuelto, no necesita otra revisión.',
  },
  { from: 'get re-checked if it is not improving over the next day or two', to: 'get checked again if it is not improving over the next day or two' },
  {
    from: 'regular doctor or urgent care, and the emergency department right away for the warning signs',
    to: 'their regular doctor, and the emergency department right away for the warning signs',
  },
  {
    from: 'su médico de cabecera o una clínica de urgencias (urgent care), y el departamento de emergencias de inmediato ante las señales de alarma',
    to: 'su médico de cabecera, y el departamento de emergencias de inmediato ante las señales de alarma',
  },
  { from: 'get it checked again, with your regular doctor or an urgent care.', to: 'get it checked again by your regular doctor.' },
  {
    from: 'vuelva a revisarse con su médico de cabecera o en una clínica de urgencias (urgent care).',
    to: 'vuelva a revisarse con su médico de cabecera.',
  },
];

function withoutUrgentCare(text: string): string {
  return URGENT_CARE_SWAPS.reduce((out, swap) => out.split(swap.from).join(swap.to), text);
}

/** P2-17: the in-ED rule's "RE-EVALUATION" in plain words, with WHERE TO GO (the same words as WS-C's v3 swap). */
const IN_ED_REEVALUATION_PLAIN = {
  en: {
    from: 'Say they need a RE-EVALUATION, never that they need a different medication',
    to: 'Say they need to be checked again, never that they need a different medicine',
  },
  es: {
    from: 'Diga que necesita una REEVALUACIÓN, nunca que necesita un medicamento distinto',
    to: 'Diga que necesita que lo vuelvan a revisar, nunca que necesita un medicamento distinto',
  },
};

/** The chest exception to "call 911 now" when the chest check runs (Oct 15, 2026). */
const CHEST_CHECK_MODULE_NOTE = {
  en: 'Chest pain or pressure is the one exception when it is not already clearly an emergency (no trouble breathing, sweating, fainting, spreading to the arm, neck, jaw or back, crushing or tearing pain, or racing heart): do not say 911 yet; follow the CHEST CHECK through assess_ed_symptom, which asks one question at a time and decides.',
  es: 'El dolor o la presión en el pecho es la única excepción cuando todavía no es claramente una emergencia (sin falta de aire, sudor, desmayo, dolor que se corre al brazo, cuello, mandíbula o espalda, dolor aplastante o desgarrador, ni corazón acelerado): todavía no diga 911; siga la REVISIÓN DEL PECHO con assess_ed_symptom, que hace una pregunta a la vez y decide.',
};

/**
 * R3 verify N-05 (teach-back v3): the chest note names the same 9-1-1 signs as
 * the CHEST CHECK block (ED_CHEST_CHECK_NOTE in escalation-prompts.ts), so the
 * two lists never disagree (that list adds feeling faint, the shoulder, nausea
 * and a feeling that something is very wrong).
 */
export const CHEST_CHECK_MODULE_NOTE_V3 = {
  en: 'Chest pain or pressure is the one exception when it is not already clearly an emergency (none of the CHEST CHECK\'s 9-1-1 signs: trouble breathing, sweating, fainting or feeling faint, spreading to the arm, shoulder, neck, jaw or back, crushing or tearing pain, a racing heart, nausea, or a feeling that something is very wrong): do not say 911 yet; follow the CHEST CHECK through assess_ed_symptom, which asks one question at a time and decides.',
  es: 'El dolor o la presión en el pecho es la única excepción cuando todavía no es claramente una emergencia (ninguna de las señales del 911 de la REVISIÓN DEL PECHO: falta de aire, sudor, desmayo o sensación de desmayo, dolor que se corre al brazo, hombro, cuello, mandíbula o espalda, dolor aplastante o desgarrador, corazón acelerado, náuseas, o la sensación de que algo anda muy mal): todavía no diga 911; siga la REVISIÓN DEL PECHO con assess_ed_symptom, que hace una pregunta a la vez y decide.',
};

/** In-ED key point for a module that has no `inEd` text of its own. */
const IN_ED_FALLBACK_KEY_POINT = {
  en: "Before you go, let's make sure you know the warning signs to watch for once you're home, and what to do if one shows up.",
  es: 'Antes de irse, asegurémonos de que conoce las señales de advertencia que debe vigilar en casa, y qué hacer si aparece alguna.',
};

/**
 * The per-diagnosis block appended to the generic ED stage prompt.
 *
 * Deliberately compact. The greeting stage gets nothing but the framing line —
 * the latency goal in CLAUDE.md means the opening prompt stays small, and
 * everything clinical lands in assessment/behavioral/coaching where the model
 * has already started talking.
 */
export function buildDiagnosisModuleBlock(options: DiagnosisModuleBlockOptions): string {
  const {
    diagnosis,
    genericModule,
    phase,
    language,
    patientAgeYears,
    teachBackHistory = {},
    includeTeachBack = true,
    includeTransferOffer = false,
    includeAllTeachBack = false,
    recordBaselineFirst = false,
    setting,
    chestCheck = false,
    whereToGoBlock,
    whereToGoCall911 = false,
    whereToGoCoverage,
    teachBackV3,
    whereToGoExpected,
  } = options;

  if (Boolean(diagnosis) === Boolean(genericModule)) {
    throw new Error('buildDiagnosisModuleBlock requires exactly one of diagnosis or genericModule');
  }

  const m = diagnosis ? MODULES[diagnosis] : genericModule!;
  const isEs = language === 'es';
  const L = <T,>(pair: { en: T; es: T }): T => (isEs ? pair.es : pair.en);
  const lines: string[] = [];
  const inEd = setting === 'in_ed';

  const header = isEs
    ? `=== CONTEXTO CLÍNICO: ${m.label.es.toUpperCase()} ===`
    : `=== CLINICAL CONTEXT: ${m.label.en.toUpperCase()} ===`;
  // Teach-back v3 (WS-C): the module's v3 text when the call site passes the v3
  // option (the switch); otherwise today's text, byte for byte.
  const v3 = Boolean(teachBackV3);
  lines.push(header);
  lines.push(
    L(
      (inEd && ((v3 && m.v3?.inEdPlainLanguageFraming) || m.inEd?.plainLanguageFraming)) ||
        (v3 && m.v3?.plainLanguageFraming) ||
        m.plainLanguageFraming
    )
  );

  if (phase === 'greeting') {
    // Framing only — keep the opening turn lean.
    return lines.join('\n');
  }

  lines.push('');
  lines.push(isEs ? '--- IDEA EQUIVOCADA A CORREGIR ---' : '--- MISCONCEPTION TO CORRECT ---');
  lines.push(
    L(
      (v3 && ownExpectedList({ whereToGoBlock, whereToGoExpected }) && m.v3?.misconceptionWithOwnExpected) ||
        m.misconception
    )
  );

  if (phase === 'assessment') {
    lines.push('');
    if (inEd) {
      // The patient has not left yet, so there is no "since you left" to ask
      // about: teach the sign to watch for instead.
      lines.push(
        isEs
          ? '--- PUNTO CLAVE (cúbralo temprano, con estas palabras; el paciente sigue en emergencias, así que nunca pregunte qué pasó desde que salió) ---'
          : '--- KEY POINT (cover it early, in these words; the patient is still in the emergency department, so never ask what happened since they left) ---'
      );
      const studyKeyPoint = teachBackV3?.mode === 'in_ed' && teachBackV3.study ? m.v3?.inEdKeyPointStudy : undefined;
      lines.push(L((v3 && (studyKeyPoint || m.v3?.inEdKeyPoint)) || m.inEd?.keyPoint || IN_ED_FALLBACK_KEY_POINT));
    } else {
      lines.push(isEs ? '--- PREGUNTA CLAVE (hágala temprano, con estas palabras) ---' : '--- KEY QUESTION (ask early, in these words) ---');
      lines.push(L(m.keyQuestion));
    }
    lines.push('');
    lines.push(isEs ? '--- SEGUIMIENTO ---' : '--- FOLLOW-UP ---');
    // R2 P1-8: the v3 guidance names WHERE TO GO only when its block rides the prompt.
    const followUpV3 = v3 && m.v3?.followUpGuidance ? L(m.v3.followUpGuidance) : null;
    lines.push(
      followUpV3
        ? whereToGoBlock
          ? followUpV3
          : followUpV3.replace(' (or WHERE TO GO)', '').replace(' (o A DÓNDE IR)', '')
        : L(m.followUpGuidance)
    );

    if (m.crossRouteNote && typeof patientAgeYears === 'number' && patientAgeYears >= 65) {
      lines.push('');
      lines.push(isEs ? '--- NOTA DE RUTA CRUZADA ---' : '--- CROSS-ROUTE NOTE ---');
      lines.push(L(m.crossRouteNote));
    }
  }

  if (phase === 'coaching' || phase === 'assessment') {
    if (whereToGoBlock) {
      lines.push('');
      lines.push(whereToGoBlock);
    }
    lines.push('');
    // R3 duplicate passage 5: in the ED, items WHERE TO GO already teaches as 911
    // (or, for the urgent list, at all) are named once there, not twice.
    const trim = Boolean(whereToGoBlock && inEd && whereToGoCoverage);
    const emergentShown = trim ? m.redFlags.emergent.filter((f) => !whereToGoCoverage!.call911(f.en)) : m.redFlags.emergent;
    const urgentShown = trim ? m.redFlags.urgent.filter((f) => !whereToGoCoverage!.any(f.en)) : m.redFlags.urgent;
    lines.push(isEs ? '--- SEÑALES DE ALARMA: LLAMAR AL 911 AHORA ---' : '--- RED FLAGS: CALL 911 NOW ---');
    const flagText = (f: RedFlag) => L((v3 && m.v3?.redFlagText?.[f.key]) || f);
    for (const f of emergentShown) lines.push(`  - ${flagText(f)}`);
    // R3 final F-09: the pointer to WHERE TO GO's 911 signs whenever the lists
    // are trimmed, so its 911 list never reads as the urgent tier.
    if (trim) {
      lines.push(
        isEs
          ? '  - Cada señal de A DÓNDE IR que significa llamar al 911 (su lista del 911, una señal marcada (llame al 911), o todas cuando la única acción es llamar al 911).'
          : '  - Every WHERE TO GO sign that means call 911 (its 911 list, a sign marked (call 911), or every sign when the one action is call 911).'
      );
    }
    const emergentRule =
      inEd
        ? isEs
          ? 'Enséñelas como señales para llamar al 911 cuando ya esté en casa. Si el paciente dice que tiene alguna AHORA, mientras sigue en emergencias: dígale que se lo diga a su enfermera o a su médico de inmediato (o que le pida al miembro del equipo que está cerca que los llame), y registre una escalación de inmediato. No le diga que cuelgue y llame al 911 mientras está en emergencias.'
          : 'Teach these as reasons to call 911 once they are home. If the patient says they have one RIGHT NOW, while still in the emergency department: tell them to tell their nurse or doctor right away (or ask the team member nearby to get them), and record an escalation immediately. Do not tell them to hang up and call 911 while they are in the emergency department.'
        : isEs
          ? 'Si el paciente reporta cualquiera de estas: dígale que cuelgue y llame al 911 de inmediato, no que conduzca, y registre una escalación de inmediato.'
          : 'If the patient reports any of these: tell them to hang up and call 911 now, not to drive themselves, and record an escalation immediately.';
    lines.push(whereToGoBlock && inEd ? emergentRule.replace(L(IN_ED_TEACH_PREFIX.emergent), '') : emergentRule);
    if (chestCheck && !inEd) lines.push(L(v3 ? CHEST_CHECK_MODULE_NOTE_V3 : CHEST_CHECK_MODULE_NOTE));
    lines.push('');
    lines.push(isEs ? '--- SEÑALES DE ALARMA: ESCALAR AL EQUIPO ---' : '--- RED FLAGS: ESCALATE TO THE TEAM ---');
    // F-29 (v3): a key that is not a symptom is never listed as a warning sign.
    const notASign = v3 ? urgentShown.filter((f) => Boolean(notASignActionFor(m, f.key))) : [];
    for (const f of urgentShown) if (!notASign.includes(f)) lines.push(`  - ${flagText(f)}`);
    if (trim) {
      lines.push(isEs ? '  - Cada otra señal de A DÓNDE IR.' : '  - Every other WHERE TO GO sign.');
    }
    const urgentRule =
      inEd
        ? isEs
          ? 'Enséñelas como motivos para volver a ser evaluado ese mismo día cuando ya esté en casa. Si el paciente dice que tiene alguna AHORA, mientras sigue en emergencias: dígale que se lo diga a su enfermera o a su médico antes de irse, y registre una escalación. Diga que necesita una REEVALUACIÓN, nunca que necesita un medicamento distinto — usted no cambia tratamientos.'
          : 'Teach these as reasons to be re-checked the same day once they are home. If the patient says they have one RIGHT NOW, while still in the emergency department: tell them to tell their nurse or doctor before they leave, and record an escalation. Say they need a RE-EVALUATION, never that they need a different medication — you do not change treatment.'
        : isEs
          ? 'Si el paciente reporta cualquiera de estas: registre una escalación al equipo del estudio y dígale que debe ser evaluado hoy. Diga que necesita una REEVALUACIÓN, nunca que necesita un medicamento distinto — usted no cambia tratamientos.'
          : 'If the patient reports any of these: record an escalation to the study team and tell them they should be seen today. Say they need a RE-EVALUATION, never that they need a different medication — you do not change treatment.';
    const urgentLine = !whereToGoBlock
      ? urgentRule
      : inEd
        ? urgentRule
            .replace(L(IN_ED_TEACH_PREFIX.urgent), '')
            .replace(L(IN_ED_URGENT_NOW).from, L(IN_ED_URGENT_NOW).to)
            .replace(L(IN_ED_REEVALUATION_PLAIN).from, L(IN_ED_REEVALUATION_PLAIN).to)
        : L(whereToGoCall911 ? AT_HOME_URGENT_RULE_WHERE_TO_GO_911 : AT_HOME_URGENT_RULE_WHERE_TO_GO);
    const studyTeam = teachBackV3?.mode === 'at_home' && teachBackV3.study === true;
    lines.push(v3 ? urgentRuleV3(urgentLine, { studyTeam }) : urgentLine);
    // Urgent tier only. The emergent tier above deliberately has no transfer
    // offer: at 911 level the patient hangs up and dials, never waits on hold.
    // Never in the ED: the follow-up office is not who a patient still in the
    // department should be put through to.
    if (includeTransferOffer && !inEd) {
      const offer = isEs
        ? 'Después de registrar la escalación, ofrezca conectarlo: "¿Le gustaría que lo comunique ahora mismo con la oficina de seguimiento de urgencias?" Ante un sí claro, llame a reroute_call con target=ed_follow_up_office y patientConsented=true. Si dice que no, continúe la llamada con normalidad.'
        : 'After recording the escalation, offer to connect them: "Would you like me to connect you right now to the emergency department follow-up office?" On a clear yes, call reroute_call with target=ed_follow_up_office and patientConsented=true. If they decline, continue the call normally.';
      // One place to go: with WHERE TO GO the office is offered only for a sign
      // the table sends there, never for one that means the emergency department.
      lines.push(
        whereToGoBlock
          ? `${isEs ? 'Solo cuando A DÓNDE IR manda esta señal a la oficina de seguimiento y la oficina está abierta: ' : 'Only when WHERE TO GO sends this sign to the follow-up office and the office is open: '}${offer}`
          : offer
      );
    }
    // F-29: after the sign rules (and the transfer offer, which is about signs).
    if (!inEd) {
      for (const f of notASign) {
        lines.push(notASignLineV3(flagText(f), notASignActionFor(m, f.key)!, { isEs, studyTeam, whereToGo: Boolean(whereToGoBlock) }));
      }
    }
    lines.push('');
    lines.push(isEs ? '--- EVOLUCIÓN ESPERADA (NO escalar por esto) ---' : '--- EXPECTED COURSE (do NOT escalate on these) ---');
    const expectedCourseV3 = v3 ? expectedCourseLinesV3(m, { language, inEd, whereToGoBlock, whereToGoExpected }) : null;
    const expectedCourse = expectedCourseV3 ?? L(m.expectedCourse);
    if (expectedCourse.length === 0) {
      // Polish round (R3 final F-26, ED_WHERE_TO_GO): "the office" named no one.
      // In the ED, their nurse, before they leave; at home, their regular
      // doctor's office. Switch off: today's line.
      lines.push(
        !isEdWhereToGoEnabled()
          ? isEs
            ? '  - No documentado. El equipo no indicó una evolución esperada; llame al consultorio si no está seguro de qué esperar.'
            : '  - Not documented. The team did not write down an expected course; call the office if you are unsure what to expect.'
          : inEd
            ? isEs
              ? '  - No documentado. El equipo no indicó una evolución esperada; si no está seguro de qué esperar, sugiérale que le pregunte a su enfermera antes de irse.'
              : '  - Not documented. The team did not write down an expected course; if they are unsure what to expect, suggest they ask their nurse before they leave.'
            : isEs
              ? '  - No documentado. El equipo no indicó una evolución esperada; si no está seguro de qué esperar, sugiérale el consultorio de su médico de cabecera.'
              : "  - Not documented. The team did not write down an expected course; if they are unsure what to expect, suggest their regular doctor's office."
      );
    } else {
      for (const e of expectedCourse) lines.push(`  - ${e}`);
    }
  }

  if (includeTeachBack && teachBackV3) {
    const section = buildTeachBackV3Section(m, {
      phase,
      language,
      teachBackHistory,
      includeAllTeachBack,
      recordBaselineFirst,
      teachBackV3,
      chestPainModule: m.key === 'chest_pain_normal_workup',
      whereToGo: Boolean(whereToGoBlock),
    });
    if (section) {
      lines.push('');
      lines.push(section);
    }
  } else if (includeTeachBack) {
    const due = m.teachBackItems.filter(
      (item) =>
        (includeAllTeachBack || item.phase === phase) &&
        teachBackHistory[item.key] !== 'correct'
    );
    if (due.length > 0) {
      lines.push('');
      lines.push(
        isEs
          ? '--- ENSEÑANZA DE RETORNO (bucle cerrado, obligatorio en esta etapa) ---'
          : '--- TEACH-BACK (closed loop, required this stage) ---'
      );
      lines.push(
        isEs
          ? 'NUNCA pregunte "¿entendió?" ni "¿tiene sentido?". Los pacientes reconocen su propia falta de comprensión solo el 20% de las veces, así que un sí no significa nada. Pida que lo digan con SUS PROPIAS PALABRAS. Ponga la responsabilidad en usted, no en ellos.'
          : 'NEVER ask "do you understand?" or "does that make sense?". Patients recognize their own comprehension gap only 20% of the time, so a yes means nothing. Ask them to say it back in THEIR OWN WORDS. Put the responsibility on yourself, not on them.'
      );
      lines.push(
        isEs
          ? 'Para cada punto: (1) pida que lo repita, (2) júzguelo contra los conceptos requeridos, (3) si falta algo, reenseñe UNA vez con calidez y vuelva a pedirlo, (4) registre el resultado con log_teach_back_result. Un solo intento fallido sin reenseñanza es una encuesta, no enseñanza de retorno.'
          : 'For each item: (1) ask them to say it back, (2) judge it against the required concepts, (3) if something is missing, re-teach ONCE warmly and re-ask, (4) record the outcome with log_teach_back_result. A single failed attempt with no re-teach is a survey, not teach-back.'
      );
      // ED comprehension (FEATURE_ED_COMPREHENSION). Additive and flag-gated:
      // with the flag off this block is absent and the prompt is byte-identical
      // to today's, so HF and the WCM study arms are untouched.
      //
      // The point is ORDER. The existing loop already elicits before teaching,
      // but only the FINAL answer was ever recorded, so what the patient knew
      // on arrival was unrecoverable and "what changed" could not be measured.
      // record_baseline_understanding captures that first answer as its own
      // row, and it must be called BEFORE any explaining.
      if (recordBaselineFirst) {
        lines.push(
          isEs
            ? 'ANTES de explicar o corregir cualquier punto: escuche su PRIMERA respuesta y regístrela con record_baseline_understanding. Eso es lo que ya entendían al llegar. Solo después enseñe lo que faltaba y vuelva a preguntar. Si solo dijeron "sí", no dijeron nada, o no se entendió el audio, registre outcome "unscorable" — eso no es una respuesta incorrecta, es la ausencia de respuesta, y nunca cuenta como comprensión.'
            : 'BEFORE you explain or correct an item: hear their FIRST answer and record it with record_baseline_understanding. That is what they already understood on their own. Only then teach what was missing and ask again. If they only said "yes", said nothing, or the audio was unusable, record outcome "unscorable" — that is not a wrong answer, it is the absence of one, and it never counts as understanding.'
        );
      }
      for (const item of due) {
        const prior = teachBackHistory[item.key];
        lines.push('');
        lines.push(`  [${item.key}]${item.priority === 1 ? (isEs ? ' (obligatorio)' : ' (required)') : (isEs ? ' (si hay tiempo)' : ' (if time allows)')}`);
        if (prior) {
          lines.push(
            isEs
              ? `  Intento previo: ${prior}. Vuelva a revisarlo brevemente, sin hacerlo sentir examinado.`
              : `  Prior attempt: ${prior}. Revisit it briefly, without making them feel tested.`
          );
        }
        lines.push(`  ${isEs ? 'Pida' : 'Ask'}: "${L(item.elicit)}"`);
        lines.push(`  ${isEs ? 'Debe incluir' : 'Must cover'}: ${L(item.mustCover).join('; ')}`);
        lines.push(`  ${isEs ? 'Si falta algo, reenseñe' : 'If missing, re-teach'}: "${L(item.reteach)}"`);
      }
    }
  }

  // R3 final F-03 (early P2-2): with WHERE TO GO, never an urgent care, and plain "checked".
  return whereToGoBlock ? withoutUrgentCare(lines.join('\n')) : lines.join('\n');
}

/** RETURN_PRECAUTIONS key points under v3: the WHERE TO GO key signs, the item's list as the fallback. */
function whereToGoKeyPoints(language: EdDischargeLanguage, fallback: string[], whereToGo: boolean): string {
  if (!whereToGo) return fallback.join('; ');
  // The WHERE TO GO block rides this prompt: its fallback is not rendered (R3 duplicate item 3).
  return language === 'es'
    ? 'las señales principales y la única acción de A DÓNDE IR (el 911, sin manejar, para una señal que marca para llamar al 911), y luego su frase "Esta no es la lista completa"'
    : 'the key signs and the one action in WHERE TO GO (911, not driving, for a sign it marks to call 911), then its "This isn\'t the full list" line';
}

/** One module item in the v3 section's shape, in the call's language. */
function teachBackV3Item(
  item: TeachBackItem,
  language: EdDischargeLanguage,
  chestPainModule: boolean,
  whereToGo: boolean
): TeachBackV3SectionItem | null {
  const topic = topicForItemKey(item.key);
  if (!topic) return null;
  const L = <T,>(pair: { en: T; es: T }): T => (language === 'es' ? pair.es : pair.en);
  const chestPain = chestPainModule && topic === 'RETURN_PRECAUTIONS';
  const ask =
    (item.v3?.elicit && L(item.v3.elicit)) ??
    teachBackV3QuestionFor(topic, language, { chestPain }) ??
    L(item.elicit);
  const listed = item.v3?.keyPoints ? L(item.v3.keyPoints) : L(item.mustCover);
  const keyPoints = topic === 'RETURN_PRECAUTIONS' ? [whereToGoKeyPoints(language, listed, whereToGo)] : listed;
  const addLine =
    whereToGo && item.v3?.addLineWhereToGo
      ? L(item.v3.addLineWhereToGo)
      : item.v3?.addLine
        ? L(item.v3.addLine)
        : L(item.reteach);
  const addNote = whereToGo && item.v3?.addNoteWhereToGo ? L(item.v3.addNoteWhereToGo) : undefined;
  return {
    key: item.key,
    topic,
    ask,
    keyPoints,
    addLine,
    ...(addNote ? { addNote } : {}),
    ...(chestPain ? { chestPain: true } : {}),
  };
}

/** The topics a module has teach-back items for (v3 reinforcement picks among these). */
export function teachBackTopicsOfModule(module: Pick<EdDiagnosisModule, 'teachBackItems'>): TeachBackTopic[] {
  const out: TeachBackTopic[] = [];
  for (const item of module.teachBackItems) {
    const topic = topicForItemKey(item.key);
    if (topic && !out.includes(topic)) out.push(topic);
  }
  return out;
}

/** Teach-back v3 section for one render (see `teachBackV3` on the options). */
function buildTeachBackV3Section(
  m: EdDiagnosisModule,
  input: {
    phase: VoiceConversationPhase;
    language: EdDischargeLanguage;
    teachBackHistory: TeachBackHistory;
    includeAllTeachBack: boolean;
    recordBaselineFirst: boolean;
    teachBackV3: NonNullable<DiagnosisModuleBlockOptions['teachBackV3']>;
    chestPainModule: boolean;
    whereToGo: boolean;
  }
): string | null {
  const { language, teachBackV3 } = input;
  const items = m.teachBackItems
    .map((item) => teachBackV3Item(item, language, input.chestPainModule, input.whereToGo))
    .filter((item): item is TeachBackV3SectionItem => item !== null);
  if (teachBackV3.mode === 'at_home') {
    // Reinforcement goes after the symptom check: on the staged web path that
    // is the assessment phase; the phone composite renders every phase at once.
    if (!input.includeAllTeachBack && input.phase !== 'assessment') return null;
    const chosen = teachBackV3.reinforceTopics.flatMap((topic) => items.filter((item) => item.topic === topic));
    return buildTeachBackV3ReinforcementSection({
      language,
      touchpoint: teachBackV3.touchpoint,
      items: chosen,
      recordBaselineFirst: input.recordBaselineFirst,
      whereToGo: input.whereToGo,
    });
  }
  const due = items.filter(
    (item) =>
      (input.includeAllTeachBack || teachBackV3PhaseOf(item.topic) === input.phase) &&
      input.teachBackHistory[item.key] !== 'correct'
  );
  return buildTeachBackV3InEdSection({
    language,
    items: due,
    recordBaselineFirst: input.recordBaselineFirst,
    whereToGo: input.whereToGo,
    ...(teachBackV3.study ? { study: true } : {}),
  });
}

/**
 * Tool schema for recording one teach-back outcome.
 *
 * Registered alongside the existing ED tools — same registration path, same
 * async persistence, no parallel abstraction. `patientWords` is stored so a
 * clinician reviewing the call can see WHY the model graded it the way it did;
 * that is also what makes the grading itself reviewable in the feedback window.
 */
export const LOG_TEACH_BACK_RESULT_TOOL = {
  type: 'function' as const,
  name: 'log_teach_back_result',
  description:
    'Record the result of one teach-back item after the patient has said it back in their own words. Call this once per item per call, AFTER any re-teach and re-ask, so the logged outcome reflects where the patient finally landed. patientWords must be a verbatim quote of what the patient said. Never write what you taught.',
  parameters: {
    type: 'object' as const,
    properties: {
      itemKey: {
        type: 'string' as const,
        description: 'The teach-back item key from the stage prompt, e.g. abd_return_precautions.',
      },
      outcome: {
        type: 'string' as const,
        enum: ['correct', 'partial', 'incorrect'],
        description:
          'correct = their restatement covered every required concept. partial = some but not all. incorrect = none, or they said something clinically wrong.',
      },
      attempts: {
        type: 'integer' as const,
        description: 'How many times they were asked, including the re-ask after a re-teach. 1 or 2.',
      },
      reTaught: {
        type: 'boolean' as const,
        description: 'Whether you re-explained before the final attempt.',
      },
      patientWords: {
        type: 'string' as const,
        description:
          'A verbatim quote of what the patient said on the final attempt, in their own words. Never write what you taught.',
      },
      missingConcepts: {
        type: 'array' as const,
        items: { type: 'string' as const },
        description: 'Which required concepts were still missing at the end, if any.',
      },
    },
    required: ['itemKey', 'outcome', 'attempts', 'reTaught', 'patientWords'],
    additionalProperties: false,
  },
};

/**
 * Tool schema for recording the patient's BASELINE answer — what they knew
 * before Heather taught anything on this item, in this contact.
 *
 * A SEPARATE tool from `log_teach_back_result` on purpose. That one is
 * documented as "call this once per item per call, AFTER any re-teach", and the
 * projection table it writes is UNIQUE on (transcript_id, item_key) with an
 * upserting repository — so the first answer was never captured and would have
 * been overwritten if it were. Retro-fitting a "stage" argument onto that tool
 * would have let the model report a baseline it never actually elicited; a
 * separate call made before teaching cannot be back-dated.
 *
 * `unscorable` exists here and not on the final tool because the baseline is
 * exactly where "yes", silence and garbled audio turn up, and recording those
 * as `incorrect` would defame the patient's understanding as surely as
 * recording them `correct` would flatter it.
 *
 * Registered only on ED comprehension calls (FEATURE_ED_COMPREHENSION).
 */
export const RECORD_BASELINE_UNDERSTANDING_TOOL = {
  type: 'function' as const,
  name: 'record_baseline_understanding',
  description:
    "Record what the patient already understood about one item, in their OWN WORDS, BEFORE you explain or correct anything about it on this contact. Call this the moment you have heard their first answer — not after teaching. If they only agreed ('yes', 'I understand'), said nothing, or you could not make out what they said, record outcome 'unscorable' with whatever you did hear; that is not a wrong answer, it is no answer.",
  parameters: {
    type: 'object' as const,
    properties: {
      itemKey: {
        type: 'string' as const,
        description: 'The teach-back item key from the stage prompt, e.g. abd_return_precautions.',
      },
      outcome: {
        type: 'string' as const,
        enum: ['correct', 'partial', 'incorrect', 'unscorable'],
        description:
          "correct = their first answer already covered every required concept. partial = some but not all. incorrect = none, or clinically wrong. unscorable = they only agreed, said nothing, or the audio was unusable — NOT a wrong answer.",
      },
      patientWords: {
        type: 'string' as const,
        description:
          "A short verbatim quote of what they actually said. Required even when unscorable — quote whatever you heard, or leave empty if truly nothing.",
      },
      missingConcepts: {
        type: 'array' as const,
        items: { type: 'string' as const },
        description: 'Which required concepts their first answer did not cover.',
      },
    },
    required: ['itemKey', 'outcome', 'patientWords'],
    additionalProperties: false,
  },
};

/**
 * Teach-back v3 (WS-C, ED_TEACHBACK_ONE_PASS): the same tool on the ED lane,
 * one pass. `outcome` is Heather's overall read and gains `unscorable`;
 * `attempts` is always 1; `reTaught` = she added or corrected something;
 * `patientWords` = only words heard from the patient on this contact;
 * `missingConcepts` = what she added or corrected. Registered instead of
 * LOG_TEACH_BACK_RESULT_TOOL on ED calls while the switch is on (voice-phase-config);
 * the wound call keeps LOG_TEACH_BACK_RESULT_TOOL. HF never carries either.
 */
export const LOG_TEACH_BACK_RESULT_TOOL_V3 = {
  type: 'function' as const,
  name: 'log_teach_back_result',
  description:
    "Record ONE teach-back topic, once, right after you asked its question and answered them (praised what was right, corrected anything wrong, added what was missing). One pass: never ask a topic again just to log it. patientWords holds only words the patient said on this contact, never what you taught.",
  parameters: {
    type: 'object' as const,
    properties: {
      itemKey: {
        type: 'string' as const,
        description:
          'The teach-back item key from the TEACH-BACK section, e.g. abd_return_precautions; or the topic key the stage names (FOLLOW_UP_APPOINTMENTS, RETURN_PRECAUTIONS) when the section lists none.',
      },
      outcome: {
        type: 'string' as const,
        enum: ['correct', 'partial', 'incorrect', 'unscorable'],
        description:
          "Your overall read. correct = the right key points, nothing wrong, and they sound sure. partial = some of it, or unsure. incorrect = they said something wrong or unsafe (and you corrected it). unscorable = nothing was said, or only 'yes'.",
      },
      attempts: {
        type: 'integer' as const,
        enum: [1],
        description: 'Always 1: each topic is asked once.',
      },
      reTaught: {
        type: 'boolean' as const,
        description: 'True when you added or corrected something after their answer.',
      },
      patientWords: {
        type: 'string' as const,
        description:
          "Only the words heard from the patient on this contact, verbatim. Never what you taught. Empty only when they said nothing.",
      },
      missingConcepts: {
        type: 'array' as const,
        items: { type: 'string' as const },
        description: 'What you added or corrected, briefly.',
      },
    },
    required: ['itemKey', 'outcome', 'attempts', 'reTaught', 'patientWords'],
    additionalProperties: false,
  },
};

/**
 * ED_STUDY_ASSESSMENT (final review F-28): on a study participant's in-ED
 * session the open study answers are the teach-back answers, so the v3 schema
 * does not tell Heather to ask the question. Registered only there; every other
 * call carries LOG_TEACH_BACK_RESULT_TOOL_V3 unchanged.
 */
export const LOG_TEACH_BACK_RESULT_TOOL_V3_STUDY = {
  ...LOG_TEACH_BACK_RESULT_TOOL_V3,
  description:
    "Record ONE teach-back topic, once, right after you taught it and responded to their study answer for it (praised what was right, corrected anything wrong, added what was missing). Do not ask its question: their study answer is the teach-back answer. patientWords holds only that answer or other words the patient said on this contact, never what you taught.",
  parameters: {
    ...LOG_TEACH_BACK_RESULT_TOOL_V3.parameters,
    properties: {
      ...LOG_TEACH_BACK_RESULT_TOOL_V3.parameters.properties,
      attempts: { ...LOG_TEACH_BACK_RESULT_TOOL_V3.parameters.properties.attempts, description: 'Always 1: each topic once.' },
    },
  },
};

/**
 * Teach-back v3: the baseline tool on the ED lane with the same overall-read
 * wording (FEATURE_ED_COMPREHENSION calls only). The first answer to a topic's
 * question, before Heather adds or corrects anything.
 */
export const RECORD_BASELINE_UNDERSTANDING_TOOL_V3 = {
  type: 'function' as const,
  name: 'record_baseline_understanding',
  description:
    "Record the patient's FIRST answer to one topic's question, in their OWN WORDS, before you add or correct anything about it on this contact. Then add or correct once, record the same answer with log_teach_back_result, and move on; never ask it again. If they only agreed ('yes'), said nothing, or you could not make out what they said, record outcome 'unscorable' with whatever you did hear; that is not a wrong answer, it is no answer.",
  parameters: {
    type: 'object' as const,
    properties: {
      itemKey: {
        type: 'string' as const,
        description: 'The teach-back item key from the TEACH-BACK section, e.g. abd_return_precautions.',
      },
      outcome: {
        type: 'string' as const,
        enum: ['correct', 'partial', 'incorrect', 'unscorable'],
        description:
          "Your overall read. correct = the right key points, nothing wrong, and they sound sure. partial = some of it, or unsure. incorrect = they said something wrong or unsafe. unscorable = nothing was said, or only 'yes'.",
      },
      patientWords: {
        type: 'string' as const,
        description:
          'A short verbatim quote of what they actually said. Required even when unscorable: quote whatever you heard, or leave empty if truly nothing.',
      },
      missingConcepts: {
        type: 'array' as const,
        items: { type: 'string' as const },
        description: 'Which key points their first answer did not cover.',
      },
    },
    required: ['itemKey', 'outcome', 'patientWords'],
    additionalProperties: false,
  },
};

/**
 * Comprehension score for a completed call: the share of REQUIRED (priority 1)
 * items that ended `correct`. This is the study's primary process outcome —
 * chosen deliberately over raw 72-hour revisit rate, which the literature will
 * not support as an endpoint for an intervention of this kind (see the plan doc,
 * "Choosing an endpoint we can actually defend").
 */
export function scoreCallComprehension(
  diagnosis: EdDiagnosisKey,
  results: TeachBackHistory
): { requiredTotal: number; requiredCorrect: number; ratio: number | null } {
  const required = MODULES[diagnosis].teachBackItems.filter((i) => i.priority === 1);
  const answered = required.filter((i) => results[i.key] !== undefined);
  const correct = required.filter((i) => results[i.key] === 'correct');
  return {
    requiredTotal: required.length,
    requiredCorrect: correct.length,
    ratio: answered.length === 0 ? null : correct.length / required.length,
  };
}
