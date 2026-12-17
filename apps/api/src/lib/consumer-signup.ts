/**
 * Consumer Heather signup + enrollment (Wave 1.1 / 1.3).
 *
 * `createConsumerAccount` is what /api/consumer/verify calls once the phone
 * code checks out. It creates, in order: a passwordless user (role 'patient',
 * synthetic e-mail keyed on the phone), an `individual` organization with the
 * user as owner, ToS + privacy + TCPA consents (version v2-consumer), the
 * patient row (caseContext.source = 'consumer_signup' — the marker every
 * consumer hot path reads), the consumer_navigator_v1 enrollment, and the
 * welcome text. Verification of the code is the TCPA proof-of-possession.
 *
 * Idempotency: a phone that already belongs to a consumer patient is treated
 * as a sign-in (same user, fresh JWT); a phone that belongs to a NON-consumer
 * patient (pilot / B2C) is refused so a consumer flow can never attach itself
 * to a clinical enrollment.
 *
 * `enrollConsumerPatient` is separate so the Stripe webhook can call it as a
 * safety net (subscription active + consumer org → make sure the enrollment
 * exists) without touching `individual-auto-enroll.ts`'s behavior.
 *
 * Welcome flow (decided 2026-08-17): the welcome text is sent HERE at verify;
 * the template's day-0 `consumer_welcome` touchpoint is skipped on enrollment
 * so nobody is welcomed twice.
 */

import { randomBytes } from 'node:crypto';
import { createLogger } from '../../../../packages/common/src/logger';
import { generateToken, hashPassword } from '../../../../packages/common/src/auth';
import { userRepository } from '../../../../packages/storage/src/repositories/user-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { consentRepository } from '../../../../packages/storage/src/repositories/consent-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { protocolTemplateRepository } from '../../../../packages/storage/src/repositories/protocol-template-repository';
import {
  buildConsumerCaseContext,
  isConsumerPatient,
} from '../../../../packages/storage/src/lib/consumer-patient';
import { CONSUMER_NAVIGATOR_PRESET_KEY } from '../../../../packages/models/src/consumer-system-prompt';
import type { Patient } from '../../../../packages/storage/src/db';
import { sendWelcomeSMS, type WelcomeSmsStatus } from './welcome-sms';

const logger = createLogger('consumer-signup');

export const CONSUMER_CONSENT_VERSION = 'v2-consumer-2026-08-17';
export const CONSUMER_WELCOME_PURPOSE = 'consumer_welcome';

/** The medical-action chips the funnel offers (keys are stored on caseContext.handles). */
export const CONSUMER_HANDLE_KEYS = [
  'appointments_referrals',
  'prescriptions_pharmacy',
  'insurance_questions',
  'after_visit_followup',
  'understanding_results',
  'daily_checkins',
  'caregiving',
] as const;
export type ConsumerHandleKey = (typeof CONSUMER_HANDLE_KEYS)[number];

export function normalizeHandles(input: unknown): ConsumerHandleKey[] {
  if (!Array.isArray(input)) return [];
  const allowed = new Set<string>(CONSUMER_HANDLE_KEYS);
  const out: ConsumerHandleKey[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const key = raw.trim().toLowerCase();
    if (allowed.has(key) && !out.includes(key as ConsumerHandleKey)) out.push(key as ConsumerHandleKey);
  }
  return out;
}

/** Synthetic, unique, non-deliverable e-mail so a passwordless consumer fits the users table. */
export function consumerSyntheticEmail(phoneE164: string): string {
  return `consumer+${phoneE164.replace(/\D/g, '')}@phone.medcomm.ai`;
}

export class ConsumerSignupError extends Error {
  constructor(
    public readonly code: 'phone_in_use_non_consumer' | 'no_template',
    message: string
  ) {
    super(message);
    this.name = 'ConsumerSignupError';
  }
}

export interface ConsumerAccount {
  token: string;
  userId: string;
  organizationId: string;
  patient: Patient;
  created: boolean;
  welcomeSms: WelcomeSmsStatus | 'skipped_existing';
  enrollment: EnrollConsumerResult;
}

export type EnrollConsumerResult =
  | 'enrolled'
  | 'already_active'
  | 'no_template'
  | 'failed';

/**
 * Ensure the patient is enrolled in consumer_navigator_v1. Skips the day-0
 * welcome touchpoint (welcome is sent at verify). Never throws.
 */
export async function enrollConsumerPatient(
  patient: Pick<Patient, 'id' | 'language'>,
  opts?: { skipWelcomeTouchpoint?: boolean; triggerSource?: string }
): Promise<EnrollConsumerResult> {
  try {
    const active = await patientProtocolRepository.findActiveByPatientId(patient.id);
    if (active.length > 0) {
      for (const protocol of active) {
        const withTemplate = await patientProtocolRepository.findWithTemplate(protocol.id);
        if (withTemplate?.template.presetKey === CONSUMER_NAVIGATOR_PRESET_KEY) return 'already_active';
      }
    }

    const templateId = process.env.CONSUMER_NAVIGATOR_TEMPLATE_ID;
    const template = templateId
      ? await protocolTemplateRepository.findById(templateId)
      : await protocolTemplateRepository.findByPresetKey(CONSUMER_NAVIGATOR_PRESET_KEY);
    if (!template) {
      logger.error(
        'Consumer enroll: template not found — run npm run create:consumer-navigator',
        new Error('missing template'),
        { patientId: patient.id }
      );
      return 'no_template';
    }
    const templateResult = await protocolTemplateRepository.findWithTouchpoints(template.id);
    if (!templateResult) return 'no_template';

    const now = new Date();
    const patientProtocol = await patientProtocolRepository.create({
      patientId: patient.id,
      templateId: template.id,
      startDate: now,
      status: 'active',
      language: patient.language ?? 'en',
      smsAllowed: true,
      smsAllowedReason: 'consumer_tcpa_consent',
      anchorType: 'immediate',
      anchorDate: now,
      anchorConfirmed: true,
      triggerSource: opts?.triggerSource ?? 'consumer_signup',
    });

    const scheduled = await patientProtocolRepository.scheduleTemplateTouchpoints(
      patientProtocol.id,
      now,
      templateResult.template,
      templateResult.touchpoints
    );

    if (opts?.skipWelcomeTouchpoint !== false) {
      const welcomeTouchpointIds = new Set(
        templateResult.touchpoints
          .filter((tp) => tp.purpose === CONSUMER_WELCOME_PURPOSE)
          .map((tp) => tp.id)
      );
      for (const st of scheduled) {
        const touchpointId = (st as { touchpointId?: string | null }).touchpointId;
        if (touchpointId && welcomeTouchpointIds.has(touchpointId)) {
          await patientProtocolRepository.skipTouchpoint(st.id, 'welcome sent at verify');
        }
      }
    }

    logger.info('Consumer patient enrolled', {
      patientId: patient.id,
      protocolId: patientProtocol.id,
      touchpointsScheduled: scheduled.length,
    });
    return 'enrolled';
  } catch (error) {
    logger.error('Consumer enroll failed', error, { patientId: patient.id });
    return 'failed';
  }
}

/** The owner user of an individual org (consumer orgs have exactly one member). */
async function findOwnerUserId(organizationId: string): Promise<string | null> {
  const members = await organizationRepository.listMembers(organizationId);
  const owner = members.find((m) => m.role === 'owner' && m.status === 'active') ?? members[0];
  return owner?.userId ?? null;
}

/**
 * Create (or sign in to) a consumer account for a verified phone.
 */
export async function createConsumerAccount(input: {
  phone: string; // E.164
  firstName: string;
  handles?: string[];
  freeText?: string | null;
  ipAddress?: string | null;
  timezone?: string | null;
}): Promise<ConsumerAccount> {
  const firstName = input.firstName.trim().slice(0, 80);
  const existingPatient = await patientRepository.findByPhone(input.phone);

  if (existingPatient) {
    if (!isConsumerPatient(existingPatient)) {
      throw new ConsumerSignupError(
        'phone_in_use_non_consumer',
        'This number is already enrolled in a MedComm program. Please use a different number.'
      );
    }
    const organizationId = existingPatient.organizationId;
    const userId = organizationId ? await findOwnerUserId(organizationId) : null;
    if (!organizationId || !userId) {
      throw new ConsumerSignupError(
        'phone_in_use_non_consumer',
        'This number is already in use. Please contact support.'
      );
    }
    const user = await userRepository.findById(userId);
    if (existingPatient.optOutAt) {
      // They texted STOP earlier and are now signing up again — verifying the
      // code is a fresh opt-in.
      await patientRepository.setOptOut(existingPatient.id, false);
      await consentRepository.logConsentEvent({
        patientId: existingPatient.id,
        event: 'opt_in',
        channel: 'sms',
        reason: 'Consumer re-signup (phone verified)',
      });
    }
    const enrollment = await enrollConsumerPatient(existingPatient, { triggerSource: 'consumer_resignup' });
    const token = generateToken({ userId, email: user?.email ?? consumerSyntheticEmail(input.phone), role: 'patient' });
    logger.info('Consumer sign-in via phone verify (existing account)', {
      patientId: existingPatient.id,
      organizationId,
    });
    return {
      token,
      userId,
      organizationId,
      patient: existingPatient,
      created: false,
      welcomeSms: 'skipped_existing',
      enrollment,
    };
  }

  const now = new Date();
  const email = consumerSyntheticEmail(input.phone);
  const existingUser = await userRepository.findByEmail(email);
  const user =
    existingUser ??
    (await userRepository.create({
      email,
      passwordHash: await hashPassword(randomBytes(24).toString('base64url')),
      name: firstName,
      role: 'patient',
      termsAccepted: true,
      termsAcceptedAt: now,
    }));

  const organization = await organizationRepository.create({
    type: 'individual',
    name: `${firstName} — Consumer`,
  });
  await organizationRepository.addMember({
    organizationId: organization.id,
    userId: user.id,
    role: 'owner',
  });

  const ip = input.ipAddress ?? null;
  await consentRepository.record({ userId: user.id, type: 'tos', version: CONSUMER_CONSENT_VERSION, ipAddress: ip, source: 'consumer_web' });
  await consentRepository.record({ userId: user.id, type: 'privacy', version: CONSUMER_CONSENT_VERSION, ipAddress: ip, source: 'consumer_web' });

  const patient = await patientRepository.create({
    firstName,
    lastName: '',
    phone: input.phone,
    language: 'en',
    organizationId: organization.id,
    caseContext: buildConsumerCaseContext({
      handles: input.handles ?? [],
      freeText: input.freeText ?? null,
      timezone: input.timezone ?? null,
      signedUpAt: now,
    }),
  });

  await consentRepository.record({
    userId: user.id,
    patientId: patient.id,
    type: 'tcpa_voice_sms',
    version: CONSUMER_CONSENT_VERSION,
    ipAddress: ip,
    source: 'consumer_web',
    metadata: { relationship: 'self', proof: 'sms_code_verified' },
  });

  const enrollment = await enrollConsumerPatient(patient, { triggerSource: 'consumer_signup' });

  const welcomeSms = await sendWelcomeSMS({
    to: input.phone,
    firstName,
    kind: 'consumer',
    patientId: patient.id,
    organizationId: organization.id,
  });

  const token = generateToken({ userId: user.id, email: user.email, role: 'patient' });
  logger.info('Consumer account created', {
    userId: user.id,
    organizationId: organization.id,
    patientId: patient.id,
    enrollment,
    welcomeSms,
  });
  return {
    token,
    userId: user.id,
    organizationId: organization.id,
    patient,
    created: true,
    welcomeSms,
    enrollment,
  };
}

/** Resolve the consumer context for an authenticated user (org + patient). */
export async function findConsumerContextForUser(userId: string): Promise<{
  organizationId: string;
  patient: Patient;
} | null> {
  const memberships = await organizationRepository.listOrganizationsForUser(userId);
  for (const membership of memberships) {
    if (membership.status !== 'active') continue;
    const patient = await patientRepository.findByOrganizationId(membership.organizationId);
    if (patient && isConsumerPatient(patient)) {
      return { organizationId: membership.organizationId, patient };
    }
  }
  return null;
}
