/**
 * The end-of-call record fan-out for a phone call: final transcript write, the
 * care-management note (reached vs no-contact), the post-call eval, and every
 * transcript-derived job (safety audit, status summary, Memory V2, last-call
 * summary, ED needs / comprehension / closure / transitions passes, billing
 * refresh).
 *
 * MOVED VERBATIM out of `RealtimeVoiceServer.cleanupSession` (2026-09-25) so
 * the Realtime engine and the GPT-Live engine (`ws/live.ts`) run the SAME
 * post-call jobs. This list grows (new branches add a job here); a second copy
 * for the live engine would have silently missed the next one. Timers, end-
 * reason inference and client teardown stay with each engine — only the
 * record-level outcomes live here. The mechanical edits: `sessionState.*`
 * became `input.*`, and the router history is passed in rather than read.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { runPostCallEval } from '../evals/post-call-eval';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { aiInteractionRepository } from '../../../../packages/storage/src/repositories/ai-interaction-repository';
import { generateCareManagementNote } from '../llm/care-documentation';
import { refreshCurrentBillingMonthForPatient } from '../lib/ccm-billing';
import { emitTranscriptUpdated } from '../lib/escalation-events';
import { runEdNeedsAssessment } from '../../../../packages/scheduler/src/ed-cadence-scheduler';
import { runEdTransitionsPostCall } from '../lib/ed-transitions-post-call';
import { runComprehensionPostCall } from '../lib/teach-back-post-call';
import { maybeDraftClosure } from '../lib/ed-episode/loader';
import { enqueueConversationSafetyAudit } from '../../../../packages/triage/src/conversation-safety-audit';
import { enqueuePatientStatusSummary } from '../../../../packages/triage/src/patient-status-summary';
import { enqueuePatientMemoryV2 } from '../../../../packages/triage/src/patient-memory-v2';
import { writeLastCallSummary } from '../../../../packages/triage/src/last-call-summary';
import { enqueueSdohCapture } from '../../../../packages/triage/src/sdoh-code-capture-runner';
import { runCareLoopsPostContact } from '../lib/care-loops/post-contact';
import { enqueuePatientSummary } from '../lib/patient-summary/worker';
import { assistantTurnsForAudit, auditUnlistedNumbers } from '../lib/where-to-go/audit';
import type { EdWhereToGoInputs } from '../lib/where-to-go';

const logger = createLogger('realtime-ws');

export interface VoiceCallFinalizeInput {
  sessionId: string;
  transcriptId?: string;
  patientId?: string;
  startedAt: Date;
  /** Tags the post-call eval, e.g. `realtime-auto` or `live`. */
  voicePipeline: string;
  /** The call's variant (`teach_back`, `wound_care`, ...), read by the patient summary. */
  callVariant?: string | null;
  /** ED_WHERE_TO_GO: the call's numbers list, for the unlisted-number audit. */
  edWhereToGo?: EdWhereToGoInputs | null;
  /** The router's turn history, as stored on the transcript row. */
  history: Array<{ role: string; content: string; timestamp?: unknown }>;
  /** The router's formatted history, the post-call eval's fallback turns. */
  formattedHistory: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>;
}

/** A real two-way conversation has at least one patient (user) turn. */
export function transcriptHasPatientTurn(messages: unknown): boolean {
  return Array.isArray(messages)
    ? messages.some(
        (message) =>
          message &&
          typeof message === 'object' &&
          'role' in message &&
          (message as { role?: unknown }).role === 'user'
      )
    : false;
}

export async function finalizeVoiceCallRecords(input: VoiceCallFinalizeInput): Promise<void> {
  if (input.transcriptId) {
    try {
      const messages = input.history.map((turn) => ({
        role: turn.role,
        content: turn.content,
        timestamp: turn.timestamp,
      }));

      await transcriptRepository.update(input.transcriptId, messages);
      if (input.patientId) {
        setImmediate(() => emitTranscriptUpdated(input.transcriptId!));
      }

      logger.info('Finalized transcript on realtime session cleanup', {
        sessionId: input.sessionId,
        transcriptId: input.transcriptId,
        messageCount: messages.length,
      });
    } catch (error) {
      logger.error('Failed to finalize transcript during realtime cleanup', error, {
        sessionId: input.sessionId,
        transcriptId: input.transcriptId,
      });
    }
  } else {
    logger.info('No transcriptId on realtime cleanup; nothing to finalize', {
      sessionId: input.sessionId,
    });
  }

  // ED_WHERE_TO_GO: scan Heather's words for a phone number that is not in this
  // call's numbers block. Fire-and-forget: never delays cleanup.
  if (input.edWhereToGo && input.patientId) {
    void auditUnlistedNumbers({
      patientId: input.patientId,
      channel: 'voice',
      turns: assistantTurnsForAudit(input.history as any, input.transcriptId ?? input.sessionId),
      inputs: input.edWhereToGo,
      language: 'en',
    }).catch(() => undefined);
  }

  let reachedPatientFromTranscript = false;

  // Generate care management note if we have a transcript and patient
  if (input.transcriptId && input.patientId) {
    try {
      const transcript = await transcriptRepository.findById(input.transcriptId);
      const patient = await patientRepository.findById(input.patientId);

      if (transcript && patient) {
        const messages = Array.isArray(transcript.messages) ? transcript.messages : [];
        // A real two-way conversation has at least one patient (user) turn. If
        // Heather spoke but the patient never responded, the call reached a
        // voicemail / answering machine (or wasn't picked up) — log it as an
        // unreachable attempt, NOT a completed call.
        const hasPatientTurn = transcriptHasPatientTurn(messages);
        const hasAssistantTurn = messages.some((m: any) => m.role === 'assistant');
        const hasConversation = hasPatientTurn || hasAssistantTurn;
        const reachedPatient = hasPatientTurn;
        reachedPatientFromTranscript = reachedPatient;

        if (hasConversation) {
          logger.info('Generating care management note', {
            sessionId: input.sessionId,
            patientId: input.patientId,
            transcriptId: input.transcriptId,
            reachedPatient,
          });

          const note = await generateCareManagementNote({
            patient,
            transcript,
            channel: 'voice',
            outcome: reachedPatient ? 'completed' : 'no-contact',
            // Heather spoke but the patient never did (voicemail, machine, silence).
            noContactReason: reachedPatient ? undefined : 'no_response',
            startedAt: input.startedAt,
            endedAt: new Date(),
            careManagerName: 'AI Care Companion',
          });

          await aiInteractionRepository.create({
            patientId: input.patientId,
            interactionType: 'care_mgmt_followup',
            channel: 'voice',
            // Voicemail / no patient response is not a completed call — mark it
            // as an unreachable attempt so the dashboard reads it as incomplete.
            status: reachedPatient ? 'completed' : 'patient_unreachable',
            summary: note,
            clinicalFlags: null,
            sentiment: null,
            startedAt: input.startedAt,
            endedAt: new Date(),
          });

          logger.info('Care management note saved', {
            sessionId: input.sessionId,
            patientId: input.patientId,
            status: reachedPatient ? 'completed' : 'patient_unreachable',
          });
        }
      }
    } catch (error) {
      logger.error('Failed to generate care management note', error, {
        sessionId: input.sessionId,
      });
      // Don't throw - cleanup should continue even if note generation fails
    }
  }

  // Automated post-call eval (flag-gated, off by default). Fire-and-forget so
  // cleanup is never blocked by judge latency; runPostCallEval is fully
  // self-guarded and tags the result with the call's voice pipeline + latency.
  void runPostCallEval({
    sessionId: input.sessionId,
    transcriptId: input.transcriptId,
    patientId: input.patientId,
    voicePipeline: input.voicePipeline,
    durationMs: Date.now() - input.startedAt.getTime(),
    fallbackTurns: input.formattedHistory,
  });

  if (input.transcriptId && input.patientId) {
    // No patient words = nothing to audit: the audit judges Heather's handling
    // of what the patient said.
    if (transcriptHasPatientTurn(input.history)) {
      void enqueueConversationSafetyAudit({
        transcriptId: input.transcriptId,
        patientId: input.patientId,
        sessionId: input.sessionId,
        channel: 'voice',
      }).catch((error) => {
        logger.error('Failed to enqueue conversation safety audit', error, {
          sessionId: input.sessionId,
          transcriptId: input.transcriptId,
          patientId: input.patientId,
        });
      });
    } else {
      logger.info('Conversation safety audit skipped: no patient turn', {
        sessionId: input.sessionId,
        transcriptId: input.transcriptId,
      });
    }
    if (reachedPatientFromTranscript) {
      void enqueuePatientStatusSummary({
        transcriptId: input.transcriptId,
        patientId: input.patientId,
        channel: 'voice',
      }).catch((error) => {
        logger.error('Failed to enqueue patient status summary', error, {
          sessionId: input.sessionId,
          transcriptId: input.transcriptId,
          patientId: input.patientId,
        });
      });
      void enqueuePatientMemoryV2({
        transcriptId: input.transcriptId,
      }).catch((error) => {
        logger.error('Failed to enqueue Patient Memory V2 extraction', error, {
          sessionId: input.sessionId,
          transcriptId: input.transcriptId,
          patientId: input.patientId,
        });
      });
      // Fast, bounded continuity note for the NEXT call. Independent of the
      // heavier Memory V2 extraction so it's ready quickly and never blocks teardown.
      void writeLastCallSummary({
        transcriptId: input.transcriptId,
      }).catch((error) => {
        logger.error('Failed to write last-call summary', error, {
          sessionId: input.sessionId,
          transcriptId: input.transcriptId,
          patientId: input.patientId,
        });
      });
      // Block 27: structured needs assessment + cadence decision after every
      // ED contact (no-op for HF patients; rides the same post-call fan-out).
      void runEdNeedsAssessment({ transcriptId: input.transcriptId }).catch((error) => {
        logger.error('Failed to run ED needs assessment', error, {
          sessionId: input.sessionId,
          transcriptId: input.transcriptId,
          patientId: input.patientId,
        });
      });
      // ED transitions (FEATURE_ED_TRANSITIONS): the ONE post-contact pass —
      // requirement sync, missed reopen, payer routing, teach-back second
      // reader. No-op unless the flag is on and the patient is on the lane.
      // callVariant/purpose are not carried on sessionState at teardown, so
      // the pass reads the teach-back call type from the transcript instead.
      // ED comprehension (FEATURE_ED_COMPREHENSION): score this contact's
      // attempt rows with the independent reader. Its OWN pass, because the
      // transitions pass above is gated on a flag the wcm-pilot runtime
      // forbids outright. Fire-and-forget like its sibling: scoring is
      // bookkeeping and must never cost the patient their call.
      void runComprehensionPostCall({
        patientId: input.patientId,
        transcriptId: input.transcriptId,
      }).catch((error) => {
        logger.error('Failed to run the ED comprehension post-call pass', error, {
          sessionId: input.sessionId,
          transcriptId: input.transcriptId,
          patientId: input.patientId,
        });
      });
      // FEATURE_SDOH_CODE_CAPTURE: queue the SDOH code-bank reasoning pass
      // (suggestions only; no-op when the flag is off). Fire-and-forget.
      void enqueueSdohCapture({
        transcriptId: input.transcriptId,
        patientId: input.patientId,
        channel: 'voice',
      }).catch((error) => {
        logger.error('Failed to enqueue SDOH code capture', error, {
          sessionId: input.sessionId,
          transcriptId: input.transcriptId,
          patientId: input.patientId,
        });
      });
      // FEATURE_PATIENT_SUMMARY: queue the after-call summary text for the
      // patient. Flag first; fire-and-forget.
      void enqueuePatientSummary({
        transcriptId: input.transcriptId,
        patientId: input.patientId,
        channel: 'voice',
        sessionId: input.sessionId,
        callVariant: input.callVariant ?? null,
        endedAt: new Date(),
      }).catch((error) => {
        logger.error('Failed to enqueue the patient summary', error, {
          sessionId: input.sessionId,
          transcriptId: input.transcriptId,
          patientId: input.patientId,
        });
      });
      // FEATURE_ED_EPISODE_TRACKING: draft the closure note for human review
      // when the adaptive plan says the episode is done. Never throws.
      void maybeDraftClosure(input.patientId);

      void runEdTransitionsPostCall({
        patientId: input.patientId,
        transcriptId: input.transcriptId,
        channel: 'voice',
      }).catch((error) => {
        logger.error('Failed to run the ED transitions post-call pass', error, {
          sessionId: input.sessionId,
          transcriptId: input.transcriptId,
          patientId: input.patientId,
        });
      });
      // Close the loop (C5.5): care-loop bookkeeping after every reached call
      // (no-op unless FEATURE_CARE_LOOPS + lane). Fire-and-forget; never throws.
      void runCareLoopsPostContact({
        patientId: input.patientId,
        transcriptId: input.transcriptId,
        channel: 'voice',
      });
    } else {
      logger.info('Skipping transcript-derived patient state jobs for unreachable voice call', {
        sessionId: input.sessionId,
        transcriptId: input.transcriptId,
        patientId: input.patientId,
      });
    }
    void refreshCurrentBillingMonthForPatient(input.patientId);
  }
}
