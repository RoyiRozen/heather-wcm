/**
 * ED cadence orchestration — needs assessment + decision record (Block 27),
 * acting on the decision inside the envelope (Block 28).
 *
 *   runEdNeedsAssessment({ transcriptId })         after every ED contact
 *   runEdNeedsAssessmentAtEnrollment({ patientId })  at enrollment
 *
 * Both persist the day's needs (patient_needs, replaced per patient/day/source)
 * and then ALWAYS write a cadence_decisions row — contact or none-until-anchor.
 * A silent skip is a bug; an explicit none-decision is data.
 *
 * ED-only: patients on the ED discharge route (conditionRoute 'general' with an
 * edDiagnosis). HF patients are untouched.
 */
import { createLogger } from '../../common/src/logger';
import { patientRepository } from '../../storage/src/repositories/patient-repository';
import { transcriptRepository } from '../../storage/src/repositories/transcript-repository';
import { patientNeedsRepository, cadenceDecisionRepository } from '../../storage/src/repositories/patient-needs-repository';
import { patientProtocolRepository } from '../../storage/src/repositories/patient-protocol-repository';
import { protocolTemplateRepository } from '../../storage/src/repositories/protocol-template-repository';
import { localDayKey } from '../../storage/src/lib/local-time';
import { assessNeedsFromTranscript, type TranscriptTurn } from '../../triage/src/needs-assessment';
import { readContactTimingPrefs } from './scheduling-preferences';
import { decideNextTouchpoint, type CadenceDecisionOutput, type OpenNeedInput } from './ed-cadence-decision';
import { isOutreachOnHold } from '../../storage/src/lib/outreach-hold';
import { ED_ENVELOPE, ED_COMPREHENSION_ENVELOPE,
  ED_TRANSITIONS_ENVELOPE } from '../../triage/src/cadence-evidence';

const logger = createLogger('ed-cadence-scheduler');

export function isEdCadencePatient(patient: { edDiagnosis?: string | null; conditionRoute?: string | null } | null | undefined): boolean {
  return !!patient && !!patient.edDiagnosis && (patient.conditionRoute ?? 'general') !== 'hf';
}

async function resolveAnchorStart(patientId: string): Promise<{ anchorStart: Date; protocolId: string | null; timeZone: string; presetKey: string | null }> {
  const protocols = await patientProtocolRepository.findActiveByPatientId(patientId).catch(() => []);
  const protocol = protocols[0];
  const timeZone = protocol ? await patientProtocolRepository.resolveSchedulingTimeZone(protocol.id).catch(() => 'America/New_York') : 'America/New_York';
  const anchorStart = protocol ? new Date((protocol as any).startDate ?? (protocol as any).createdAt ?? Date.now()) : new Date();
  const template = protocol?.templateId
    ? await protocolTemplateRepository.findById(protocol.templateId).catch(() => null)
    : null;
  return { anchorStart, protocolId: protocol?.id ?? null, timeZone, presetKey: template?.presetKey ?? null };
}

/**
 * ED transitions: the open follow-up requirements, as logistical needs. Loaded
 * through a dynamic import so `packages/scheduler` keeps no static edge to
 * `apps/api`; returns [] when the flag is off or the module is unavailable.
 */
async function loadOpenRequirementNeeds(
  patientId: string
): Promise<
  Array<{
    type: 'logistical';
    status: 'open';
    summary: string;
    evidence: Record<string, unknown> | null;
    timeSensitivity: {
      whenHelps: string;
      why: string;
      optimalWithinHours: number;
      decayHours: number;
      evidenceTag: string;
    } | null;
  }>
> {
  try {
    const mod = await import('../../../apps/api/src/lib/ed-transitions-post-call');
    return await mod.getOpenRequirementNeeds(patientId);
  } catch (error) {
    logger.warn('Could not load open follow-up requirement needs', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

async function persistDecision(params: {
  patientId: string;
  protocolId: string | null;
  decision: CadenceDecisionOutput;
  inputs: Record<string, unknown>;
  source: string;
}): Promise<void> {
  await cadenceDecisionRepository.record({
    patientId: params.patientId,
    patientProtocolId: params.protocolId,
    inputs: params.inputs,
    decision: {
      kind: params.decision.kind,
      at: params.decision.at?.toISOString() ?? null,
      channel: params.decision.channel ?? null,
      agenda: params.decision.agenda,
      needIds: params.decision.needIds,
      nextAnchor: params.decision.nextAnchor ? { ...params.decision.nextAnchor, at: params.decision.nextAnchor.at.toISOString() } : null,
    },
    reasoning: params.decision.reasoning,
    evidenceTags: params.decision.evidenceTags,
    envelopeChecks: params.decision.envelopeChecks,
    source: params.source,
  });
  logger.info('Cadence decision recorded', {
    callflowEvent: 'cadence.decision.recorded',
    patientId: params.patientId,
    kind: params.decision.kind,
    at: params.decision.at?.toISOString(),
    foldedIntoAnchor: params.decision.envelopeChecks.foldedIntoAnchor,
    beyondWindow: params.decision.envelopeChecks.beyondWindowFlag,
  });
}

/**
 * Block 28: act on a 'contact' decision — ONE PRN touchpoint through the
 * existing daily-cap chokepoint (addTouchpointToProtocol). Never for anchors,
 * never past Day 7 (the engine already refuses), never while outreach is held.
 */
async function actOnDecision(patientId: string, protocolId: string | null, decision: CadenceDecisionOutput): Promise<{ scheduled: boolean; reason?: string }> {
  if (decision.kind !== 'contact' || !decision.at || !protocolId) return { scheduled: false, reason: 'no_contact_decision' };
  if (await isOutreachOnHold().catch(() => false)) return { scheduled: false, reason: 'outreach_hold' };
  try {
    await patientProtocolRepository.addTouchpointToProtocol(protocolId, {
      scheduledAt: decision.at,
      channel: decision.channel ?? 'call',
      purpose: 'ed_prn_followup',
      callVariant: 'ed_prn',
      promptOverride: `PRN follow-up (ED cadence reasoner). Open needs to address, in this order: ${decision.agenda.join('; ')}. Keep it short; this is not the scheduled check-in.`,
    });
    return { scheduled: true };
  } catch (error) {
    logger.warn('PRN touchpoint not scheduled (cap or repository refused)', { patientId, protocolId, error: error instanceof Error ? error.message : String(error) });
    return { scheduled: false, reason: 'repository_refused' };
  }
}

/**
 * ONE envelope selection, used by both assessment entry points.
 *
 * The policy a patient is evaluated under follows the preset they were
 * ENROLLED on, so an existing participant keeps the envelope they started with
 * and is never silently moved onto a revised cadence. Preset 8 carries the
 * 2026-09-21 revision (a Day-1 anchor only a CALL can satisfy); everything
 * else resolves exactly as before.
 */
export function envelopeForPreset(presetKey: string | null | undefined) {
  if (presetKey === 'ed_comprehension_7day') return ED_COMPREHENSION_ENVELOPE;
  if (presetKey === 'ed_transitions_7day') return ED_TRANSITIONS_ENVELOPE;
  return ED_ENVELOPE;
}

export async function runEdNeedsAssessment(params: { transcriptId: string; now?: Date; deps?: { decide?: typeof decideNextTouchpoint } }): Promise<{ needs: number; decision: CadenceDecisionOutput['kind'] } | null> {
  const transcript = await transcriptRepository.findById(params.transcriptId);
  if (!transcript?.patientId) return null;
  const patient = await patientRepository.findById(transcript.patientId);
  if (!isEdCadencePatient(patient)) return null;
  const now = params.now ?? new Date();
  const { anchorStart, protocolId, timeZone, presetKey } = await resolveAnchorStart(patient!.id);
  const turns = (Array.isArray(transcript.messages) ? transcript.messages : []) as TranscriptTurn[];
  const assessed = assessNeedsFromTranscript(turns, { edDiagnosis: patient!.edDiagnosis });
  // ED transitions (FEATURE_ED_TRANSITIONS, dark by default): an unbooked
  // discharge follow-up requirement IS a logistical need, and the reasoner
  // already knows how to weigh one. Loaded lazily so the scheduler package
  // keeps no static dependency on apps/api, and never fatal.
  // No flag check here on purpose: `getOpenRequirementNeeds` returns [] with
  // FEATURE_ED_TRANSITIONS off, so the flag-off path adds no requirement rows.
  const requirementNeeds = await loadOpenRequirementNeeds(patient!.id);
  const dayKey = localDayKey(now, timeZone);
  const rows = await patientNeedsRepository.replaceForDay(patient!.id, dayKey, 'post_call', [
    ...assessed.map((n) => ({
      transcriptId: params.transcriptId,
      needType: n.type,
      status: n.status,
      summary: n.summary,
      evidence: n.evidence ? { ...n.evidence, transcriptId: params.transcriptId } : null,
      timeSensitivity: n.timeSensitivity,
      assessedAt: now,
    })),
    ...requirementNeeds.map((n) => ({
      transcriptId: params.transcriptId,
      needType: n.type,
      status: n.status,
      summary: n.summary,
      evidence: n.evidence ? { ...n.evidence, transcriptId: params.transcriptId } : null,
      // The requirement's own due date decides this (see
      // `requirementTimeSensitivity`); writing null here made every unbooked
      // requirement read as untimed to the reasoner, so an overdue booking
      // ranked the same as one due next week.
      timeSensitivity: n.timeSensitivity ?? null,
      assessedAt: now,
    })),
  ] as any);
  const open = await patientNeedsRepository.listOpenForPatient(patient!.id);
  const openNeeds: OpenNeedInput[] = open.map((r) => ({
    id: r.id, type: r.needType as any, summary: r.summary, hasEvidence: !!r.evidence,
    optimalWithinHours: (r.timeSensitivity as any)?.optimalWithinHours, evidenceTag: (r.timeSensitivity as any)?.evidenceTag, assessedAt: new Date(r.assessedAt),
  }));
  const prefs = readContactTimingPrefs(patient!.caseContext ?? null);
  const decide = params.deps?.decide ?? decideNextTouchpoint;
  const decision = decide({
    patientId: patient!.id, anchorStart, now, timeZone,
    onAntibiotics: patient!.edDiagnosis === 'infection_antibiotics',
    openNeeds, contactHistory: [], preferences: prefs,
    envelope: envelopeForPreset(presetKey),
  });
  await persistDecision({ patientId: patient!.id, protocolId, decision, source: 'reasoner', inputs: { openNeeds: openNeeds.map((n) => ({ id: n.id, type: n.type, summary: n.summary })), transcriptId: params.transcriptId, dayKey, preferences: prefs } });
  await actOnDecision(patient!.id, protocolId, decision);
  return { needs: rows.length, decision: decision.kind };
}

export async function runEdNeedsAssessmentAtEnrollment(params: { patientId: string; appointmentStatus?: 'booked' | 'needs_booking' | 'barrier' | null; now?: Date }): Promise<void> {
  const patient = await patientRepository.findById(params.patientId);
  if (!isEdCadencePatient(patient)) return;
  const now = params.now ?? new Date();
  const { anchorStart, protocolId, timeZone, presetKey } = await resolveAnchorStart(params.patientId);
  const assessed = assessNeedsFromTranscript([], { edDiagnosis: patient!.edDiagnosis, appointmentStatus: params.appointmentStatus ?? null });
  const dayKey = localDayKey(now, timeZone);
  await patientNeedsRepository.replaceForDay(params.patientId, dayKey, 'enrollment', assessed.map((n) => ({
    needType: n.type, status: n.status, summary: n.summary, evidence: null, timeSensitivity: n.timeSensitivity, assessedAt: now,
  })));
  const open = await patientNeedsRepository.listOpenForPatient(params.patientId);
  const decision = decideNextTouchpoint({
    patientId: params.patientId, anchorStart, now, timeZone,
    onAntibiotics: patient!.edDiagnosis === 'infection_antibiotics',
    openNeeds: open.map((r) => ({ id: r.id, type: r.needType as any, summary: r.summary, hasEvidence: !!r.evidence, assessedAt: new Date(r.assessedAt) })),
    contactHistory: [], preferences: readContactTimingPrefs(patient!.caseContext ?? null),
    envelope: envelopeForPreset(presetKey),
  });
  await persistDecision({ patientId: params.patientId, protocolId, decision, source: 'reasoner', inputs: { openNeeds: open.length, dayKey, enrollment: true } });
}
