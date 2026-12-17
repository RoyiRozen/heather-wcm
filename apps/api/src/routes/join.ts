/**
 * QR discharge onboarding (2026-09-27). Mounted at /api/join; the page is
 * /signup/quick (the printed handout's QR, /join redirects there).
 * The whole router 503s unless FEATURE_QR_ONBOARDING (same gate style as consumer.ts).
 *
 *   POST /api/join {firstName, phone, consent, src, language?, website?}
 *     → {ok, outcome: 'registered', firstName, message}   (always the same shape)
 *
 * - Number already on file: recognized; no row is created or changed.
 * - New number: a temporary PENDING patient (first name, E.164 phone, TCPA
 *   consent, caseContext source 'qr_discharge', pending: true, no protocol).
 * Both get the SAME reply and screen: the heads-up text (DISCHARGE_DAY1_SMS,
 * care-team-sms.ts) — never the stored name, never whether the number existed.
 *
 * Sending (the heads-up text + ONE Heather call ~5 minutes later) happens for
 * every submission while FEATURE_QR_ONBOARDING_SEND is on. It runs after the
 * reply; opt-out, the outreach hold and the daily call cap stop it silently. The call
 * is a Call 0 touchpoint on the patient's active (or ad-hoc) protocol; the
 * every-minute protocol tick dials it. A local one-shot timer runs just that
 * touchpoint only against a local DATABASE_URL (or QR_LOCAL_CALL_TIMER=true);
 * against a remote/shared DB it is left to the scheduler (by default), so the
 * scheduler and the timer never both hold it.
 * Never log the phone number; ids and outcomes only.
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { normalizePatientPhoneNumber } from '../../../../packages/common/src/phone';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { consentRepository } from '../../../../packages/storage/src/repositories/consent-repository';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import {
  DailyCallLimitError,
  patientProtocolRepository,
} from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { isOutreachOnHold } from '../../../../packages/storage/src/lib/outreach-hold';
import {
  buildCallZeroTouchpoint,
  CALL_ZERO_VARIANT,
  ENROLLMENT_FIRST_CALL_DELAY_MINUTES,
} from '../../../../packages/storage/src/lib/call-zero-touchpoint';
import {
  buildQrSignupCaseContext,
  isQrSignupEntryPoint,
  type QrSignupEntryPoint,
} from '../../../../packages/storage/src/lib/qr-signup-patient';
import { scheduleNearTermTouchpointExecution } from '../../../../packages/scheduler/src/near-term-patient-callback';
import type { Patient } from '../../../../packages/storage/src/schema';
import { createRateLimiter } from '../middleware/rate-limit';
import { isFeatureEnabled } from '../lib/feature-flags';
import { buildWelcomeSMSBody, sendWelcomeSMS } from '../lib/welcome-sms';
import { qrInviteLine } from '../../../../packages/triage/src/discharge-photos/copy';
import {
  isDischargePhotosEnabled,
  isDischargePhotosLanePatient,
  isQrInviteEnabled,
} from '../../../../packages/triage/src/discharge-photos/eligibility';
import { openPhotoRequest } from '../../../../packages/triage/src/discharge-photos/state';

const logger = createLogger('join-api');
export const joinRoutes = express.Router();
const router = joinRoutes;

/** Bumped whenever the consent line on /signup/quick changes. */
export const QR_JOIN_CONSENT_VERSION = 'qr-join-2026-09-27';

/** The welcome call rings this long after signup (no call-window clamp, like Call 0). */
export const QR_ONBOARDING_CALL_DELAY_MS = ENROLLMENT_FIRST_CALL_DELAY_MINUTES * 60 * 1000;
export const QR_ONBOARDING_CALL_PURPOSE = 'qr_onboarding_call';

/** A little above publicLeadRateLimit: a hospital Wi-Fi shares one IP. */
const joinRateLimit = createRateLimiter({ name: 'qr_join', max: 10, windowSeconds: 3600 });

const MAX_FIRST_NAME = 80;
/** Letters (any script), spaces, apostrophes, periods and hyphens. */
const FIRST_NAME_PATTERN = /^[\p{L}\p{M}][\p{L}\p{M}' .-]*$/u;


export interface JoinInput {
  firstName: string;
  phone: string;
  language: 'en' | 'es';
  src: QrSignupEntryPoint;
}

export type JoinParseResult =
  | { ok: true; value: JoinInput }
  | { ok: false; field: 'firstName' | 'phone' | 'consent' | 'src'; error: string };

export function parseJoinBody(body: unknown): JoinParseResult {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

  const firstName = typeof b.firstName === 'string' ? b.firstName.trim().replace(/\s+/g, ' ') : '';
  if (!firstName || firstName.length > MAX_FIRST_NAME || !FIRST_NAME_PATTERN.test(firstName)) {
    return { ok: false, field: 'firstName', error: 'Please enter your first name' };
  }

  const phone = normalizePatientPhoneNumber(typeof b.phone === 'string' ? b.phone : '');
  if (!phone.ok) {
    return { ok: false, field: 'phone', error: 'Please enter a valid US mobile number' };
  }

  if (b.consent !== true) {
    return { ok: false, field: 'consent', error: 'Please agree to receive texts and calls so we can reach you' };
  }

  if (!isQrSignupEntryPoint(b.src)) {
    return { ok: false, field: 'src', error: 'This link is not valid' };
  }

  const language = b.language === 'es' ? 'es' : 'en';
  return { ok: true, value: { firstName, phone: phone.e164, language, src: b.src } };
}

/** Texting and calling happen for every submission while the send flag is on. */
export function isQrSendEligible(): boolean {
  return isFeatureEnabled('FEATURE_QR_ONBOARDING_SEND');
}

/** QR_ONBOARDING_ORG_SLUG → organizationId; unset, unknown or lookup failure → null. */
export async function resolveQrOnboardingOrganizationId(): Promise<string | null> {
  const slug = process.env.QR_ONBOARDING_ORG_SLUG?.trim();
  if (!slug) return null;
  try {
    const org = await organizationRepository.findBySlug(slug);
    if (!org) logger.warn('QR_ONBOARDING_ORG_SLUG not found; registering without an org', { slug });
    return org?.id ?? null;
  } catch (error) {
    logger.warn('QR onboarding org lookup failed; registering without an org', { slug, ...safeErrorMeta(error) });
    return null;
  }
}

/**
 * Error shape without the message: a failed drizzle query puts its params
 * (the phone number) in the message, so it must never reach a log line here.
 */
function safeErrorMeta(error: unknown): Record<string, unknown> {
  const e = error as { name?: unknown; code?: unknown } | null;
  return { errorName: typeof e?.name === 'string' ? e.name : typeof error, errorCode: e?.code ?? null };
}

function clientIp(req: Request): string {
  return (req.ip || '').slice(0, 64);
}

async function createPendingQrPatient(input: JoinInput, req: Request): Promise<Patient> {
  const organizationId = await resolveQrOnboardingOrganizationId();
  const patient = await patientRepository.create({
    firstName: input.firstName,
    phone: input.phone,
    language: input.language,
    organizationId,
    onboardingStatus: 'not_started',
    caseContext: buildQrSignupCaseContext({ src: input.src }),
  });
  await consentRepository.record({
    patientId: patient.id,
    type: 'tcpa_voice_sms',
    version: QR_JOIN_CONSENT_VERSION,
    ipAddress: clientIp(req),
    source: 'qr_join',
    metadata: { relationship: 'self', proof: 'web_form_checkbox', src: input.src },
  });
  return patient;
}

const LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** True only when DATABASE_URL points at this machine. Unset/unparseable = not local. */
export function isLocalDatabaseUrl(databaseUrl: string | undefined): boolean {
  if (!databaseUrl?.trim()) return false;
  try {
    return LOCAL_DB_HOSTS.has(new URL(databaseUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * The in-process one-off timer runs just this touchpoint for a process with no
 * every-minute worker. It is armed ONLY against a local database (or with
 * QR_LOCAL_CALL_TIMER=true): against a remote/shared DB the production Railway
 * scheduler also sees the touchpoint, and the timer path does not honor its
 * dispatch mark, so both could dial (docs/qr-onboarding/ATOMIC_TOUCHPOINT_CLAIM.md).
 * Default: no timer; the scheduler dials it.
 */
export function shouldArmLocalCallTimer(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ENABLE_BACKGROUND_SCHEDULER === 'true') return false;
  if (env.QR_LOCAL_CALL_TIMER?.trim().toLowerCase() === 'true') return true;
  return isLocalDatabaseUrl(env.DATABASE_URL);
}

type ScheduleResult =
  | { scheduled: true; touchpointId: string; callAt: Date }
  | { scheduled: false; reason: 'daily_cap' };

/** One Call 0 touchpoint at callAt on the patient's active (or ad-hoc) protocol. */
async function scheduleWelcomeCall(patient: Patient, callAt: Date): Promise<ScheduleResult> {
  const protocol = await patientProtocolRepository.ensureAdHocProtocol(patient.id);

  let touchpointId: string;
  try {
    const touchpoint = await patientProtocolRepository.addTouchpointToProtocol(protocol.id, {
      channel: 'call',
      scheduledAt: callAt,
      purpose: QR_ONBOARDING_CALL_PURPOSE,
      callVariant: CALL_ZERO_VARIANT,
      promptOverride: buildCallZeroTouchpoint({ sortOrder: 0, programName: 'MedComm' }).promptOverride ?? undefined,
    });
    touchpointId = touchpoint.id;
  } catch (error) {
    if (error instanceof DailyCallLimitError) return { scheduled: false, reason: 'daily_cap' };
    throw error;
  }

  if (shouldArmLocalCallTimer()) {
    scheduleNearTermTouchpointExecution({ touchpointId, runAt: callAt });
  } else {
    logger.info('qr call left to scheduler', { touchpointId, callAt: callAt.toISOString() });
  }

  return { scheduled: true, touchpointId, callAt };
}

/**
 * Heads-up text + welcome call, after the reply has gone out. Every stop is
 * silent (logged by patient id only) so the page can never tell them apart.
 */
async function maybeOnboard(patient: Patient, input: JoinInput, callAt: Date, created: boolean): Promise<void> {
  if (!isQrSendEligible()) {
    logger.info('QR join: no text or call (FEATURE_QR_ONBOARDING_SEND off)', { outcome: 'send_off', patientId: patient.id });
    return;
  }
  if (patient.optOutAt) {
    logger.info('QR join: patient opted out; nothing sent', { outcome: 'opted_out', patientId: patient.id });
    return;
  }
  if (await isOutreachOnHold()) {
    logger.info('QR join: outreach hold; nothing sent', { outcome: 'outreach_hold', patientId: patient.id });
    return;
  }

  const result = await scheduleWelcomeCall(patient, callAt);
  if (!result.scheduled) {
    logger.info('QR join: welcome call not scheduled; nothing sent', { outcome: result.reason, patientId: patient.id });
    return;
  }

  const smsFirstName = patient.firstName?.trim() || input.firstName;
  const smsLanguage = patient.language === 'es' ? 'es' : 'en';
  // FEATURE_DISCHARGE_PHOTOS + DISCHARGE_PHOTOS_QR_INVITE: invite a lane
  // patient to text photos of their papers. Off: no lookup, same text.
  const photoInvite = await shouldSendQrPhotoInvite(patient);
  const status = await sendWelcomeSMS({
    to: patient.phone,
    firstName: smsFirstName,
    kind: 'onboarding_call',
    language: smsLanguage,
    patientId: patient.id,
    organizationId: patient.organizationId ?? null,
    ...(photoInvite ? { extraLine: qrInviteLine(smsLanguage) } : {}),
  });
  if (photoInvite && status === 'sent') {
    // Only after the heads-up text actually went out.
    const opened = await openPhotoRequest({
      patientId: patient.id,
      organizationId: patient.organizationId ?? null,
      channel: 'sms',
    }).catch(() => ({ ok: false as const, reason: 'error' as const }));
    logger.info('QR join: photo request opened with the heads-up text', {
      callflowEvent: 'discharge_photos.qr_request_opened',
      patientId: patient.id,
      opened: opened.ok,
    });
  }
  logger.info('QR join: welcome call scheduled and heads-up text attempted', {
    outcome: created ? 'created' : 'recognized',
    patientId: patient.id,
    touchpointId: result.touchpointId,
    callAt: result.callAt.toISOString(),
    smsStatus: status,
  });
}

/** DISCHARGE_PHOTOS_QR_INVITE on, the feature on and the patient on the photo lane. Never throws. */
async function shouldSendQrPhotoInvite(patient: Patient): Promise<boolean> {
  if (!isQrInviteEnabled() || !isDischargePhotosEnabled()) return false;
  return isDischargePhotosLanePatient(patient).catch(() => false);
}

/** The one reply every accepted submission gets, built only from what was typed. */
function successReply(input: Pick<JoinInput, 'firstName' | 'language'>) {
  return {
    ok: true,
    outcome: 'registered',
    firstName: input.firstName,
    message: buildWelcomeSMSBody({ firstName: input.firstName, kind: 'onboarding_call', language: input.language }),
  } as const;
}

export async function joinHandler(req: Request, res: Response): Promise<void> {
  const parsed = parseJoinBody(req.body);
  const callAt = new Date(Date.now() + QR_ONBOARDING_CALL_DELAY_MS);

  // Honeypot: a hidden field people never see. Bots get the ordinary reply and nothing happens.
  const honeypot = (req.body as Record<string, unknown> | undefined)?.website;
  if (typeof honeypot === 'string' && honeypot.trim()) {
    logger.info('QR join honeypot tripped');
    res.json(successReply(parsed.ok ? parsed.value : { firstName: 'there', language: 'en' }));
    return;
  }

  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error, field: parsed.field });
    return;
  }
  const input = parsed.value;

  let patient: Patient;
  let created: boolean;
  try {
    // A number on file is recognized and never changed; a new one becomes a pending patient.
    const existing = await patientRepository.findByPhone(input.phone);
    created = !existing;
    patient = existing ?? (await createPendingQrPatient(input, req));
    logger.info('QR join: registered', {
      outcome: created ? 'created' : 'recognized',
      patientId: patient.id,
      hasOrganization: Boolean(patient.organizationId),
      src: input.src,
    });
  } catch (error) {
    logger.error('QR join failed', undefined, safeErrorMeta(error));
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
    return;
  }

  res.json(successReply(input));

  // After the reply, so neither timing nor a failure here says anything about the number.
  void maybeOnboard(patient, input, callAt, created).catch((error) =>
    logger.warn('QR join: onboarding after reply failed', { patientId: patient.id, ...safeErrorMeta(error) })
  );
}

// Feature gate for the whole router.
router.use((_req: Request, res: Response, next) => {
  if (!isFeatureEnabled('FEATURE_QR_ONBOARDING')) {
    res.status(503).json({ error: 'Sign-up is not open yet' });
    return;
  }
  next();
});

router.post('/', joinRateLimit, joinHandler);
