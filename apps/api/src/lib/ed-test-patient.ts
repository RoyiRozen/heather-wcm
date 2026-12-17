/**
 * ED test patients: build a fresh copy of a test patient, and "start over"
 * (ED session fix P0-7, 2026-09-28).
 *
 * "Start over" on the tester bar must never delete anything: clearing a
 * patient's history also deletes `transcript_reviews` (the clinicians' 1-5
 * ratings), escalations and runtime logs. Instead the tester gets a NEW patient
 * built from the old one — same organization, phone, language, route, ED
 * diagnosis, discharge document and medicines — while the old patient's
 * protocols are cancelled and its open escalations closed. Everything else on
 * the old patient (calls, texts, transcripts, reviews, ratings) is kept.
 *
 * The copy is made from data that was ALREADY parsed (caseContext, medication
 * rows, the discharge fields on the HF profile), not by re-running the
 * discharge parser: deterministic, instant, no model call, and Heather reads
 * the same medicine lines on the copy as on the original
 * (`buildEdDischargeContextForPatient` prefers medication rows over the text
 * list, then falls back to caseContext and the HF profile's narrative).
 *
 * `createEdTestPatientCopy` is exported for the session cohort script.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import type {
  Medication,
  NewMedication,
  NewPatient,
  Patient,
} from '../../../../packages/storage/src/schema';
import { parseCaseContext } from '../../../../packages/storage/src/lib/consumer-patient';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { medicationRepository } from '../../../../packages/storage/src/repositories/medication-repository';
import { hfPatientProfileRepository } from '../../../../packages/storage/src/repositories/hf-patient-profile-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { protocolTemplateRepository } from '../../../../packages/storage/src/repositories/protocol-template-repository';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { clinicalConcernRepository } from '../../../../packages/storage/src/repositories/clinical-concern-repository';
import {
  assignProtocolToPatient,
  cancelPatientProtocol,
  isEdPresetKey,
  type AssignProtocolActor,
} from './assign-protocol';

const logger = createLogger('ed-test-patient');

export const START_OVER_CONFIRMATION = 'START_OVER';
export const START_OVER_CANCEL_REASON = 'dev_start_over';
export const START_OVER_ESCALATION_NOTE = 'test run ended';

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const RUN_SUFFIX_RE = /\s*\(run (\d+)\)\s*$/i;

/** "Lopez (run 3)" → "Lopez". */
export function stripRunSuffix(name: string | null | undefined): string {
  return (name ?? '').replace(RUN_SUFFIX_RE, '').trim();
}

/**
 * The run number for the next copy. The original (no suffix) counts as run 1,
 * so the first copy is "(run 2)"; after that it is one more than the highest
 * run already present for the same base last name.
 */
export function nextRunNumber(
  baseLastName: string,
  siblings: Array<{ lastName: string | null }>
): number {
  let highest = 1;
  for (const sibling of siblings) {
    if (stripRunSuffix(sibling.lastName) !== baseLastName) continue;
    const match = (sibling.lastName ?? '').match(RUN_SUFFIX_RE);
    const run = match ? Number.parseInt(match[1], 10) : 1;
    if (Number.isFinite(run) && run > highest) highest = run;
  }
  return highest + 1;
}

/** "{last name} (run N)", or just "(run N)" when there is no last name. */
export function runLastName(baseLastName: string, runNumber: number): string {
  return [baseLastName, `(run ${runNumber})`].filter(Boolean).join(' ');
}

/**
 * The copy's caseContext: the source's, parsed safely, always marked as a
 * test patient and linked back to the source. Ids that point at the source's
 * own rows are dropped, and a stored discharge date moves to today like the
 * patient's `dischargeDate` column.
 */
export function buildTestCopyCaseContext(
  raw: string | null | undefined,
  opts: { sourcePatientId: string; now: Date }
): string {
  const ctx: Record<string, unknown> = { ...(parseCaseContext(raw) ?? {}) };
  delete ctx.trialCanonicalWeightLogId;
  delete ctx.trialCanonicalEscalationId;
  if (typeof ctx.dischargeDate === 'string' && ctx.dischargeDate) {
    ctx.dischargeDate = opts.now.toISOString().slice(0, 10);
  }
  ctx.testPatient = true;
  ctx.startOverOf = opts.sourcePatientId;
  return JSON.stringify(ctx);
}

/**
 * The ED arm to give a copy: the preset of the patient's most recent ED
 * protocol, whatever its status (a cancelled or completed arm is still the
 * arm). One exception: before P0-2 the enrollment banner's "Start teach-back"
 * attached `ed_followup_7day` to a teach-back-only patient. That follow-up is
 * not the arm the RA picked, so when it came AFTER an `ed_teachback_only`
 * protocol the arm is `ed_teachback_only`.
 */
export function resolveEdArmPresetKey(
  protocols: Array<{ presetKey: string | null | undefined; createdAt: Date | string | null | undefined }>
): string | null {
  const ed = protocols
    .filter((row) => isEdPresetKey(row.presetKey))
    .map((row) => ({ presetKey: row.presetKey as string, at: new Date(row.createdAt ?? 0).getTime() }))
    .sort((a, b) => b.at - a.at);
  if (ed.length === 0) return null;
  const latest = ed[0];
  if (latest.presetKey === 'ed_followup_7day') {
    const teachBackOnly = ed.find((row) => row.presetKey === 'ed_teachback_only' && row.at <= latest.at);
    if (teachBackOnly) return teachBackOnly.presetKey;
  }
  return latest.presetKey;
}

/** The medication row a copy gets: the discharge data, none of the call history. */
export function copyMedicationRow(source: Medication, patientId: string): NewMedication {
  return {
    patientId,
    medicationName: source.medicationName,
    dosage: source.dosage,
    frequency: source.frequency,
    prescribedDate: source.prescribedDate,
    isActive: true,
    rxnormCui: source.rxnormCui,
    rxnormResolvedAt: source.rxnormResolvedAt,
    dischargeHospital: source.dischargeHospital,
    prescribingPhysician: source.prescribingPhysician,
    medicationClass: source.medicationClass,
    dischargeDirective: source.dischargeDirective,
    indication: source.indication,
    indicationSource: source.indicationSource,
  };
}

// ---------------------------------------------------------------------------
// Builder (reused by the session cohort script)
// ---------------------------------------------------------------------------

export interface EdTestPatientCopy {
  patient: Patient;
  runNumber: number;
  medicationsCopied: number;
  hfProfileCopied: boolean;
}

/**
 * Create a fresh test patient from `source`: same org, phone, language,
 * route, ED diagnosis and discharge document; discharge date = now; active
 * medication rows and the HF profile (which carries the discharge narrative
 * and instructions) copied. The MRN is not copied (an MRN links EHR charts to
 * one patient). No protocol is assigned here.
 */
export async function createEdTestPatientCopy(
  source: Patient,
  opts: { now?: Date } = {}
): Promise<EdTestPatientCopy> {
  const now = opts.now ?? new Date();
  const firstName = source.firstName ?? null;
  const baseLastName = stripRunSuffix(source.lastName);

  const siblings = firstName
    ? await patientRepository.findNamesByOrganizationAndFirstName(source.organizationId ?? null, firstName)
    : [];
  const runNumber = nextRunNumber(baseLastName, siblings);

  // A baseline taken from a call belongs to that run, not to the discharge.
  const keepBaseline =
    source.baselineWeightLbs != null && source.baselineWeightSource !== 'first_self_report';

  const data: NewPatient = {
    phone: source.phone,
    phoneVerifiedAt: source.phoneVerifiedAt ?? null,
    email: source.email ?? null,
    language: source.language,
    caseContext: buildTestCopyCaseContext(source.caseContext, { sourcePatientId: source.id, now }),
    consentedAt: now,
    dischargeDate: now,
    ...(keepBaseline
      ? {
          baselineWeightLbs: source.baselineWeightLbs,
          baselineWeightAsOf: source.baselineWeightAsOf ?? null,
          baselineWeightSource: source.baselineWeightSource ?? null,
        }
      : {}),
    coordinatorPhone: source.coordinatorPhone ?? null,
    firstName,
    lastName: runLastName(baseLastName, runNumber),
    diseasePhase: source.diseasePhase ?? undefined,
    payer: source.payer ?? null,
    payerPlanLabel: source.payerPlanLabel ?? null,
    primaryDiagnosis: source.primaryDiagnosis ?? null,
    conditionRoute: source.conditionRoute ?? undefined,
    edDiagnosis: source.edDiagnosis ?? null,
    organizationId: source.organizationId ?? null,
  };
  const patient = await patientRepository.create(data);

  const medications = await medicationRepository.findByPatientId(source.id, true);
  for (const medication of medications) {
    await medicationRepository.create(copyMedicationRow(medication, patient.id));
  }

  let hfProfileCopied = false;
  const profile = await hfPatientProfileRepository.findByPatientId(source.id);
  if (profile) {
    const { patientId: _patientId, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = profile;
    await hfPatientProfileRepository.upsertForPatient(patient.id, rest);
    hfProfileCopied = true;
  }

  logger.info('Created ED test patient copy', {
    sourcePatientId: source.id,
    patientId: patient.id,
    runNumber,
    medicationsCopied: medications.length,
    hfProfileCopied,
  });

  return { patient, runNumber, medicationsCopied: medications.length, hfProfileCopied };
}

// ---------------------------------------------------------------------------
// Start over
// ---------------------------------------------------------------------------

export interface StartOverResult {
  status: number;
  body: Record<string, unknown>;
}

/** The source's ED arm and the template it was assigned from. */
async function resolveEdArm(
  patientId: string
): Promise<{ presetKey: string; templateId: string } | null> {
  const protocols = await patientProtocolRepository.findByPatientId(patientId);
  const rows: Array<{ presetKey: string | null; createdAt: Date | null; templateId: string }> = [];
  for (const protocol of protocols) {
    if (!protocol.templateId) continue;
    const template = await protocolTemplateRepository.findById(protocol.templateId);
    rows.push({
      presetKey: template?.presetKey ?? null,
      createdAt: protocol.createdAt ?? null,
      templateId: protocol.templateId,
    });
  }
  const presetKey = resolveEdArmPresetKey(rows);
  if (!presetKey) return null;
  const newest = rows
    .filter((row) => row.presetKey === presetKey)
    .sort((a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime())[0];
  return { presetKey, templateId: newest.templateId };
}

/**
 * Start a test patient over as a fresh copy. The caller has already checked
 * the patient is a resettable test patient (isResettableTestPatient).
 *
 * Order matters: the copy is created and assigned BEFORE the old patient is
 * retired, so a failed assignment leaves the old patient exactly as it was.
 */
export async function startOverEdTestPatient(input: {
  source: Patient;
  actor: AssignProtocolActor;
  now?: Date;
}): Promise<StartOverResult> {
  const { source, actor } = input;
  const now = input.now ?? new Date();

  if (source.optOutAt) {
    return {
      status: 409,
      body: {
        error: 'This patient opted out of messages. A copy would contact the same number, so start over is refused.',
        code: 'PATIENT_OPTED_OUT',
      },
    };
  }

  const arm = await resolveEdArm(source.id);
  if (!arm) {
    return {
      status: 409,
      body: {
        error: 'This patient has no ED protocol, so there is no ED session to start over from.',
        code: 'NO_ED_PROTOCOL',
      },
    };
  }

  // 1. The fresh copy.
  const copy = await createEdTestPatientCopy(source, { now });

  // 2. The same arm, starting now (not the discharge midnight), nothing run yet.
  const assigned = await assignProtocolToPatient(
    {
      patientId: copy.patient.id,
      templateId: arm.templateId,
      startDate: now,
      executeImmediately: false,
    },
    actor
  );
  if (assigned.status !== 201) {
    logger.warn('Start over: the copy was created but its ED arm could not be assigned', {
      sourcePatientId: source.id,
      patientId: copy.patient.id,
      status: assigned.status,
    });
    return {
      status: assigned.status,
      body: {
        ...assigned.body,
        newPatientId: copy.patient.id,
        oldPatientUnchanged: true,
      },
    };
  }

  // 3. Retire the old run: cancel what could still dial or text, close alerts.
  const cancelledProtocolIds: string[] = [];
  for (const protocol of await patientProtocolRepository.findByPatientId(source.id)) {
    if (protocol.status !== 'active' && protocol.status !== 'paused') continue;
    await cancelPatientProtocol(protocol.id, START_OVER_CANCEL_REASON);
    cancelledProtocolIds.push(protocol.id);
  }

  const closedEscalationIds: string[] = [];
  for (const escalation of await escalationRepository.findByPatientId(source.id)) {
    if (escalation.status === 'resolved') continue;
    try {
      // Same writer the dashboard's "resolve" uses; an earlier reviewer note is kept.
      const note = escalation.reviewerNotes
        ? `${escalation.reviewerNotes}\n${START_OVER_ESCALATION_NOTE}`
        : START_OVER_ESCALATION_NOTE;
      await escalationRepository.markAsResolved(escalation.id, note, actor.userId);
      if (escalation.concernId) {
        await clinicalConcernRepository
          .resolveByEscalationId({
            concernId: escalation.concernId,
            escalationId: escalation.id,
            createdBy: actor.userId || 'dev_start_over',
          })
          .catch((error) => {
            logger.warn('Start over: could not resolve the linked concern', {
              escalationId: escalation.id,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
      closedEscalationIds.push(escalation.id);
    } catch (error) {
      logger.warn('Start over: could not close an escalation', {
        escalationId: escalation.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const protocol = assigned.body.protocol as { id?: string } | undefined;
  logger.info('Started ED test patient over', {
    sourcePatientId: source.id,
    patientId: copy.patient.id,
    protocolId: protocol?.id,
    cancelledProtocols: cancelledProtocolIds.length,
    closedEscalations: closedEscalationIds.length,
    userId: actor.userId,
  });

  return {
    status: 201,
    body: {
      newPatientId: copy.patient.id,
      runNumber: copy.runNumber,
      presetKey: arm.presetKey,
      protocolId: protocol?.id ?? null,
      scheduledFor: assigned.body.scheduledFor ?? null,
      medicationsCopied: copy.medicationsCopied,
      cancelledProtocolIds,
      closedEscalationIds,
    },
  };
}
