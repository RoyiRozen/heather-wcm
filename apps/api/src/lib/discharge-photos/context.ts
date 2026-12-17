/**
 * FEATURE_DISCHARGE_PHOTOS: the per-conversation context (prompt block, photo
 * state, summary, sent texts) for SMS turns and calls (plan 3.7 step 9, 3.8
 * step 3). Flag first; lane check; never throws; null when not in the lane or
 * a read fails. The block is built by composeDischargePhotoContext only, the
 * same function the live-call watcher uses, so it has one spelling.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { DEFAULT_PATIENT_TIMEZONE } from '../../../../../packages/storage/src/lib/local-time';
import { toLanguage } from '../../../../../packages/triage/src/discharge-photos/copy';
import {
  isAskEnabled,
  isDischargePhotosEnabled,
  isDischargePhotosLanePatient,
} from '../../../../../packages/triage/src/discharge-photos/eligibility';
import { composeDischargePhotoContext } from '../../../../../packages/triage/src/discharge-photos/prompt-blocks';
import type {
  DischargePhotoContext,
  DischargePhotoPorts,
} from '../../../../../packages/triage/src/discharge-photos/types';

const logger = createLogger('discharge-photos');

/** How many packets the context reads (newest first). */
export const CONTEXT_PACKET_LIMIT = 5;

export async function loadDischargePhotoConversationContext(
  patientId: string | null | undefined,
  opts: { channel: 'sms' | 'voice'; language?: string | null; timeZone?: string; now?: Date },
  ports?: Partial<DischargePhotoPorts>
): Promise<DischargePhotoContext | null> {
  if (!isDischargePhotosEnabled()) return null;
  if (!patientId) return null;
  try {
    const { resolveDischargePhotoPorts } = await import('./ports');
    const p = resolveDischargePhotoPorts(ports);
    const patient = await p.patients.findById(patientId);
    if (!patient) return null;
    if (!(await isDischargePhotosLanePatient(patient, p))) return null;

    const now = opts.now ?? p.now();
    const [packets, chart, timeZone] = await Promise.all([
      p.packets.listForPatient(patientId, { limit: CONTEXT_PACKET_LIMIT }),
      p.chart(patientId),
      opts.timeZone ? Promise.resolve(opts.timeZone) : p.timeZone(patientId).catch(() => DEFAULT_PATIENT_TIMEZONE),
    ]);

    return composeDischargePhotoContext({
      packets,
      chart,
      channel: opts.channel,
      language: toLanguage(opts.language ?? patient.language),
      timeZone: timeZone || DEFAULT_PATIENT_TIMEZONE,
      now,
      askEnabled: isAskEnabled(),
    });
  } catch (error) {
    logger.warn('Discharge photo context could not be loaded', {
      callflowEvent: 'discharge_photos.context_failed',
      patientId,
      channel: opts.channel,
      error: error instanceof Error ? error.name : 'unknown',
    });
    return null;
  }
}
