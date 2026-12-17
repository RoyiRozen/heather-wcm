/**
 * Voice framing when the person on the line is the patient's caregiver
 * (Block 11, 2026-08-18).
 *
 * When escalation_targets.is_primary_contact designates a caregiver, the dial
 * chokepoint (packages/storage/src/lib/outbound-dial-target.ts) calls THAT
 * person. Everything Heather says must then be framed for them: address them
 * by name, ask every protocol question in the third person by relationship
 * ("How is your grandmother doing today? Did she weigh herself?"), keep the
 * consent language honest, and mark answers as caregiver-reported.
 *
 * Two variants, because the phone path renders a PRE-identity prompt:
 *  - identityVerified=false: NO patient PHI. Names the caregiver and the
 *    relationship word only, and tells Heather how to run the WCM identity gate
 *    with a caregiver: ask THEM for the patient's full name and date of birth.
 *    verify_patient_identity is unchanged — the standard is the same as today
 *    (whoever answers must state the patient's name + DOB); we simply expect the
 *    answerer to be the caregiver.
 *  - identityVerified=true: adds the patient's first name and the full framing.
 *
 * Consent: the enrolling clinician attested (toggle + primaryContactConsentAt)
 * that the patient agreed Heather may discuss their care with this person, so
 * the CC-7 permission question is NOT re-asked. Heather still says out loud who
 * listed them and why she is calling them, so nothing is implied that was not
 * agreed. If the caregiver says the patient did NOT agree, or asks not to be
 * called, Heather stops and routes that to the care team.
 */
import type { CaregiverRelationship } from '../../../../packages/storage/src/lib/outbound-dial-target';

export type CaregiverPrimaryContext = {
  name: string | null;
  relationshipToPatient: CaregiverRelationship | null;
  relationshipDetail?: string | null;
  patientFirstName?: string | null;
  /** Grammatical hints for third-person framing; derived when not given. */
  patientPronoun?: 'she' | 'he' | 'they';
  consentRecordedAt?: Date | null;
};

const RELATIONSHIP_WORD: Record<CaregiverRelationship, { en: string; es: string }> = {
  spouse: { en: 'spouse', es: 'esposo/a' },
  child: { en: 'parent', es: 'madre/padre' },
  grandchild: { en: 'grandparent', es: 'abuelo/a' },
  aide: { en: 'the person you care for', es: 'la persona que usted cuida' },
  friend: { en: 'friend', es: 'amigo/a' },
  other: { en: 'the patient', es: 'el/la paciente' },
};

/**
 * How the caregiver refers to the PATIENT: for a grandchild caregiver the
 * patient is "your grandparent"; we cannot know grandmother vs grandfather from
 * the relationship code alone, so the block tells Heather to use whatever term
 * the caregiver uses first and stick to it.
 */
export function patientTermForCaregiver(rel: CaregiverRelationship | null, language: 'en' | 'es'): string {
  if (!rel) return language === 'es' ? 'el/la paciente' : 'the patient';
  return RELATIONSHIP_WORD[rel][language];
}

export function buildCaregiverPrimaryBlock(
  language: 'en' | 'es',
  ctx: CaregiverPrimaryContext,
  options: { identityVerified: boolean }
): string {
  const name = ctx.name?.trim() || (language === 'es' ? 'el/la cuidador/a' : 'the caregiver');
  const term = patientTermForCaregiver(ctx.relationshipToPatient, language);
  const first = ctx.patientFirstName?.trim();
  const pronoun = ctx.patientPronoun ?? 'they';
  const pronounEs = pronoun === 'she' ? 'ella' : pronoun === 'he' ? 'él' : 'él/ella';

  if (!options.identityVerified) {
    return language === 'es'
      ? [
          '=== CONTACTO PRINCIPAL: CUIDADOR/A (ANTES DE VERIFICAR IDENTIDAD) ===',
          `- Esta llamada es a ${name}, designado/a en la inscripción como la persona a la que Heather debe llamar en lugar del/de la paciente (${term}). El/la paciente aceptó que Heather hable de su cuidado con esta persona.`,
          `- Salude a ${name} por su nombre y diga por qué llama: "Soy Heather, la compañera de cuidado del programa. ${term.charAt(0).toUpperCase() + term.slice(1)} pidió que le llamara a usted."`,
          `- VERIFICACIÓN: pídale a ${name} el nombre completo y la fecha de nacimiento de ${term}, y llame a verify_patient_identity con eso. No diga usted ningún dato de salud antes.`,
          `- Si ${name} dice que ${term} NO aceptó, o pide que no le llamen: no comparta nada, agradezca, diga que el equipo de cuidado hará seguimiento y termine con end_conversation.`,
        ].join('\n')
      : [
          '=== PRIMARY CONTACT IS A CAREGIVER (BEFORE IDENTITY IS VERIFIED) ===',
          `- This call is to ${name}, designated at enrollment as the person Heather calls instead of the patient (${term}). The patient agreed Heather may discuss their care with this person.`,
          `- Greet ${name} by name and say why you are calling: "This is Heather, the care companion from the program. ${term.charAt(0).toUpperCase() + term.slice(1)} asked that I reach you."`,
          `- VERIFICATION: ask ${name} for ${term}'s full name and date of birth, and call verify_patient_identity with what they say. Do not state any health detail before that.`,
          `- If ${name} says ${term} did NOT agree, or asks not to be called: share nothing, thank them, say the care team will follow up, and end with end_conversation.`,
        ].join('\n');
  }

  const who = first ? `${first}` : term;
  return language === 'es'
    ? [
        '=== CONTACTO PRINCIPAL: CUIDADOR/A ===',
        `- Está hablando con ${name}, ${ctx.relationshipDetail?.trim() ? ctx.relationshipDetail.trim() : ''} — el/la cuidador/a de ${who} y su contacto principal. ${who} aceptó en la inscripción que Heather hable de su cuidado con ${name}.`,
        `- Haga TODAS las preguntas del protocolo en tercera persona, sobre ${who}: "¿Cómo está ${term} hoy?", "¿Se pesó ${pronounEs} hoy?", "¿Tomó sus medicamentos?". Use el término que ${name} use primero para ${who} (abuela, mamá, etc.) y manténgalo.`,
        `- Nunca hable como si ${name} fuera el/la paciente. Los síntomas, el peso, los medicamentos y las citas son de ${who}; ${name} los reporta.`,
        `- Registre todo como REPORTADO POR EL/LA CUIDADOR/A: en create_escalation y en send_care_team_summary empiece el patientMessage / la nota con "Reportado por ${name} (${term})". Si ${name} no sabe algo, dígalo así — no lo invente ni lo suponga.`,
        `- Emergencias: si ${name} describe una señal ROJA en ${who}, la instrucción de llamar al 9-1-1 es para ${name}, ahora, por ${who}.`,
        `- Consentimiento y límites: si ${name} pide dejar de recibir llamadas, o dice que ${who} ya no quiere que se le llame, deténgase, agradezca y pase eso al equipo de cuidado en la nota. No prometa nada que el equipo no haya acordado.`,
        `- Falta de aire: como ${name} informa por ${who}, el marcador de alto riesgo "otra persona informa en nombre del paciente" del flujo de disnea se considera PRESENTE — no pregunte.`,
      ].join('\n')
    : [
        '=== PRIMARY CONTACT IS A CAREGIVER ===',
        `- You are speaking with ${name}${ctx.relationshipDetail?.trim() ? ` (${ctx.relationshipDetail.trim()})` : ''} — ${who}'s caregiver and primary contact. ${who} agreed at enrollment that Heather may discuss their care with ${name}.`,
        `- Ask EVERY protocol question in the third person, about ${who}: "How is your ${term} doing today?", "Did ${pronoun} weigh ${pronoun === 'they' ? 'themselves' : pronoun === 'she' ? 'herself' : 'himself'} today?", "Did ${pronoun} take ${pronoun === 'they' ? 'their' : pronoun === 'she' ? 'her' : 'his'} medicines?". Use whatever term ${name} uses first for ${who} (grandmother, mom, etc.) and stick to it.`,
        `- Never speak as if ${name} were the patient. The symptoms, weight, medicines and appointments are ${who}'s; ${name} is reporting them.`,
        `- Record everything as CAREGIVER-REPORTED: in create_escalation and send_care_team_summary, start patientMessage / the note with "Reported by ${name} (${term})". If ${name} does not know something, say so plainly — never infer or assume it.`,
        `- Emergencies: if ${name} describes a RED sign in ${who}, the instruction to call 9-1-1 is for ${name} to act on, now, for ${who}.`,
        `- Consent and limits: if ${name} asks to stop being called, or says ${who} no longer wants this, stop, thank them, and hand that to the care team in the note. Do not promise anything the team has not agreed.`,
        // Block 16 (Dr. Jawad STEP 3): "someone else calling on the patient's behalf" is a high-risk profile marker — automatic here.
        `- Breathing complaints: because ${name} is reporting for ${who}, treat the dyspnea workflow's "someone else reporting on the patient's behalf" high-risk marker as PRESENT — do not ask.`,
      ].join('\n');
}

/**
 * Resolve the caregiver context for a LIVE call from the session row. The
 * session is the source of truth for who was actually dialled (set by the dial
 * chokepoint), so a Test-Lab call placed to the patient's own number with an
 * explicit override is never framed as a caregiver call even if a primary
 * contact exists on file. Returns undefined for the default (patient) case.
 */
export async function resolveCaregiverPrimaryForSession(
  sessionId: string,
  patient: { firstName?: string | null; name?: string | null; gender?: string | null } | null | undefined
): Promise<CaregiverPrimaryContext | undefined> {
  try {
    const { streamingSessionRepository } = await import(
      '../../../../packages/storage/src/repositories/streaming-session-repository'
    );
    const session = await streamingSessionRepository.findById(sessionId);
    if (!session || session.contactedRole !== 'caregiver' || !session.contactedTargetId) return undefined;
    const { escalationTargetRepository } = await import(
      '../../../../packages/storage/src/repositories/escalation-target-repository'
    );
    const target = await escalationTargetRepository.findById(session.contactedTargetId);
    if (!target) return undefined;
    const { isCaregiverRelationship } = await import(
      '../../../../packages/storage/src/lib/outbound-dial-target'
    );
    const firstName =
      patient?.firstName?.trim() || (patient?.name ? patient.name.trim().split(/\s+/)[0] : null) || null;
    // patients.gender is free text; anything not clearly f/m stays neutral 'they'.
    const sex = (patient?.gender ?? '').toString().toLowerCase();
    return {
      name: target.name ?? null,
      relationshipToPatient: isCaregiverRelationship(target.relationshipToPatient)
        ? target.relationshipToPatient
        : null,
      relationshipDetail: target.relationship ?? null,
      patientFirstName: firstName,
      patientPronoun: sex.startsWith('f') ? 'she' : sex.startsWith('m') ? 'he' : 'they',
      consentRecordedAt: target.primaryContactConsentAt ?? null,
    };
  } catch {
    return undefined;
  }
}
