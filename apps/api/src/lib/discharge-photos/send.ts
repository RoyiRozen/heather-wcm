/**
 * FEATURE_DISCHARGE_PHOTOS: every outbound text of the feature except the
 * webhook's own ack (plan 3.7 step 10).
 *
 * Order: opt-out first, then the demo dial guard through ports.demoGuard
 * (the real port runs assertAutomatedContactAllowed, or the 300 ms
 * assertAutomatedContactAllowedForSafetyPath variant for an `ack`), then the
 * send, then the outbound `messages` row.
 *
 * - `followup`: ports.sms.send with retry.
 * - `request`: ONE try with a short timeout (default REQUEST_TEXT_TIMEOUT_MS),
 *   because it runs inside a 6 s voice tool call; a timeout returns 'timeout'.
 * - `ack`: one try.
 *
 * Never touches transcripts (they are overwritten whole and would race with
 * the webhook; continuity comes from the "texts you already sent" lines).
 * Never throws. Logs carry ids, the kind and the result only: never the body,
 * the phone number or any fact.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import type { Patient } from '../../../../../packages/storage/src/schema';
import {
  REQUEST_TEXT_TIMEOUT_MS,
  type DischargePhotoPorts,
} from '../../../../../packages/triage/src/discharge-photos/types';

const logger = createLogger('discharge-photos');

export type DischargePhotoSendResult = 'sent' | 'blocked' | 'skipped_opt_out' | 'failed' | 'timeout';

export async function sendDischargePhotoText(
  i: {
    patient: Pick<Patient, 'id' | 'phone' | 'organizationId' | 'optOutAt'>;
    to?: string;
    body: string;
    kind: 'ack' | 'request' | 'followup';
    voiceTimeoutMs?: number;
    /**
     * A follow-up still inside the reply window answers photos the patient
     * just texted in: a reply, not outreach (the worker sets this).
     */
    reply?: boolean;
  },
  partialPorts?: Partial<DischargePhotoPorts>
): Promise<DischargePhotoSendResult> {
  const patientId = i.patient.id;
  const done = (result: DischargePhotoSendResult): DischargePhotoSendResult => {
    const log = result === 'sent' ? logger.info.bind(logger) : logger.warn.bind(logger);
    log('Discharge photo text', {
      callflowEvent: 'discharge_photos.text',
      patientId,
      kind: i.kind,
      result,
    });
    return result;
  };

  try {
    const { resolveDischargePhotoPorts } = await import('./ports');
    const ports = resolveDischargePhotoPorts(partialPorts);

    if (i.patient.optOutAt) return done('skipped_opt_out');

    const to = (i.to ?? i.patient.phone ?? '').trim();
    const body = typeof i.body === 'string' ? i.body : '';
    if (!to || !body.trim()) return done('failed');

    // Contact hook (assertAutomatedContactAllowed). Replies use the
    // safety-path variant, which an admin's per-patient outreach stop (0123)
    // never blocks: the ack, a follow-up inside the reply window, and the
    // request text Heather sends while the patient is on a call with her. The
    // safety-path variant fails open by design; every other text fails closed.
    const safetyPath = i.kind === 'ack' || i.kind === 'request' || i.reply === true;
    let allowed: boolean;
    try {
      allowed = await ports.demoGuard({
        patientId,
        organizationId: i.patient.organizationId ?? null,
        to,
        safetyPath,
      });
    } catch {
      allowed = safetyPath;
    }
    if (!allowed) return done('blocked');

    let result: 'sent' | 'failed' | 'timeout';
    try {
      result =
        i.kind === 'request'
          ? await ports.sms.send({
              to,
              body,
              retry: false,
              timeoutMs: i.voiceTimeoutMs ?? REQUEST_TEXT_TIMEOUT_MS,
            })
          : await ports.sms.send({ to, body, retry: i.kind === 'followup' });
    } catch {
      result = 'failed';
    }

    // A timed-out request text usually still lands (it is not retried), so it
    // is recorded like a sent one; Heather then knows it went out.
    if (result === 'sent' || result === 'timeout') {
      try {
        await ports.messages.createOutbound({ patientId, content: body, at: ports.now() });
      } catch (error) {
        logger.warn('Discharge photo outbound message row failed', {
          callflowEvent: 'discharge_photos.message_row_failed',
          patientId,
          kind: i.kind,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
    return done(result);
  } catch (error) {
    logger.warn('Discharge photo text errored', {
      callflowEvent: 'discharge_photos.text_error',
      patientId,
      kind: i.kind,
      error: error instanceof Error ? error.name : 'unknown',
    });
    return 'failed';
  }
}
