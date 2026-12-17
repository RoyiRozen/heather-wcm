/**
 * Mid-call transfer (`reroute_call` → the router's `reroute_requested`): resolve
 * the target number, run the demo dial guard, redirect the live Twilio call
 * with <Dial>, mark the session, and annotate the escalation that caused it.
 *
 * MOVED VERBATIM out of the Realtime engine's `reroute_requested` handler
 * (2026-09-25) so both phone engines transfer through the same code. Returns
 * the target kind when the call was redirected, or null when it was not (no
 * callSid, or blocked by the demo dial guard) — in which case the patient
 * stays on the line with Heather. Errors propagate to the caller, which logs
 * them exactly as before.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { streamingSessionRepository } from '../../../../packages/storage/src/repositories/streaming-session-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { systemSettingsRepository } from '../../../../packages/storage/src/repositories/system-settings-repository';

import { voiceStreamRegistry } from '../lib/voice-stream-resume';

const logger = createLogger('realtime-ws');

export interface VoiceCallTransferInput {
  sessionId: string;
  patientId?: string;
  transcriptId?: string;
  target?: string;
  reason?: string;
}

export async function executeVoiceCallTransfer(
  input: VoiceCallTransferInput
): Promise<string | null> {
  // Find session in DB to get callSid
  const session = await streamingSessionRepository.findById(input.sessionId);
  if (!session || !session.callSid) {
    logger.error('Cannot reroute: Session or CallSid not found', {
      sessionId: input.sessionId,
    });
    return null;
  }

  // CC-9 target resolution:
  //  - 'ed_follow_up_office' → the configured ED follow-up office number
  //    (system setting, D-7), falling back to the care team when unset.
  //  - 'call_center' → the configured call-center number, falling back
  //    to the care team when unset.
  //  - 'care_team' → the patient org's on-call roster (first available
  //    entry by tier, same availability rules as paging), falling back to
  //    the legacy global on-call clinician.
  let clinicianPhone: string | null = null;
  let targetKind =
    input.target === 'ed_follow_up_office' || input.target === 'call_center'
      ? input.target
      : 'care_team';

  // Records that the requested target was unset and the call fell back.
  // Logged AND annotated onto the escalation: a transfer that quietly
  // landed on the care-team roster instead of the ED follow-up office
  // looks identical to a successful ED transfer in the study record, so
  // the fallback has to be visible to whoever reviews the escalation.
  let fallbackFrom: string | null = null;

  if (targetKind === 'ed_follow_up_office') {
    clinicianPhone = await systemSettingsRepository.getEdFollowUpOfficePhone();
    if (!clinicianPhone) {
      logger.warn('ED follow-up office number not configured; transferring to care team', {
        sessionId: input.sessionId,
      });
      fallbackFrom = 'ed office unset';
      targetKind = 'care_team';
    }
  } else if (targetKind === 'call_center') {
    clinicianPhone = await systemSettingsRepository.getCallCenterPhone();
    if (!clinicianPhone) {
      logger.warn('Call center number not configured; transferring to care team', {
        sessionId: input.sessionId,
      });
      fallbackFrom = 'call center unset';
      targetKind = 'care_team';
    }
  }

  // Reused by the demo dial guard below so it needs no lookup of its own.
  let transferPatientOrganizationId: string | null = null;

  if (!clinicianPhone) {
    try {
      const patient = input.patientId
        ? await patientRepository.findById(input.patientId)
        : null;
      transferPatientOrganizationId = patient?.organizationId ?? null;
      if (patient?.organizationId) {
        const roster = await systemSettingsRepository.getOnCallCliniciansForOrg(
          patient.organizationId
        );
        const { buildPagingTiers } = await import(
          '../../../../packages/triage/src/escalation-paging'
        );
        const tiers = buildPagingTiers(roster, 'urgent', new Date());
        clinicianPhone = tiers[0]?.[0]?.phone ?? null;
      }
    } catch (rosterError) {
      logger.warn('Org roster lookup failed for transfer; using global on-call', {
        sessionId: input.sessionId,
        error: rosterError instanceof Error ? rosterError.message : String(rosterError),
      });
    }
  }
  if (!clinicianPhone) {
    clinicianPhone = await systemSettingsRepository.getOnCallClinicianPhone();
  }

  // Demo-org dial guard (FEATURE_CALL_TRANSFER): a <Dial> to a transfer
  // target is an automated outbound leg to a THIRD PARTY, so for the
  // `demo` organization it must be on DEMO_ALLOWED_PHONES too. Logged
  // and abandoned — the patient stays on the line with Heather.
  //
  // SAFETY PATH: bounded to 300 ms and resolving to ALLOW on timeout, so
  // a slow database can never delay or drop a live transfer while the
  // patient waits on the line. The organization id comes from the patient
  // row already read above — the guard adds no lookup of its own.
  {
    const { assertAutomatedContactAllowedForSafetyPath } = await import(
      '../../../../packages/storage/src/lib/outbound-dial-target'
    );
    const transferGuard = await assertAutomatedContactAllowedForSafetyPath({
      patientId: input.patientId,
      organizationId: transferPatientOrganizationId,
      to: clinicianPhone,
    });
    if (!transferGuard.allowed) {
      logger.warn('Call transfer blocked by the demo dial guard', {
        callflowEvent: 'voice.transfer.blocked',
        sessionId: input.sessionId,
        callSid: session.callSid,
        targetKind,
        reason: transferGuard.reason,
      });
      return null;
    }
  }

  logger.info('Rerouting call', {
    callflowEvent: 'voice.transfer.initiated',
    sessionId: input.sessionId,
    callSid: session.callSid,
    targetKind,
  });

  // Use VoiceClient instance from the server if available, or create a temporary one
  // Looking at server.ts, voiceRoutes uses a voiceClient.
  // In this class, we might need a reference or import createVoiceClient.
  // Let's import createVoiceClient at the top if needed.
  const { createVoiceClient } = await import(
    '../../../../packages/transport/src/voice-client'
  );
  const voiceClient = createVoiceClient();

  // Generate TwiML for redirection
  const holdCopy =
    targetKind === 'call_center'
      ? 'Please hold while I connect you to our call center.'
      : targetKind === 'ed_follow_up_office'
        ? 'Please hold while I connect you to the emergency department follow-up office.'
        : 'Please hold while I connect you to our clinical team.';
  const dialTwiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Joanna">${holdCopy}</Say>
  <Dial>${clinicianPhone}</Dial>
</Response>`;

  // Update the active call. Recorded first: the stream ending now is a
  // transfer, never a break to resume (or a hangup to answer with).
  voiceStreamRegistry.markServerEnded(input.sessionId, 1000, 'rerouted');
  await voiceClient.updateCall(session.callSid, dialTwiml);

  // Update session status
  await streamingSessionRepository.update(input.sessionId, {
    status: 'completed', // Or a new status like 'rerouted' if we added it
    endedAt: new Date(),
  });

  logger.info('✅ Call successfully rerouted', {
    sessionId: input.sessionId,
    callSid: session.callSid,
  });

  // Annotate the escalation that triggered the transfer (best-effort):
  // latest escalation on this call's transcript gets a transfer note.
  if (input.transcriptId) {
    try {
      const { escalationRepository } = await import(
        '../../../../packages/storage/src/repositories/escalation-repository'
      );
      const rows = await escalationRepository.findByTranscriptId(input.transcriptId);
      const latest = rows[0];
      if (latest) {
        await escalationRepository.appendSystemNote(
          latest.id,
          `transfer_initiated (${targetKind}${fallbackFrom ? ` — ${fallbackFrom}` : ''}) — ${
            input.reason ?? 'no reason recorded'
          }`
        );
      }
    } catch (annotateError) {
      logger.warn('Failed to annotate escalation with transfer note', {
        sessionId: input.sessionId,
        error:
          annotateError instanceof Error ? annotateError.message : String(annotateError),
      });
    }
  }

  return targetKind;
}
