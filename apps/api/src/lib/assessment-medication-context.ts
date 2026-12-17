/**
 * Assessment-phase medication prompt block (mirrors weight snapshot prompt pattern).
 */

export function buildAssessmentMedicationPromptBlock(
  medications: string[],
  language: 'en' | 'es' = 'en'
): string {
  if (medications.length === 0) {
    return language === 'es'
      ? '=== MEDICAMENTOS ACTUALES (evaluacion) ===\nNo inicie la revision de medicamentos antes de preguntar por el peso. Use este bloque solo si el paciente saca el tema de medicamentos temprano. No hay medicamentos en el expediente. Si el paciente pregunta que debe tomar, diga que no ve una lista en el expediente y ofrezca anotar lo que reporte para el equipo de cuidado.'
      : '=== CURRENT MEDICATIONS (assessment) ===\nDo not proactively start the medication review before asking about weight. Use this block only if the patient raises medications early. No medications on file. If the patient asks what they should be taking, say you do not see a list on file yet and offer to note what they report for the care team.';
  }

  const list = medications.map((m) => `- ${m}`).join('\n');

  if (language === 'es') {
    return `=== MEDICAMENTOS ACTUALES (usalo si piden recordatorio o que deben tomar; no diga que no tiene la lista) ===
Medicamentos en el expediente (${medications.length}):
${list}
No inicie la revision de medicamentos antes de preguntar por el peso; pregunte por el peso primero, salvo que el paciente saque el tema de medicamentos. Leer esta lista en voz alta es SOLO para cuando el paciente pida un recordatorio — y aun asi, haga una breve pausa entre un medicamento y otro en lugar de recitarlos de corrido. Nunca lea la lista completa sin que se la pidan como si fuera la revision de medicamentos; esa revision va de un medicamento por turno. Use log_medication_adherence cuando confirmen o nieguen haber tomado una dosis sin decir que lo esta registrando.`;
  }

  return `=== CURRENT MEDICATIONS (use when they ask for a reminder or what to take; do not say you lack their list) ===
Medications on file (${medications.length}):
${list}
Do not proactively start the medication review before asking about weight; ask about weight first unless the patient raises medications. Reading this list aloud is ONLY for when the patient asks for a reminder — and even then, pause briefly between medicines rather than reciting them in one breath. Never read the full list unprompted as the medication review; that review goes one medicine per turn. Use log_medication_adherence when they confirm or deny taking a dose without telling them you are logging.`;
}
