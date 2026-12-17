/**
 * Paper facts: the papers-aware variants of the eight ED rule lines that would
 * otherwise deflect exactly the questions the papers answer (PLAN section 3.8).
 *
 * Every variant replaces ONE exact piece of text inside an original string at
 * render time (`original.replace(oldText, newText)`), so no original line is
 * ever copied here (several originals carry dashes on the same line). A caller
 * applies a variant only when the papers block renders in the same prompt
 * (`papersBlockRenders`) and the row's own condition holds; otherwise every
 * original string is used unchanged, byte for byte.
 *
 * Later workstreams that change an original string update the matching row
 * here; the uniqueness test in paper-facts-prompt.test.ts names the key.
 *
 * Owner: Agent B (Wave 1).
 */
import { createLogger } from '../../../../../packages/common/src/logger';

const logger = createLogger('paper-facts');

export type PaperVariantKey =
  /** Row 1: TB_HOMECARE (in-ED teach-back medicines stage). */
  | 'tb_homecare'
  /** Row 1 on papers that group no medicine (every line LISTED): same original, plain-papers wording. */
  | 'tb_homecare_ungrouped'
  /** Row 1 with teach-back v3: v3's own usual-medicines (D7) line points at the papers block's rule 5. */
  | 'tb_homecare_v3_d7'
  /** Row 2: ED_MEDS (at-home medicines stage). */
  | 'ed_meds'
  /** Row 2 on papers that group no medicine (every line LISTED): same original, plain-papers wording. */
  | 'ed_meds_ungrouped'
  /** Row 2 with teach-back v3: v3's own usual-medicines (D7) line points at the papers block's rule 5. */
  | 'ed_meds_v3_d7'
  /** Row 3: buildEdInEdSettingRule. */
  | 'in_ed_setting'
  /** Row 4, scheduled branch of TB_CLOSE (needs {phone}). */
  | 'tb_close_scheduled'
  /** Row 4, the other branch of TB_CLOSE (needs {phone}). */
  | 'tb_close_other'
  /** Row 5: buildDischargeQualityBlock, non-wound. */
  | 'quality_structural'
  /** Row 6, first pair: the follow-up office's number. */
  | 'tb_followup_number'
  /** Row 6, second pair: "no plan" names the visits, then the referrals. */
  | 'tb_followup_no_plan'
  /** Row 7: buildOwnDoctorRule, in-ED step 1. */
  | 'own_doctor_in_ed'
  /** Row 8: ED_CLOSE (needs {phone}). */
  | 'ed_close';

export interface PaperVariantPair {
  oldText: string;
  newText: string;
}

export interface PaperVariantRow {
  /** The row number in PLAN section 3.8. */
  row: number;
  en: PaperVariantPair;
  es: PaperVariantPair;
}

// Polish round 5 (R3 verify N-03): when the papers carry a questions number,
// the closes and the quality block name that number only (one place per turn).
// N-08: with the knowledge-bank block in the same phone prompt (and
// ED_SAFETY_OPS on), the composite builder drops "interaction" from the
// medicines-stage physician rule, this table's ed_meds rows included
// (withoutInteractionPhysicianRule in ed-discharge-protocol.draft.ts).
export const PAPER_RULE_VARIANTS: Readonly<Record<PaperVariantKey, PaperVariantRow>> = {
  tb_homecare: {
    row: 1,
    en: {
      oldText:
        '- Never read the full medication list in one breath. Dosage changes or "should I keep taking X?" → the SCOPE redirect.',
      newText: [
        '- Never read the full medication list in one breath. Go over only the medicines to start, change or stop; do not walk through the ones they keep taking as before (rule 4 there). "Should I keep taking X?": answer from FROM THE DISCHARGE PAPERS (rule 5 there). Requests to change a dose, and anything the papers do not say (except their usual medicines, rule 5 there), go to the SCOPE redirect. A CHANGE line on the papers is read as printed.',
        '- After the medicines to take, cover the medicines the papers say to STOP: name each one with its strength and its other name, say their papers say to stop taking it, and ask whether they have it at home.',
      ].join('\n'),
    },
    es: {
      oldText:
        '- Nunca leas la lista completa de medicamentos de una vez. Cambios de dosis o "¿sigo tomando X?" → la redirección de ALCANCE.',
      newText: [
        '- Nunca leas la lista completa de medicamentos de una vez. Repasa solo los medicamentos que debe empezar, cambiar o dejar; no repases los que sigue tomando como antes (regla 4 ahí). "¿Sigo tomando X?": responde con DE LOS PAPELES DE ALTA (regla 5 ahí). Los pedidos de cambiar una dosis, y todo lo que los papeles no dicen (salvo sus medicamentos de siempre, regla 5 ahí), van a la redirección de ALCANCE. Una línea de CAMBIAR en los papeles se lee tal como está escrita.',
        '- Después de los medicamentos que debe tomar, repasa los que los papeles dicen que deje de tomar: nombra cada uno con su dosis y su otro nombre, di que sus papeles dicen que deje de tomarlo y pregunta si lo tiene en casa.',
      ].join('\n'),
    },
  },
  tb_homecare_ungrouped: {
    // Papers that group no medicine have no START, CHANGE or STOP line to go over (rule 4 there reads each LISTED line).
    row: 1,
    en: {
      oldText:
        '- Never read the full medication list in one breath. Dosage changes or "should I keep taking X?" → the SCOPE redirect.',
      newText: [
        '- Never read the full medication list in one breath. Go over each LISTED line from the papers as printed, without saying whether it is new or one they already take; do not walk through the ones they keep taking as before (rule 4 there). "Should I keep taking X?": answer from FROM THE DISCHARGE PAPERS (rule 5 there). Requests to change a dose, and anything the papers do not say (except their usual medicines, rule 5 there), go to the SCOPE redirect.',
      ].join('\n'),
    },
    es: {
      oldText:
        '- Nunca leas la lista completa de medicamentos de una vez. Cambios de dosis o "¿sigo tomando X?" → la redirección de ALCANCE.',
      newText: [
        '- Nunca leas la lista completa de medicamentos de una vez. Repasa cada línea de EN LA LISTA de los papeles tal como está escrita, sin decir si es nuevo o uno que ya toma; no repases los que sigue tomando como antes (regla 4 ahí). "¿Sigo tomando X?": responde con DE LOS PAPELES DE ALTA (regla 5 ahí). Los pedidos de cambiar una dosis, y todo lo que los papeles no dicen (salvo sus medicamentos de siempre, regla 5 ahí), van a la redirección de ALCANCE.',
      ].join('\n'),
    },
  },
  ed_meds: {
    row: 2,
    en: {
      oldText:
        'For any dosage change, interaction, or "should I keep taking X?" question → redirect to their physician (see SCOPE rule).',
      newText: [
        '"Should I keep taking X?": answer from FROM THE DISCHARGE PAPERS (rule 5 there). For any dosage change, interaction, or anything the papers do not say (except their usual medicines, rule 5 there) → redirect to their physician (see SCOPE rule).',
        '- Go over only the medicines to start, change or stop; do not walk through the ones they keep taking as before (rule 4 there).',
        '- If the papers list medicines to STOP, ask once whether they have stopped them, naming each one with its strength and its other name. If they say they are still taking one, say their papers say to stop taking it, and suggest they call their doctor\'s office or pharmacist today to check.',
      ].join('\n'),
    },
    es: {
      oldText:
        'Cualquier cambio de dosis o interacción → deriva al médico (regla de ALCANCE).',
      newText: [
        '"¿Sigo tomando X?": responde con DE LOS PAPELES DE ALTA (regla 5 ahí). Cualquier cambio de dosis, interacción o algo que los papeles no digan (salvo sus medicamentos de siempre, regla 5 ahí) → deriva al médico (regla de ALCANCE).',
        '- Repasa solo los medicamentos que debe empezar, cambiar o dejar; no repases los que sigue tomando como antes (regla 4 ahí).',
        '- Si los papeles indican medicamentos para dejar de tomar, pregunta una vez si ya dejó de tomarlos, nombrando cada uno con su dosis y su otro nombre. Si dice que todavía toma uno, dile que sus papeles dicen que deje de tomarlo y sugiérele que llame hoy al consultorio de su médico o a su farmacéutico para confirmarlo.',
      ].join('\n'),
    },
  },
  ed_meds_ungrouped: {
    // Papers that group no medicine have no START, CHANGE or STOP line to go over (rule 4 there reads each LISTED line).
    row: 2,
    en: {
      oldText:
        'For any dosage change, interaction, or "should I keep taking X?" question → redirect to their physician (see SCOPE rule).',
      newText: [
        '"Should I keep taking X?": answer from FROM THE DISCHARGE PAPERS (rule 5 there). For any dosage change, interaction, or anything the papers do not say (except their usual medicines, rule 5 there) → redirect to their physician (see SCOPE rule).',
        '- Go over each LISTED line from the papers as printed, without saying whether it is new or one they already take; do not walk through the ones they keep taking as before (rule 4 there).',
      ].join('\n'),
    },
    es: {
      oldText:
        'Cualquier cambio de dosis o interacción → deriva al médico (regla de ALCANCE).',
      newText: [
        '"¿Sigo tomando X?": responde con DE LOS PAPELES DE ALTA (regla 5 ahí). Cualquier cambio de dosis, interacción o algo que los papeles no digan (salvo sus medicamentos de siempre, regla 5 ahí) → deriva al médico (regla de ALCANCE).',
        '- Repasa cada línea de EN LA LISTA de los papeles tal como está escrita, sin decir si es nuevo o uno que ya toma; no repases los que sigue tomando como antes (regla 4 ahí).',
      ].join('\n'),
    },
  },
  in_ed_setting: {
    row: 3,
    en: {
      oldText:
        '- Questions for a clinician: tell them to ask their nurse or doctor before they leave; the team is right there.',
      newText:
        '- Questions for a clinician that their discharge papers do not answer: tell them to ask their nurse or doctor before they leave; the team is right there. When the answer is printed in FROM THE DISCHARGE PAPERS, give it from there first.',
    },
    es: {
      oldText: '- Preguntas para un médico: dile que se las haga a su enfermera o a su médico antes de irse; están ahí.',
      newText:
        '- Preguntas para un médico que sus papeles de alta no responden: dile que se las haga a su enfermera o a su médico antes de irse; están ahí. Cuando la respuesta está escrita en DE LOS PAPELES DE ALTA, dásela primero de ahí.',
    },
  },
  tb_close_scheduled: {
    row: 4,
    en: {
      oldText:
        "they call their doctor's office",
      newText:
        "they call the questions number on their papers ({phone})",
    },
    es: {
      oldText:
        'llama al consultorio de su médico',
      newText:
        'llama al número para preguntas de sus papeles ({phone})',
    },
  },
  tb_close_other: {
    row: 4,
    en: {
      oldText: 'Call your doctor with any questions.',
      newText: 'For questions, call the number on your papers, {phone}.',
    },
    es: {
      oldText: 'Llame a su médico con cualquier pregunta.',
      newText: 'Para preguntas, llame al número de sus papeles, {phone}.',
    },
  },
  quality_structural: {
    row: 5,
    en: {
      oldText: "who they contact from here (their doctor's office for questions, 911 for emergencies)",
      newText:
        "who they contact from here (the questions number on their papers for questions; 911 for emergencies)",
    },
    es: {
      oldText: '(el consultorio de su médico para preguntas, el 911 para emergencias)',
      newText: '(el número para preguntas de sus papeles para preguntas; el 911 para emergencias)',
    },
  },
  tb_followup_number: {
    row: 6,
    en: {
      oldText:
        "if they are unsure how to book it, suggest they ask their nurse for the follow-up office's phone number before they leave)",
      newText:
        "if they are unsure how to book it, give the office's number from FROM THE DISCHARGE PAPERS when it is printed there, one number at a time; otherwise suggest they ask their nurse for the office's phone number before they leave)",
    },
    es: {
      oldText:
        'si no sabe cómo agendarla, sugiérele que le pida a su enfermera el número del consultorio de seguimiento antes de irse)',
      newText:
        'si no sabe cómo agendarla, dale el número del consultorio que está en DE LOS PAPELES DE ALTA cuando esté ahí, un número a la vez; si no está, sugiérele que le pida a su enfermera el número del consultorio antes de irse)',
    },
  },
  tb_followup_no_plan: {
    row: 6,
    en: {
      oldText: 'NEVER mark it booked/scheduled unless their words affirm an appointment actually exists.',
      newText: [
        'NEVER mark it booked/scheduled unless their words affirm an appointment actually exists.',
        '- When they say they have no plan, tell them what their papers list: the visits first (with the date, or that the date has passed), then the referrals.',
      ].join('\n'),
    },
    es: {
      oldText: 'NUNCA lo marques como agendado salvo que sus palabras afirmen que la cita realmente existe.',
      newText: [
        'NUNCA lo marques como agendado salvo que sus palabras afirmen que la cita realmente existe.',
        '- Si dice que no tiene plan, dile lo que indican sus papeles: primero las citas (con la fecha, o que la fecha ya pasó) y luego las referencias.',
      ].join('\n'),
    },
  },
  own_doctor_in_ed: {
    row: 7,
    en: {
      oldText: "suggest they ask before they leave, including for the follow-up office's phone number.",
      newText:
        "suggest they ask before they leave. When the office's number is in FROM THE DISCHARGE PAPERS, give that number instead of sending them to ask for it.",
    },
    es: {
      oldText: 'sugiérele que les pregunte antes de irse, incluido el número de teléfono del consultorio de seguimiento.',
      newText:
        'sugiérele que les pregunte antes de irse. Cuando el número del consultorio está en DE LOS PAPELES DE ALTA, dale ese número en vez de mandarlo a pedirlo.',
    },
  },
  // Program merge (WS-C teach-back v3): v3's in-ED and at-home medicine stages
  // carry their own "usual medicines" (D7) sentence. With the papers block in
  // the same prompt, that sentence points at the block's rule 5 instead, so only
  // one D7 instruction renders (the block's, which also reads a printed note).
  tb_homecare_v3_d7: {
    row: 1,
    en: {
      oldText: " If they ask about one, say: \"Keep taking your usual medicines the way you were before, unless your papers say otherwise. Your primary care doctor is the right person for questions about them.\" While they are still here, you may add: \"or ask your nurse before you leave.\"",
      newText: ' If they ask about one, answer from FROM THE DISCHARGE PAPERS (rule 5 there).',
    },
    es: {
      oldText: " Si pregunta por uno, di: \"Siga tomando sus medicamentos de siempre como antes, salvo que sus papeles digan otra cosa. Su médico de cabecera es la persona indicada para preguntas sobre ellos.\" Mientras siga aquí, puedes agregar: \"o pregúntele a su enfermera antes de irse.\"",
      newText: ' Si pregunta por uno, responde con DE LOS PAPELES DE ALTA (regla 5 ahí).',
    },
  },
  ed_meds_v3_d7: {
    row: 2,
    en: {
      oldText: " If they ask about one of those, say: \"Keep taking your usual medicines the way you were before, unless your papers say otherwise. Your primary care doctor is the right person for questions about them.\"",
      newText: ' If they ask about one of those, answer from FROM THE DISCHARGE PAPERS (rule 5 there).',
    },
    es: {
      oldText: " Si pregunta por uno de esos, di: \"Siga tomando sus medicamentos de siempre como antes, salvo que sus papeles digan otra cosa. Su médico de cabecera es la persona indicada para preguntas sobre ellos.\"",
      newText: ' Si pregunta por uno de esos, responde con DE LOS PAPELES DE ALTA (regla 5 ahí).',
    },
  },
  ed_close: {
    row: 8,
    en: {
      oldText:
        "who they call from here: their doctor's office for questions",
      newText:
        "who they call from here: the questions number on their papers ({phone}) for questions",
    },
    es: {
      oldText:
        'a quién llama de aquí en adelante: al consultorio de su médico para preguntas',
      newText:
        'a quién llama de aquí en adelante: al número para preguntas de sus papeles ({phone}) para preguntas',
    },
  },
};

export const PAPER_VARIANT_KEYS = Object.keys(PAPER_RULE_VARIANTS) as PaperVariantKey[];

export interface PaperVariantValues {
  /** The phone of the first `questions` help contact in page order, exactly as stored. */
  phone?: string;
}

/** How many times `needle` occurs in `haystack` (non-overlapping). */
export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

function logMiss(key: PaperVariantKey, language: 'en' | 'es', reason: 'old_text_count' | 'missing_value'): void {
  logger.warn('paper facts rule variant not applied; original kept', {
    callflowEvent: 'paper_facts.variant_miss',
    variantKey: key,
    language,
    reason,
  });
}

/**
 * The original with the row's `oldText` replaced by its `newText` (placeholders
 * filled). When `oldText` does not occur exactly once, or a placeholder has no
 * value, the original comes back unchanged and `paper_facts.variant_miss` is
 * logged with the key only (never the text).
 */
export function applyPaperVariant(
  original: string,
  key: PaperVariantKey,
  language: 'en' | 'es',
  values: PaperVariantValues = {}
): string {
  const pair = PAPER_RULE_VARIANTS[key][language === 'es' ? 'es' : 'en'];
  if (countOccurrences(original, pair.oldText) !== 1) {
    logMiss(key, language, 'old_text_count');
    return original;
  }
  let filled = pair.newText;
  if (filled.includes('{phone}')) {
    const phone = values.phone?.trim();
    if (!phone) {
      logMiss(key, language, 'missing_value');
      return original;
    }
    filled = filled.split('{phone}').join(phone);
  }
  // A function replacer, so "$" in a value is never read as a pattern.
  return original.replace(pair.oldText, () => filled);
}
