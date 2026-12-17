/**
 * FEATURE_DISCHARGE_PHOTOS: the two in-process hooks the worker uses without
 * importing the dashboard socket or realtime.ts.
 *
 * - The dashboard emitter (server.ts registers `dashboardEvents`).
 * - Live delivery: the in-process fast path to a live call's watcher
 *   (server.ts registers RealtimeVoiceServer.deliverDischargePhotoUpdate).
 *
 * Both do nothing (and live delivery returns 0) when nothing is registered,
 * e.g. on Vercel or in tests. Neither ever throws.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import type { DischargePhotoUpdateEvent } from '../../../../../packages/triage/src/discharge-photos/types';

const logger = createLogger('discharge-photos');

type Emitter = { emit(event: string, payload: unknown): unknown };
type LiveDelivery = (patientId: string) => number;

let emitter: Emitter | null = null;
let liveDelivery: LiveDelivery | null = null;

export function setDischargePhotoEmitter(next: Emitter | null): void {
  emitter = next;
}

/** Fire-and-forget dashboard event; ids and a status only. */
export function emitDischargePhotoUpdate(event: DischargePhotoUpdateEvent): void {
  if (!emitter) return;
  try {
    emitter.emit(event.type, {
      patientId: event.patientId,
      organizationId: event.organizationId,
      packetId: event.packetId,
      status: event.status,
    });
  } catch (error) {
    logger.warn('Discharge photo dashboard event failed', {
      callflowEvent: 'discharge_photos.emit_failed',
      patientId: event.patientId,
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}

export function setDischargePhotoLiveDelivery(next: LiveDelivery | null): void {
  liveDelivery = next;
}

/** How many live sessions in this process were told to poll now. 0 when none or unregistered. */
export function deliverDischargePhotoToLiveCall(patientId: string): number {
  if (!liveDelivery) return 0;
  try {
    const reached = liveDelivery(patientId);
    return Number.isFinite(reached) ? reached : 0;
  } catch (error) {
    logger.warn('Discharge photo live delivery failed', {
      callflowEvent: 'discharge_photos.live_delivery_failed',
      patientId,
      error: error instanceof Error ? error.name : 'unknown',
    });
    return 0;
  }
}
