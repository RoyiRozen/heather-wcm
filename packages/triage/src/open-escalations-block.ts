/**
 * The block that makes resolve_escalation usable — and grounds symptom follow-up.
 *
 * Heather can only mark a concern as sorted if she knows its id, and nothing in
 * the prompt carried one. Two sections are surfaced, both id-backed:
 *  - PRACTICAL concerns (missed meds, refills, access) — a patient's own word can
 *    settle these.
 *  - Open URGENT SYMPTOMS flagged on an earlier call — so Heather follows up on
 *    the ACTUAL prior symptom by name (no hallucinating one) and, only if the
 *    patient clearly says it is better, records that with resolve_escalation.
 *
 * EMERGENCY escalations are never surfaced here and never carry an id she can
 * resolve with — the chest-pain / 911-tier page stays impossible to close by a
 * patient's word, by construction.
 */

import { createLogger } from '../../common/src/logger';
import { escalationRepository } from '../../storage/src/repositories/escalation-repository';
import { PATIENT_RESOLVABLE_PROMPT_TYPES } from './escalation-resolution';

const logger = createLogger('open-escalations-block');

/** Don't drag the model back through concerns raised months ago. */
const LOOKBACK_DAYS = 45;
const MAX_ITEMS = 5;

const lineFor = (escalation: { id: string; promptType: string; createdAt: Date | string; reason?: string | null }) => {
  const when = new Date(escalation.createdAt).toISOString().slice(0, 10);
  const detail = (escalation.reason ?? escalation.promptType).replace(/\s+/g, ' ').trim();
  return `- id=${escalation.id} | ${escalation.promptType} | raised ${when} | ${detail}`;
};

export async function buildOpenEscalationsBlock(
  patientId: string,
  language: 'en' | 'es' = 'en'
): Promise<string | undefined> {
  let open: Awaited<ReturnType<typeof escalationRepository.findByPatientId>>;
  try {
    open = await escalationRepository.findByPatientId(patientId);
  } catch (error) {
    logger.warn('Could not load open escalations for prompt', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }

  const cutoff = Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  // Still open, not an emergency (those never get a resolvable id), not already
  // claimed as sorted on an earlier call, and within the lookback.
  const active = open.filter(
    (escalation) =>
      escalation.status !== 'resolved' &&
      escalation.level !== 'emergency' &&
      !escalation.patientReportedResolvedAt &&
      new Date(escalation.createdAt).getTime() >= cutoff
  );
  const byNewest = (a: (typeof active)[number], b: (typeof active)[number]) =>
    new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();

  const practical = active
    .filter((e) => PATIENT_RESOLVABLE_PROMPT_TYPES.has(e.promptType))
    .sort(byNewest)
    .slice(0, MAX_ITEMS);
  // Urgent, non-practical = a symptom flagged on an earlier call and still open.
  const symptoms = active
    .filter((e) => e.level === 'urgent' && !PATIENT_RESOLVABLE_PROMPT_TYPES.has(e.promptType))
    .sort(byNewest)
    .slice(0, MAX_ITEMS);

  if (practical.length === 0 && symptoms.length === 0) return undefined;

  const sections: string[] = [];

  if (language === 'es') {
    if (symptoms.length > 0) {
      sections.push(
        [
          '=== SINTOMAS URGENTES ABIERTOS (marcados en una llamada anterior) ===',
          ...symptoms.map(lineFor),
          'Estos son los sintomas REALES que siguen abiertos. Cuando llegues al paso de sintomas, pregunta por cada uno POR SU NOMBRE: "La ultima vez me comento [sintomo] — ¿como esta ahora, mejor, igual o peor?"',
          'No inventes ningun sintoma que no este en esta lista, y no des por hecho que todavia lo tiene: confirma con el paciente.',
          'Solo si el paciente dice CLARAMENTE que mejoro o desaparecio, llama resolve_escalation con ese id. Si sigue igual o peor, dejalo abierto y apoyalo. No cierra nada: el equipo de cuidado lo confirma.',
        ].join('\n')
      );
    }
    if (practical.length > 0) {
      sections.push(
        [
          '=== TEMAS PRACTICOS ABIERTOS (marcados en llamadas anteriores) ===',
          ...practical.map(lineFor),
          'Como usarlos: pregunta por cada uno CUANDO llegues a ese paso del chequeo, no al principio.',
          'Si el paciente dice claramente que ya esta resuelto, llama resolve_escalation con ese id.',
          'No cierra nada: el equipo de cuidado lo confirma. No digas que quedo "cerrado".',
        ].join('\n')
      );
    }
    return sections.join('\n\n');
  }

  if (symptoms.length > 0) {
    sections.push(
      [
        '=== OPEN URGENT SYMPTOMS (flagged on an earlier call) ===',
        ...symptoms.map(lineFor),
        'These are the REAL symptoms still open. When you reach the symptom step, ask about each ONE BY NAME: "Last time you mentioned [symptom] — how is that now, better, the same, or worse?"',
        'Do NOT invent any symptom that is not on this list, and do NOT assume they still have it — confirm with the patient first.',
        'Only if the patient clearly says it got better or went away, call resolve_escalation with that id. If it is the same or worse, keep it open and support them. It does not close anything — the care team confirms.',
      ].join('\n')
    );
  }
  if (practical.length > 0) {
    sections.push(
      [
        '=== OPEN PRACTICAL CONCERNS (flagged on earlier calls) ===',
        ...practical.map(lineFor),
        'How to use these: ask about each one WHEN you reach that step of the check-in, not up front.',
        'If the patient clearly says it is sorted, call resolve_escalation with that id.',
        'It does not close anything — the care team confirms. Do not tell the patient it is "closed".',
      ].join('\n')
    );
  }
  return sections.join('\n\n');
}
