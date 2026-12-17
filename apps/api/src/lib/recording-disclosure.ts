/**
 * Recording disclosure: the lookups and the one write. The wording and the org
 * list are in packages/triage/src/recording-disclosure.ts.
 *
 * Nothing here ever throws into a call. An organization that cannot be read is
 * "off" (today's behavior), and the delivery record is fire-and-forget.
 */
import type { EventEmitter } from 'node:events';
import { createLogger } from '../../../../packages/common/src/logger';
import {
  RECORDING_DISCLOSURE_CONSENT_TYPE,
  RECORDING_DISCLOSURE_VERSION,
  disclosureLanguage,
  isRecordingDisclosureOrg,
  recordingDisclosureOrgSlugs,
  saidRecordingDisclosure,
  type DisclosureLanguage,
} from '../../../../packages/triage/src/recording-disclosure';

const logger = createLogger('recording-disclosure');

const ORG_CACHE_MS = 5 * 60_000;
const orgSlugCache = new Map<string, { slug: string | null; at: number }>();

async function orgSlugFor(organizationId: string): Promise<string | null> {
  const hit = orgSlugCache.get(organizationId);
  if (hit && Date.now() - hit.at < ORG_CACHE_MS) return hit.slug;
  const { organizationRepository } = await import(
    '../../../../packages/storage/src/repositories/organization-repository'
  );
  const org = await organizationRepository.getById(organizationId);
  const slug = org?.slug ?? null;
  orgSlugCache.set(organizationId, { slug, at: Date.now() });
  return slug;
}

/** Tests only. */
export function clearRecordingDisclosureCacheForTests(): void {
  orgSlugCache.clear();
}

/** Is this organization on the disclosure list? Never throws; unknown = false. */
export async function isRecordingDisclosureOnForOrg(organizationId: string | null | undefined): Promise<boolean> {
  if (!organizationId) return false;
  // No lookup at all when the list is empty.
  if (recordingDisclosureOrgSlugs().size === 0) return false;
  try {
    return isRecordingDisclosureOrg(await orgSlugFor(organizationId));
  } catch (error) {
    logger.warn('Recording disclosure: organization lookup failed; treating as off', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * The disclosure for one phone call, or null. Outbound calls that reach this
 * bridge are recorded by Twilio from answer; inbound calls are recorded only
 * while ENABLE_CALL_RECORDING is not "false".
 */
export async function recordingDisclosureForCall(input: {
  organizationId: string | null | undefined;
  language: string | null | undefined;
  direction: 'inbound' | 'outbound';
}): Promise<{ language: DisclosureLanguage } | null> {
  if (input.direction === 'inbound' && process.env.ENABLE_CALL_RECORDING === 'false') return null;
  if (!(await isRecordingDisclosureOnForOrg(input.organizationId))) return null;
  return { language: disclosureLanguage(input.language) };
}

/** One row per patient, source and wording version: the disclosure was delivered. Never throws. */
export async function recordDisclosureDelivered(input: {
  patientId: string;
  source: 'voice' | 'welcome_sms';
  sessionId?: string | null;
}): Promise<void> {
  try {
    const { consentRepository } = await import('../../../../packages/storage/src/repositories/consent-repository');
    const existing = await consentRepository.findActiveForPatient(input.patientId, RECORDING_DISCLOSURE_CONSENT_TYPE);
    if (existing && existing.version === RECORDING_DISCLOSURE_VERSION && existing.source === input.source) return;
    await consentRepository.record({
      patientId: input.patientId,
      type: RECORDING_DISCLOSURE_CONSENT_TYPE,
      version: RECORDING_DISCLOSURE_VERSION,
      source: input.source,
      metadata: input.sessionId ? { sessionId: input.sessionId } : {},
    });
  } catch (error) {
    logger.warn('Recording disclosure: could not store the delivery record', {
      patientId: input.patientId,
      source: input.source,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Listen for Heather actually saying the line, and store that once. Listen-only:
 * it never changes a prompt, a tool or a reply. A call where she never says it
 * leaves no record, which is the point of recording delivery and not intent.
 */
export function attachRecordingDisclosureTracker(
  router: Pick<EventEmitter, 'on'>,
  ctx: { sessionId: string; patientId: string | null | undefined }
): void {
  if (!ctx.patientId) return;
  const patientId = ctx.patientId;
  let stored = false;
  try {
    router.on('response_complete', (data: { fullText?: string } | undefined) => {
      if (stored) return;
      if (!saidRecordingDisclosure(data?.fullText)) return;
      stored = true;
      logger.info('Recording disclosure spoken', {
        callflowEvent: 'recording_disclosure.spoken',
        sessionId: ctx.sessionId,
        patientId,
      });
      void recordDisclosureDelivered({ patientId, source: 'voice', sessionId: ctx.sessionId });
    });
  } catch (error) {
    logger.warn('Recording disclosure tracker not attached (non-blocking)', {
      sessionId: ctx.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
