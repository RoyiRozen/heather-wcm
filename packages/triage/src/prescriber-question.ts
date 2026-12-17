/**
 * Prescriber questions, routed rather than delegated (CTP #3 Block 4.3, 2026-09-01).
 *
 * Jeanette's Aug 21 call ended with Heather saying "the main next step is to
 * get dose guidance from your cardiology team today" — to a patient who had
 * just said, in the same call, that she was confused and overwhelmed and that
 * nobody had called her back about the dose change.
 *
 * That sentence fails the standing test in the plan: does this ask the patient
 * to do something, or do something for them? It asks. Worse, it asks the
 * hardest thing in the system — reaching a specialist by phone — of the person
 * least able to do it.
 *
 * So the dose question becomes a care-team item with the patient's own words
 * attached, and Heather's line changes from an instruction to a commitment:
 * "your care team will get the dose question to your cardiologist."
 *
 * The other half is a hard prohibition. Heather never says take, hold, or
 * restart — not even when the answer looks obvious. She records what the
 * patient believes and hands it on; the prescriber decides.
 *
 * Pure — the caller raises the item.
 */

export const PRESCRIBER_QUESTION_ITEM_TYPE = 'prescriber_question';

export interface PrescriberQuestionInput {
  medicationName: string;
  /** What the patient believes they were told, verbatim. */
  patientUnderstanding: string;
  /** Why this is open: a hold, a dose change, or plain uncertainty. */
  reason: 'clinician_told_to_hold' | 'dose_changed' | 'patient_unsure';
}

/**
 * The item text a care manager reads. It leads with the ask, names the
 * medicine, and quotes the patient — because the quote is what tells the
 * prescriber whether the patient has it right.
 */
export function buildPrescriberQuestionItem(input: PrescriberQuestionInput): string {
  const reasonText =
    input.reason === 'clinician_told_to_hold'
      ? 'is being held on a clinician instruction'
      : input.reason === 'dose_changed'
        ? 'had a dose change'
        : 'is unclear to the patient';
  return `Dose question for the prescriber: ${input.medicationName} ${reasonText}. Patient's understanding: "${input.patientUnderstanding.trim().slice(0, 300)}" — needs the prescriber's answer, then confirm back to the patient.`;
}

/**
 * What Heather says. A commitment, not an instruction — and it explicitly
 * tells the patient what to do meanwhile, so "wait" does not read as "stop".
 */
export function buildPrescriberQuestionPatientLine(language: 'en' | 'es' = 'en'): string {
  if (language === 'es') {
    return 'Su equipo de atención le hará llegar la pregunta de la dosis a su cardiólogo. Hasta que le respondan, siga las indicaciones que le dieron al salir del hospital.';
  }
  return 'Your care team will get the dose question to your cardiologist. Until you hear back, follow the instructions you were given at discharge.';
}

/** Asked on the NEXT call, so the loop closes rather than quietly expiring. */
export function buildPrescriberQuestionFollowUp(
  medicationName: string,
  language: 'en' | 'es' = 'en'
): string {
  return language === 'es'
    ? `La última vez quedó pendiente la pregunta de la dosis de ${medicationName}. ¿Ya le respondieron?`
    : `Last time there was an open dose question about ${medicationName}. Have you heard back?`;
}

/**
 * Phrases that hand the work back to the patient. Heather may not say any of
 * them about a prescriber question. Pinned by test against the prompt block
 * and the patient line.
 */
export const FORBIDDEN_PATIENT_BURDEN_PHRASES = [
  'call your cardiologist',
  'call your doctor',
  'get dose guidance',
  'reach out to your cardiology',
  'contact your cardiologist',
  'you should call',
] as const;

/**
 * Phrases that would make Heather the prescriber. Forbidden regardless of how
 * obvious the answer seems — she is not the one who decides a dose.
 */
export const FORBIDDEN_DOSING_DIRECTIVES = [
  'you should take',
  'you should hold',
  'you should stop',
  'you should restart',
  'start taking',
  'stop taking',
] as const;

export type PrescriberQuestionStatus = 'open' | 'sent_to_prescriber' | 'closed';

export interface PrescriberQuestionClose {
  status: PrescriberQuestionStatus;
  closedBy: 'care_team' | 'clinician' | null;
}

/**
 * The item closes when the patient confirms they got an answer, or a clinician
 * closes it. It never closes because time passed — an expired dose question is
 * still an open dose question.
 */
export function resolvePrescriberQuestionClose(input: {
  patientConfirmedAnswer: boolean;
  clinicianClosed: boolean;
}): PrescriberQuestionClose {
  if (input.clinicianClosed) return { status: 'closed', closedBy: 'clinician' };
  if (input.patientConfirmedAnswer) return { status: 'closed', closedBy: 'care_team' };
  return { status: 'open', closedBy: null };
}

/** Prompt block (flag ON only — same flag as the reasoner). */
export function buildPrescriberQuestionBlock(language: 'en' | 'es' = 'en'): string {
  if (language === 'es') {
    return [
      '=== PREGUNTAS DE DOSIS ===',
      `- Si un medicamento está en pausa o cambió y falta la respuesta del médico, diga: "${buildPrescriberQuestionPatientLine('es')}"`,
      '- NUNCA le diga al paciente que llame él mismo al cardiólogo ni que consiga la indicación por su cuenta. El equipo de atención se encarga.',
      '- NUNCA diga qué tomar, qué suspender ni qué reiniciar, aunque parezca evidente. Usted registra lo que el paciente entiende; quien receta decide.',
    ].join('\n');
  }
  return [
    '=== DOSE QUESTIONS ===',
    `- When a medicine is held or changed and the clinician's answer is missing, say: "${buildPrescriberQuestionPatientLine('en')}"`,
    '- NEVER tell the patient to call their cardiologist, get dose guidance, or chase the answer themselves. That is the hardest thing in the system to do and the care team owns it.',
    '- NEVER say what to take, hold, stop, or restart — not even when the answer seems obvious. You record what the patient understands; the prescriber decides.',
  ].join('\n');
}
