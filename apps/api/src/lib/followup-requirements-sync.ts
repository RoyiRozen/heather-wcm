import { createLogger } from '../../../../packages/common/src/logger';
import { appointmentRepository } from '../../../../packages/storage/src/repositories/appointment-repository';
import { followupRequirementRepository } from '../../../../packages/storage/src/repositories/followup-requirement-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { transitionRequirementState } from '../../../../packages/triage/src/followup-requirement-state';
import type { DischargeSummaryParsed } from './discharge-parser';
import { deriveRequirementsFromDischarge } from './followup-requirements';
import { isFeatureEnabled } from './feature-flags';

const logger = createLogger('followup-requirements-sync');

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function syncRequirementsFromDischarge(
  patientId: string
): Promise<{ synced: number } | null> {
  // FEATURE_ED_EPISODE_TRACKING (pilot-allowed) uses the same sync for the WCM
  // ED study's follow-up tracker; its caller checks the patient is ED first.
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS') && !isFeatureEnabled('FEATURE_ED_EPISODE_TRACKING')) return null;

  const patient = await patientRepository.findById(patientId);
  if (!patient?.caseContext) return null;

  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(patient.caseContext);
    if (!isObject(value)) return null;
    parsed = value;
  } catch (error) {
    logger.error('Failed to parse case context for follow-up requirement sync', error, {
      patientId,
    });
    return null;
  }

  const dischargeSummary = parsed.dischargeSummary;
  if (!isObject(dischargeSummary)) return null;

  const dischargeDate =
    patient.dischargeDate ??
    (typeof dischargeSummary.dischargeDate === 'string' ? dischargeSummary.dischargeDate : null);
  const requirements = deriveRequirementsFromDischarge(
    dischargeSummary as unknown as DischargeSummaryParsed,
    dischargeDate
  );

  let synced = 0;
  for (const requirement of requirements) {
    try {
      const { row } = await followupRequirementRepository.upsertFromDischarge({
        patientId,
        requirementType: requirement.requirementType,
        specialty: requirement.specialty,
        providerName: requirement.providerName,
        dueBy: requirement.dueBy,
        windowLabel: requirement.windowLabel,
        source: 'discharge_summary',
      });
      synced += 1;

      const appointment = requirement.preExistingAppointment;
      if (appointment?.at) {
        try {
          const existingAppointments = await appointmentRepository.findByPatientId(patientId);
          const existsAtSameTime = existingAppointments.some(
            (existing) => existing.appointmentDate.getTime() === appointment.at?.getTime()
          );
          if (!existsAtSameTime) {
            await appointmentRepository.create({
              patientId,
              appointmentDate: appointment.at,
              appointmentType:
                requirement.requirementType === 'pcp' ? 'follow_up' : requirement.requirementType,
              provider: requirement.providerName,
              location: appointment.location,
              status: 'scheduled',
              confirmationStatus: 'pending',
              notes: appointment.phone ? `Scheduling phone: ${appointment.phone}` : null,
            });
          }

          await transitionRequirementState(row.id, 'booked', {
            bookedBy: 'pre_existing',
            at: new Date(),
          });
        } catch (error) {
          logger.error('Failed to record pre-existing follow-up appointment', error, {
            patientId,
            requirementId: row.id,
          });
        }
      }
    } catch (error) {
      logger.error('Failed to sync discharge follow-up requirement', error, {
        patientId,
        requirementType: requirement.requirementType,
        specialty: requirement.specialty,
      });
    }
  }

  return { synced };
}
