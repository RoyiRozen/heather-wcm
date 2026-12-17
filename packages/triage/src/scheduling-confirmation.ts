export const PATIENT_CONFIRMED_CALLBACK_RULE_EN =
  'Set patientConfirmed=true whenever the patient asked for or agreed to the timing. Examples: "call me back in 20 minutes" and "yes, tomorrow works" are true. Only set false when you proposed a time and the patient has not agreed yet.';

export const PATIENT_CONFIRMED_CALLBACK_RULE_ES =
  'Pon patientConfirmed=true siempre que el paciente haya pedido o aceptado el horario. Ejemplos: "llameme en 20 minutos" y "si, manana funciona" son true. Solo pon false cuando tu propusiste una hora y el paciente aun no ha aceptado.';

export function getPatientConfirmedCallbackRule(language: 'en' | 'es'): string {
  return language === 'es'
    ? PATIENT_CONFIRMED_CALLBACK_RULE_ES
    : PATIENT_CONFIRMED_CALLBACK_RULE_EN;
}
