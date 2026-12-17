/**
 * B2C auto-enrollment (P1 task 17): subscription activated → patient enrolled
 * into the Individual Navigator protocol → scheduler takes over.
 *
 * Called from the Stripe webhook (billing.ts) on checkout completion and on
 * subscription transitions to trialing/active. Idempotent: skips if the patient
 * already has an active protocol. Never throws — the webhook must keep 200ing.
 *
 * Execution model: touchpoints are materialized here; the every-minute protocol
 * executor picks up the day-0 welcome call on its next pass (respecting its own
 * call-window and retry rules — we deliberately do NOT dial from a webhook).
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { isFeatureEnabled } from './feature-flags';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { protocolTemplateRepository } from '../../../../packages/storage/src/repositories/protocol-template-repository';

const logger = createLogger('individual-auto-enroll');

const PRESET_KEY = 'individual_navigator_v1';

export type AutoEnrollResult =
    | 'enrolled'
    | 'skipped_flag_off'
    | 'skipped_not_individual_org'
    | 'skipped_no_patient'
    | 'skipped_already_active'
    | 'skipped_no_template'
    | 'failed';

export async function autoEnrollIndividualPatient(organizationId: string): Promise<AutoEnrollResult> {
    try {
        if (!isFeatureEnabled('FEATURE_B2C_SIGNUP')) {
            return 'skipped_flag_off';
        }

        const organization = await organizationRepository.getById(organizationId);
        if (!organization || organization.type !== 'individual') {
            // Practice/enterprise orgs enroll through the roster path, not here.
            return 'skipped_not_individual_org';
        }

        const patient = await patientRepository.findByOrganizationId(organizationId);
        if (!patient) {
            logger.warn('Auto-enroll: subscription active but no patient yet', { organizationId });
            return 'skipped_no_patient';
        }

        const active = await patientProtocolRepository.findActiveByPatientId(patient.id);
        if (active.length > 0) {
            return 'skipped_already_active';
        }

        const templateId = process.env.INDIVIDUAL_NAVIGATOR_TEMPLATE_ID;
        const template = templateId
            ? await protocolTemplateRepository.findById(templateId)
            : await protocolTemplateRepository.findByPresetKey(PRESET_KEY);
        if (!template) {
            logger.error(
                'Auto-enroll: Individual Navigator template not found — run scripts/create-individual-navigator-protocol.ts',
                new Error('missing template'),
                { organizationId }
            );
            return 'skipped_no_template';
        }

        const templateResult = await protocolTemplateRepository.findWithTouchpoints(template.id);
        if (!templateResult) {
            return 'skipped_no_template';
        }

        const now = new Date();
        const patientProtocol = await patientProtocolRepository.create({
            patientId: patient.id,
            templateId: template.id,
            startDate: now,
            status: 'active',
            language: patient.language ?? 'en',
            // TCPA consent was recorded at the signup patient step — SMS is allowed.
            smsAllowed: true,
            smsAllowedReason: 'b2c_tcpa_consent',
            anchorType: 'immediate',
            anchorDate: now,
            anchorConfirmed: true,
            triggerSource: 'b2c_subscription_activation',
        });

        const scheduled = await patientProtocolRepository.scheduleTemplateTouchpoints(
            patientProtocol.id,
            now,
            templateResult.template,
            templateResult.touchpoints
        );

        logger.info('B2C patient auto-enrolled in Individual Navigator', {
            organizationId,
            patientId: patient.id,
            protocolId: patientProtocol.id,
            touchpointsScheduled: scheduled.length,
        });
        return 'enrolled';
    } catch (error) {
        logger.error('Auto-enroll failed', error, { organizationId });
        return 'failed';
    }
}
