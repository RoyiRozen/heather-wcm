/**
 * Per-organization default journey.
 *
 * WCM patients get the ED Discharge 3-Day Follow-Up journey (`ed_discharge_3day`)
 * automatically once they are enrolled — server-side, so every enrollment path
 * (dashboard UI, direct API, partner/CSV) behaves the same. Previously the
 * default assignment lived only in the enrollment page's browser code.
 *
 * Idempotent (skips patients who already have an active protocol) and
 * never throws — a journey-assignment failure must not fail patient creation.
 * Modeled on autoEnrollIndividualPatient (individual-auto-enroll.ts).
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { protocolTemplateRepository } from '../../../../packages/storage/src/repositories/protocol-template-repository';
import { resolveProtocolStartDate } from './protocol-start-date';

const logger = createLogger('default-journey');

/** org slug → default journey preset. Only listed orgs auto-assign. */
export const ORG_DEFAULT_JOURNEY_PRESETS: Record<string, string> = {
  wcm: 'ed_discharge_3day',
};

export type DefaultJourneyOutcome =
  | 'assigned'
  | 'skipped_no_org'
  | 'skipped_no_default_for_org'
  | 'skipped_already_active'
  | 'skipped_no_template'
  /** Caller is assigning a specific preset itself (e.g. the enrollment page). */
  | 'skipped_explicit_preset'
  | 'failed';

export interface DefaultJourneyResult {
  outcome: DefaultJourneyOutcome;
  presetKey?: string;
  templateName?: string;
  patientProtocolId?: string;
  touchpointsScheduled?: number;
  /** Earliest pending touchpoint — the patient's first check-in. */
  firstScheduledAt?: string | null;
}

export async function assignDefaultJourneyForOrg(patient: {
  id: string;
  organizationId: string | null;
  language?: string | null;
  dischargeDate?: Date | string | null;
}): Promise<DefaultJourneyResult> {
  try {
    if (!patient.organizationId) {
      return { outcome: 'skipped_no_org' };
    }

    const organization = await organizationRepository.getById(patient.organizationId);
    const presetKey = organization?.slug
      ? ORG_DEFAULT_JOURNEY_PRESETS[organization.slug]
      : undefined;
    if (!presetKey) {
      return { outcome: 'skipped_no_default_for_org' };
    }

    const active = await patientProtocolRepository.findActiveByPatientId(patient.id);
    if (active.length > 0) {
      return { outcome: 'skipped_already_active', presetKey };
    }

    const template = await protocolTemplateRepository.findByPresetKey(presetKey);
    const templateResult = template
      ? await protocolTemplateRepository.findWithTouchpoints(template.id)
      : null;
    if (!template || !templateResult) {
      logger.error(
        'Default journey template not found — run scripts/seed-protocol-presets.ts',
        new Error('missing template'),
        { presetKey, organizationId: patient.organizationId }
      );
      return { outcome: 'skipped_no_template', presetKey };
    }

    // Same start-date rule as the manual /assign route: discharge date when
    // known (clamped to now if that day is already past), otherwise enrollment.
    const { startDate, clampedFromDischarge } = resolveProtocolStartDate({
      preferredStartDate: patient.dischargeDate,
    });

    const patientProtocol = await patientProtocolRepository.create({
      patientId: patient.id,
      templateId: template.id,
      startDate,
      status: 'active',
      language: (patient.language as 'en' | 'es' | null) ?? 'en',
      anchorType: 'immediate',
      anchorDate: startDate,
      anchorConfirmed: true,
      triggerSource: 'org_default_journey',
    });

    let scheduled = await patientProtocolRepository.scheduleTemplateTouchpoints(
      patientProtocol.id,
      startDate,
      templateResult.template,
      templateResult.touchpoints
    );

    // Heads-up text first, no call sooner than 5 minutes after enrollment
    // (the optional Call 0). Never throws.
    const { applyEnrollmentContactTiming } = await import(
      '../../../../packages/scheduler/src/enrollment-contact-timing'
    );
    const { changed } = await applyEnrollmentContactTiming(patientProtocol.id, {
      language: patient.language,
    });
    if (changed > 0) {
      scheduled = await patientProtocolRepository.findScheduledTouchpoints(patientProtocol.id);
    }

    logger.info('Assigned org default journey', {
      patientId: patient.id,
      organizationId: patient.organizationId,
      presetKey,
      patientProtocolId: patientProtocol.id,
      touchpointsScheduled: scheduled.length,
      clampedFromDischarge,
    });
    const firstScheduledAt =
      scheduled.length > 0
        ? new Date(
            Math.min(...scheduled.map((tp) => new Date(tp.scheduledAt).getTime()))
          ).toISOString()
        : null;
    return {
      outcome: 'assigned',
      presetKey,
      templateName: templateResult.template.name,
      patientProtocolId: patientProtocol.id,
      touchpointsScheduled: scheduled.length,
      firstScheduledAt,
    };
  } catch (error) {
    logger.error('Default journey assignment failed', error, { patientId: patient.id });
    return { outcome: 'failed' };
  }
}
