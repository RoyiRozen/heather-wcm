/**
 * Protocol Executor
 *
 * Executes only ready graph nodes:
 *   1. Nodes must be pending, unblocked, and scheduledAt <= now
 *   2. SMS nodes complete inline and can unblock downstream nodes
 *   3. Call nodes stop execution until the Twilio webhook records the outcome
 *   4. Cron is a safety net that resumes any due protocol graph
 */

import cron from 'node-cron';
import { isSchedulerLeader } from '../../storage/src/lib/scheduler-leader';
import { patientProtocolRepository } from '../../storage/src/repositories/patient-protocol-repository';
import {
  assertAutomatedContactAllowed,
  resolveOutboundDialTarget,
  type AutomatedContactBlockedReason,
} from '../../storage/src/lib/outbound-dial-target';
import { interactionChecklistRepository } from '../../storage/src/repositories/interaction-checklist-repository';
import { escalationRepository } from '../../storage/src/repositories/escalation-repository';
import { createSMSClient } from '../../transport/src/sms-client';
import { createVoiceClient } from '../../transport/src/voice-client';
import { createLogger } from '../../common/src/logger';
import { processDueConversationSafetyAudits } from '../../triage/src/conversation-safety-audit';
import { processDuePatientStatusSummaries } from '../../triage/src/patient-status-summary';
import { db } from '../../storage/src/db';
import {
  patientProtocols,
  protocolTemplates,
  interactionChecklists,
  patients,
  scheduledProtocolTouchpoints,
} from '../../storage/src/schema';
import {
  getTouchpointDefinition,
  MAX_PATIENT_CALLS_PER_LOCAL_DAY,
} from '../../storage/src/lib/protocol-graph';
import { addLocalDaysAtHour, DEFAULT_CALL_WINDOW } from '../../storage/src/lib/local-time';
import { isOutreachOnHold } from '../../storage/src/lib/outreach-hold';
import { amdSkipPatientFor } from '../../storage/src/lib/amd-skip-patient';
import { isPatientOutreachStopped } from '../../storage/src/lib/patient-outreach-stop';
import { hasAntibioticOnRecord } from '../../storage/src/lib/antibiotic-on-record';
import { personalizeGreeting } from './personalize-greeting';
import { eq, and, sql } from 'drizzle-orm';
import type { ProtocolTouchpoint, PatientProtocol, Patient, ChecklistItemDefinition } from '../../storage/src/schema';
import { checkAdaptationBeforeExecution } from './adaptation-rules';
import { processDueCadenceRecommendations } from './cadence-recommendation';
import { generateGraduationHandoff } from './graduation-handoff';
import { protocolTemplateRepository } from '../../storage/src/repositories/protocol-template-repository';
import { isEdSafetyOpsEnabled, isEdTeachbackOnePassEnabled } from '../../triage/src/ed-pilot/settings';
import { edAlertRowDecision, isEdAlertPresetKey } from '../../triage/src/ed-pilot/alert-routing';
import { buildEdHoursLine, isEdHoursExemptTouchpoint, nextEdWindowStart } from '../../triage/src/ed-pilot/hours';
import { isPatientWithinEdActiveHours, resolveEdHoursContext } from '../../triage/src/ed-pilot/hours-runtime';
import { composeEdDay1Text, edDay1BaseText, isEdDay1TextPurpose } from '../../triage/src/ed-pilot/day1-text';
import { patientAllowsTexts } from '../../triage/src/ed-pilot/safety-texts';

const logger = createLogger('protocol-executor');

// Doc 11 PR-2: runtime side of the ≤2 calls/patient/local-day ceiling. Dark
// until FEATURE_PROTOCOL_SCHEDULING_V2 is enabled (same flag as the
// patient-local scheduling in patient-protocol-repository).
const TRUE_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);
function isProtocolSchedulingV2Enabled(): boolean {
  return TRUE_FLAG_VALUES.has(
    (process.env.FEATURE_PROTOCOL_SCHEDULING_V2 || '').trim().toLowerCase()
  );
}

/**
 * Returns true when the call may proceed; otherwise defers the touchpoint to
 * the next local day's window start and returns false. Dependency-gated
 * retries (dependencyId set) are attempts of the same contact and exempt.
 */
async function passesDailyCallCap(tp: {
  scheduledTouchpoint: { id: string; dependencyId: string | null };
  patientProtocol: { id: string };
  patient: { id: string };
}): Promise<boolean> {
  if (!isProtocolSchedulingV2Enabled()) return true;
  if (tp.scheduledTouchpoint.dependencyId) return true;
  try {
    const timeZone = await patientProtocolRepository.resolveSchedulingTimeZone(
      tp.patientProtocol.id
    );
    const now = new Date();
    const callsToday = await patientProtocolRepository.countPatientCallTouchpointsOnLocalDay(
      tp.patient.id,
      now,
      timeZone
    );
    if (callsToday < MAX_PATIENT_CALLS_PER_LOCAL_DAY) return true;
    const deferredTo = addLocalDaysAtHour(
      now,
      1,
      DEFAULT_CALL_WINDOW.startHourLocal,
      0,
      timeZone
    );
    await patientProtocolRepository.rescheduleTouchpoint(
      tp.scheduledTouchpoint.id,
      deferredTo
    );
    logger.info('Daily call cap reached — touchpoint deferred to next window', {
      touchpointId: tp.scheduledTouchpoint.id,
      patientId: tp.patient.id,
      callsToday,
      deferredTo: deferredTo.toISOString(),
      timeZone,
    });
    return false;
  } catch (error) {
    // The cap is a guardrail, never a blocker: on lookup failure, allow.
    logger.warn('Daily call cap check failed — allowing call', {
      touchpointId: tp.scheduledTouchpoint.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

/**
 * ED pilot program (PLAN 6.6.1, D8, behind ED_SAFETY_OPS): is this touchpoint
 * for a patient on an ED protocol? A keyed ED diagnosis on the row, or an `ed_*`
 * preset on this protocol's template (wound care excluded). HF patients pay no
 * lookup. Never throws (a failed lookup reads as not ED: today's behavior).
 */
async function isEdProtocolTouchpoint(tp: {
  patientProtocol: { templateId?: string | null };
  patient: { edDiagnosis?: string | null; conditionRoute?: string | null };
}): Promise<boolean> {
  const row = edAlertRowDecision(tp.patient);
  if (row.kind === 'ed') return true;
  if (row.kind !== 'check_preset' || !tp.patientProtocol.templateId) return false;
  try {
    const template = await protocolTemplateRepository.findById(tp.patientProtocol.templateId);
    return isEdAlertPresetKey(template?.presetKey);
  } catch {
    return false;
  }
}

/**
 * ED pilot program (PLAN 6.6.1, D8, behind ED_SAFETY_OPS): an ED call or text
 * that comes due outside the ED active hours (default 9am to 9pm patient local)
 * waits for the next window start. It is rescheduled, never skipped and never
 * left to expire past SCHEDULER_MAX_OVERDUE_MINUTES. The RA-started in-ED
 * session and safety texts are exempt. Returns true when it deferred.
 */
async function deferEdTouchpointOutsideHours(
  tp: {
    scheduledTouchpoint: { id: string };
    patientProtocol: { id: string; templateId?: string | null };
    patient: Patient;
  },
  definition: { purpose?: string | null; callVariant?: string | null; channel?: string | null }
): Promise<boolean> {
  if (!isEdSafetyOpsEnabled()) return false;
  if (isEdHoursExemptTouchpoint({ purpose: definition.purpose, callVariant: definition.callVariant })) return false;
  if (!(await isEdProtocolTouchpoint(tp))) return false;
  try {
    const now = new Date();
    const { within, context } = await isPatientWithinEdActiveHours(tp.patient, now);
    if (within) return false;
    const deferredTo = nextEdWindowStart(now, context.timeZone, context.hours);
    await patientProtocolRepository.rescheduleTouchpoint(tp.scheduledTouchpoint.id, deferredTo);
    logger.info('ED touchpoint outside the ED active hours: waits for the next window start', {
      callflowEvent: 'ed_hours.deferred',
      touchpointId: tp.scheduledTouchpoint.id,
      patientId: tp.patient.id,
      channel: definition.channel ?? null,
      purpose: definition.purpose ?? null,
      deferredTo: deferredTo.toISOString(),
      timeZone: context.timeZone,
    });
    return true;
  } catch (error) {
    // Never block a touchpoint on a failed hours lookup.
    logger.warn('ED hours check failed; the touchpoint goes ahead', {
      touchpointId: tp.scheduledTouchpoint.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

let smsClient: ReturnType<typeof createSMSClient> | undefined;
let voiceClient: ReturnType<typeof createVoiceClient> | undefined;

function getSMSClient() {
  if (!smsClient) smsClient = createSMSClient();
  return smsClient;
}

function getVoiceClient() {
  if (!voiceClient) {
    const rawBaseUrl = process.env.BASE_URL || 'http://localhost:3000';
    voiceClient = createVoiceClient(undefined, rawBaseUrl.replace(/\/+$/, ''));
  }
  return voiceClient;
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN ENTRY POINTS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Execute all ready nodes for a protocol until a call node is initiated
 * or no more ready work exists.
 */
export async function executeProtocolSequence(
  patientProtocolId: string,
): Promise<{
  executed: number;
  errors: number;
  waitingForCall: boolean;
}> {
  logger.info('Starting protocol graph execution', { patientProtocolId });

  let executed = 0;
  let errors = 0;

  try {
    // Only ACTIVE protocols may dial or text. The safety-net cron already
    // filters on status, but this entry point is also reached from the Twilio
    // outcome webhook (continueProtocolSequence) and dashboard triggers, so a
    // protocol paused/cancelled mid-call — e.g. by the admin bulk pause — must
    // stop here rather than fire its next touchpoint.
    const protocol = await patientProtocolRepository.findById(patientProtocolId);
    if (!protocol || protocol.status !== 'active') {
      logger.info('Skipping protocol execution: protocol is not active', {
        patientProtocolId,
        status: protocol?.status ?? 'missing',
      });
      return { executed: 0, errors: 0, waitingForCall: false };
    }
    // Admin "Stop all calls & texts" (global outreach hold) — nothing dials or
    // texts while it is set, whatever the protocol status. Touchpoints stay
    // pending; the safety net re-checks every minute after the hold is lifted.
    if (await isOutreachOnHold()) {
      logger.warn('Skipping protocol execution: global outreach hold is active', {
        patientProtocolId,
      });
      return { executed: 0, errors: 0, waitingForCall: false };
    }

    // ED pilot program (6.6.1, R2 P2-3): a touchpoint this pass already handled
    // that comes back ready (an ED hours deferral, a skip or reschedule that did
    // not persist) stops the pass: never a loop. The next minute's pass looks
    // again. Pure, no I/O; every lane.
    const handledThisPass = new Set<string>();
    while (true) {
      const readyTouchpoints = await patientProtocolRepository.findReadyTouchpointsWithContext(patientProtocolId);

      if (readyTouchpoints.length === 0) {
        logger.info('No ready protocol touchpoints to execute', { patientProtocolId });
        break;
      }

      const tp = readyTouchpoints[0];
      if (handledThisPass.has(tp.scheduledTouchpoint.id)) {
        logger.warn('Protocol touchpoint still ready after this pass handled it; stopping the pass', {
          callflowEvent: 'protocol_sequence.touchpoint_still_ready',
          patientProtocolId,
          touchpointId: tp.scheduledTouchpoint.id,
        });
        break;
      }
      handledThisPass.add(tp.scheduledTouchpoint.id);
      try {
        const definition = getTouchpointDefinition(tp.scheduledTouchpoint, tp.touchpoint || undefined);

        // ED pilot program (6.6.1): outside the ED hours an ED call or text
        // waits for the next window start (rescheduled, so it is not ready now).
        if (await deferEdTouchpointOutsideHours(tp, definition)) {
          continue;
        }

        if (definition.channel === 'sms') {
          await executeTouchpoint(tp.scheduledTouchpoint, tp.touchpoint, tp.patientProtocol, tp.patient);
          executed++;
          continue;
        }

        if (definition.channel === 'call') {
          if (!(await passesDailyCallCap(tp))) {
            continue; // deferred to the next local calling window
          }
          await executeTouchpoint(tp.scheduledTouchpoint, tp.touchpoint, tp.patientProtocol, tp.patient);
          executed++;
          logger.info('Call initiated, waiting for Twilio outcome', {
            patientProtocolId,
            touchpointId: tp.scheduledTouchpoint.id,
          });
          return { executed, errors, waitingForCall: true };
        }
      } catch (error) {
        errors++;
        logger.error('Failed to execute touchpoint in sequence', {
          touchpointId: tp.scheduledTouchpoint.id,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
        await patientProtocolRepository.markTouchpointExecuted(tp.scheduledTouchpoint.id, {
          executedAt: new Date().toISOString(),
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }

    await markProtocolCompleteIfDone(patientProtocolId);
    return { executed, errors, waitingForCall: false };
  } catch (error) {
    logger.error('Error in protocol sequence', error);
    return { executed, errors: errors + 1, waitingForCall: false };
  }
}

/**
 * Continue protocol execution after a call outcome is received.
 */
export async function continueProtocolSequence(
  patientProtocolId: string,
  callOutcome: string
): Promise<void> {
  logger.info('Continuing protocol graph after call outcome', {
    patientProtocolId,
    callOutcome,
  });

  const escalation = await patientProtocolRepository.checkEscalation(patientProtocolId);
  if (escalation.shouldEscalate) {
    logger.warn('Protocol escalation threshold reached', {
      patientProtocolId,
      reason: escalation.action?.reason,
      attemptCount: escalation.action?.attemptCount,
    });
    await createExhaustedEscalation(patientProtocolId);
  }

  const protocol = await patientProtocolRepository.findById(patientProtocolId);
  if (protocol) {
    const readyTouchpoints = await patientProtocolRepository.findReadyTouchpoints(
      patientProtocolId
    );
    const nextTouchpoint = readyTouchpoints[0];
    if (nextTouchpoint) {
      const definition = getTouchpointDefinition(
        nextTouchpoint.scheduledTouchpoint,
        nextTouchpoint.touchpoint || undefined
      );
      await checkAdaptationBeforeExecution(
        protocol.patientId,
        patientProtocolId,
        definition,
        nextTouchpoint.scheduledTouchpoint.id
      );
    }
  }

  await executeProtocolSequence(patientProtocolId);
  await markProtocolCompleteIfDone(patientProtocolId);
}

// ─────────────────────────────────────────────────────────────────────────────
// TOUCHPOINT EXECUTION
// ─────────────────────────────────────────────────────────────────────────────

async function executeTouchpoint(
  scheduledTouchpoint: any,
  touchpoint: ProtocolTouchpoint | null,
  patientProtocol: PatientProtocol,
  patient: Patient
): Promise<void> {
  const definition = getTouchpointDefinition(scheduledTouchpoint, touchpoint || undefined);

  logger.info('Executing touchpoint', {
    touchpointId: definition.templateTouchpointId || definition.id,
    scheduledTouchpointId: scheduledTouchpoint.id,
    patientId: patient.id,
    channel: definition.channel,
    purpose: definition.purpose,
  });

  const adaptation = await checkAdaptationBeforeExecution(
    patient.id,
    patientProtocol.id,
    definition,
    scheduledTouchpoint.id
  );

  if (!adaptation.shouldProceed) {
    logger.info('Skipping touchpoint due to adaptation rules', {
      scheduledTouchpointId: scheduledTouchpoint.id,
      patientProtocolId: patientProtocol.id,
      decision: adaptation.decision.action,
      reason: adaptation.decision.reason,
    });
    await patientProtocolRepository.skipTouchpoint(
      scheduledTouchpoint.id,
      adaptation.decision.reason
    );
    return;
  }

  if (definition.purpose === 'ed_antibiotic_completion_call') {
    const onRecord = await hasAntibioticOnRecord(patient.id);
    if (!onRecord) {
      logger.info('Skipping antibiotic-completion touchpoint: no antibiotic on record', {
        scheduledTouchpointId: scheduledTouchpoint.id,
        patientId: patient.id,
      });
      await patientProtocolRepository.skipTouchpoint(
        scheduledTouchpoint.id,
        'no_antibiotic_on_record'
      );
      return;
    }
  }

  // Nov 4, 2026 (double text at enrollment): two passes can reach the same text
  // at once (the immediate pass after enrollment and the every-minute scheduler,
  // or the cron and the in-process interval). Only the pass that claims it sends.
  if (definition.channel === 'sms' && !(await patientProtocolRepository.claimTouchpointForSend(scheduledTouchpoint.id))) {
    logger.info('Protocol SMS already claimed by another pass; not sending it again', {
      callflowEvent: 'protocol_sms.already_claimed',
      scheduledTouchpointId: scheduledTouchpoint.id,
      patientId: patient.id,
      purpose: definition.purpose,
    });
    return;
  }

  // Create the interaction checklist. Call touchpoints ALWAYS get one — even
  // when they carry no expected items — because the checklist is what links the
  // call record to its scheduled touchpoint. That link is what lets the Twilio
  // status webhook record the outcome and run the retry ladder on a missed /
  // voicemail call. Without it, ad-hoc calls scheduled from the calendar (which
  // carry no checklist items) would dial once and never retry. SMS keeps the
  // prior behavior (checklist only when there are items).
  const checklistItems = (definition.checklistItems as ChecklistItemDefinition[]) || [];
  let checklistId: string | undefined;

  if (checklistItems.length > 0 || definition.channel === 'call') {
    const checklist = await interactionChecklistRepository.createFromTouchpoint(
      patient.id,
      patientProtocol.id,
      scheduledTouchpoint.id,
      checklistItems.map(item => item.key)
    );
    checklistId = checklist.id;
  }

  if (definition.channel === 'sms') {
    const smsOutcome = await executeSMSTouchpoint(definition, patient, scheduledTouchpoint.id);
    // ED pilot program (F12): a text skipped for "no texts" or an opt-out keeps
    // its skipped status and reason (never overwritten as completed). The skip
    // must still RELEASE the touchpoints that depend on it, or the downstream
    // call chain (Day 2, Day 7, …) stays is_blocked forever and never fires —
    // the bug this early return used to cause.
    if (smsOutcome === 'skipped_no_texts') {
      // Fire-and-forget and must never throw into the executor (try/catch, not
      // .catch, so a synchronous failure can't escape either).
      try {
        await patientProtocolRepository.resolveDependentsAfterSkip(scheduledTouchpoint.id);
      } catch (error) {
        logger.error('Failed to release dependents of a no-texts SMS skip', error, {
          scheduledTouchpointId: scheduledTouchpoint.id,
        });
      }
      return;
    }
    // The contact hook refused the text (an admin stopped outreach for this
    // patient). executeSMSTouchpoint already recorded the skip with its reason;
    // marking it executed here would overwrite that as 'completed', as if it went out.
    if (smsOutcome === 'skipped_blocked') return;
    await patientProtocolRepository.markTouchpointExecuted(scheduledTouchpoint.id, {
      executedAt: new Date().toISOString(),
      channel: 'sms',
      checklistId,
    });
  } else if (definition.channel === 'call') {
    // Nov 16, 2026 (architecture review: "a scheduled call can be dialed
    // twice"): texts were claimed before sending, but calls stamped executedAt
    // only AFTER Twilio dialed (markTouchpointDispatched), so two passes
    // running at once (the Vercel cron and the in-process interval, or a
    // double press of Start) could both dial the same patient. Claim the row
    // before dialing; only the pass that claims it dials.
    if (!(await patientProtocolRepository.claimTouchpointForSend(scheduledTouchpoint.id))) {
      logger.info('Protocol call already claimed by another pass; not dialing it again', {
        callflowEvent: 'protocol_call.already_claimed',
        scheduledTouchpointId: scheduledTouchpoint.id,
        patientId: patient.id,
        purpose: definition.purpose,
      });
      return;
    }
    const dialAttempt = { started: false };
    let dialed: true | AutomatedContactBlockedReason;
    try {
      dialed = await executeCallTouchpoint(definition, patientProtocol, patient, checklistId, dialAttempt);
    } catch (error) {
      // Nothing was handed to Twilio, so the claim must not strand the row:
      // release it and let the next pass retry. Once makeCall was attempted,
      // the claim stays even on an error — a missed retry is recoverable, a
      // double dial is not (the Twilio status callback owns the outcome and
      // the retry ladder from there).
      if (!dialAttempt.started) {
        await patientProtocolRepository.releaseTouchpointClaim(scheduledTouchpoint.id).catch(() => undefined);
      }
      throw error;
    }
    if (dialed !== true) {
      // The contact hook refused the call (an admin stopped outreach for this
      // patient): nothing is in flight, so record the touchpoint with the
      // existing skip mechanism and the hook's reason rather than leaving it
      // pending for the safety net to re-dial.
      await patientProtocolRepository
        .skipTouchpoint(scheduledTouchpoint.id, dialed)
        .catch((error) => logger.error('Failed to skip blocked call touchpoint', error));
      return;
    }
    // Mark the call as dispatched (refreshes executedAt to the dial moment —
    // the claim above already stamped it, keeping status 'pending') so the
    // every-minute safety net never re-dials a call that's still in flight.
    // The Twilio status-callback webhook records the final outcome (and any retry).
    await patientProtocolRepository.markTouchpointDispatched(scheduledTouchpoint.id);
  }

  // Send caregiver notification if configured
  if (patientProtocol.caregiverPhone && patientProtocol.caregiverMode) {
    await sendCaregiverNotification(definition, patientProtocol, patient);
  }
}

/**
 * The concrete local time of the patient's next pending call, for the day-0
 * onboarding heads-up SMS ("I'll call you around {callTime}"). The onboarding
 * call is the next pending call at the moment this SMS fires (enrollment + 5
 * min). Returns a soft fallback if no call is queued, so a literal token or an
 * empty string never reaches the patient.
 */
async function resolveOnboardingCallTime(patientId: string): Promise<string> {
  try {
    const next = await patientProtocolRepository.findNextPendingCallTouchpointForPatient(patientId);
    if (!next?.scheduledTouchpoint?.scheduledAt) return 'shortly';
    const timeZone = await patientProtocolRepository.resolveSchedulingTimeZone(
      next.patientProtocol.id
    );
    return new Date(next.scheduledTouchpoint.scheduledAt).toLocaleTimeString('en-US', {
      timeZone,
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch (error) {
    logger.warn('Could not resolve onboarding {callTime}; using fallback', { patientId, error });
    return 'shortly';
  }
}

async function executeSMSTouchpoint(
  touchpoint: Pick<ProtocolTouchpoint, 'purpose'> & {
    messageTemplate?: string | null;
  },
  patient: Patient,
  scheduledTouchpointId: string
): Promise<void | 'skipped_no_texts' | 'skipped_blocked'> {
  const sms = getSMSClient();

  // ED pilot program (F12, 6.6.3, behind ED_SAFETY_OPS): checked at send time,
  // so a preference set after the text was scheduled still wins. An opt-out
  // (STOP) also stops a protocol text here, not only through the protocol
  // cancel. Calls are untouched. Recorded with the existing skip mechanism.
  if (isEdSafetyOpsEnabled()) {
    const reason = patient.optOutAt ? 'patient_opted_out' : !patientAllowsTexts(patient.caseContext) ? 'patient_no_texts' : null;
    if (reason) {
      logger.info('Protocol SMS skipped: the patient does not get texts', {
        callflowEvent: 'protocol_sms.skipped',
        patientId: patient.id,
        scheduledTouchpointId,
        purpose: touchpoint.purpose,
        reason,
      });
      // R2 P2-3: a failed skip still sends nothing; the touchpoint stays
      // pending and the pass stops on it (handledThisPass), so the next
      // minute's pass tries the skip again instead of looping.
      await patientProtocolRepository
        .skipTouchpoint(scheduledTouchpointId, reason)
        .catch(async (error) => {
          logger.error('Failed to skip a no-texts SMS touchpoint', error, {
            callflowEvent: 'protocol_sms.skip_failed',
            patientId: patient.id,
            scheduledTouchpointId,
          });
          // Nothing was sent: free the claim so the next pass tries the skip again.
          await patientProtocolRepository.releaseTouchpointClaim(scheduledTouchpointId).catch(() => undefined);
        });
      return 'skipped_no_texts';
    }
  }

  let message = touchpoint.messageTemplate || getDefaultMessage(touchpoint.purpose, patient);

  // {callTime} — the day-0 onboarding heads-up names the concrete time of the
  // call that fires ~5 minutes later. Resolve it from the next pending call
  // (the onboarding call, at enrollment + 5 min), formatted in the patient's
  // timezone. Falls back to a soft phrase so a literal token never ships.
  if (message.includes('{callTime}')) {
    message = message.replace(/\{callTime\}/g, await resolveOnboardingCallTime(patient.id));
  }

  // ED pilot program (R1 final L-09/N-07, behind ED_SAFETY_OPS): a Spanish
  // patient's Day 1 text starts in Spanish (the pinned English text is swapped
  // at send time; any other template is untouched).
  const edDay1Lang: 'en' | 'es' = patient.language === 'es' ? 'es' : 'en';
  if (isEdSafetyOpsEnabled() && isEdDay1TextPurpose(touchpoint.purpose)) {
    message = edDay1BaseText(message, edDay1Lang);
  }

  message = personalizeGreeting(message, patient.firstName);

  // ED pilot program (WS-C, D13, behind ED_TEACHBACK_ONE_PASS): the Day 1 ED
  // text carries ONE reminder line for the top open teach-back safety topic,
  // never a question. Null (switch off, not an ED record, nothing open) = no line.
  let day1ReminderLine: string | null = null;
  if (isEdTeachbackOnePassEnabled() && isEdDay1TextPurpose(touchpoint.purpose)) {
    try {
      const { buildEdDay1ReminderLineForPatient } = await import(
        '../../../apps/api/src/lib/teach-back-v3/day1-reminder-runtime'
      );
      day1ReminderLine = await buildEdDay1ReminderLineForPatient(patient);
    } catch (error) {
      logger.warn('Day 1 teach-back reminder not added (the text still goes out)', {
        patientId: patient.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // ED pilot program (6.6.1, L26, behind ED_SAFETY_OPS): the first ED text
  // says the hours once. Appended at send time; the pinned preset text is
  // untouched. WS-C's reminder line rides the same composer, before the hours.
  if (isEdSafetyOpsEnabled() && isEdDay1TextPurpose(touchpoint.purpose)) {
    try {
      const { hours } = await resolveEdHoursContext(patient);
      message = composeEdDay1Text(message, {
        extraLines: [day1ReminderLine],
        hoursLine: buildEdHoursLine(hours, edDay1Lang),
        // R1-09: one place in the text (L26), not "please call us now" on top of it.
        dropCallUsClause: true,
      });
      day1ReminderLine = null;
    } catch (error) {
      logger.warn('Day 1 hours line not added (the text still goes out)', {
        patientId: patient.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (day1ReminderLine) message = composeEdDay1Text(message, { extraLines: [day1ReminderLine] });

  logger.info('📱 Protocol SMS touchpoint executing', {
    patientId: patient.id,
    patientPhone: patient.phone,
    purpose: touchpoint.purpose,
    messageTemplate: touchpoint.messageTemplate ? 'custom' : 'default',
    messageLength: message.length,
  });

  // The contact hook (an admin stopped outreach for this patient) refuses the
  // text before it goes out. Recorded with the existing skip mechanism and the
  // hook's reason; the caller must not then mark it executed.
  const smsGuard = await assertAutomatedContactAllowed({
    patientId: patient.id,
    organizationId: patient.organizationId,
    to: patient.phone,
  });
  if (!smsGuard.allowed) {
    logger.warn('Protocol SMS blocked by the contact policy', {
      patientId: patient.id,
      purpose: touchpoint.purpose,
      reason: smsGuard.reason,
    });
    await patientProtocolRepository
      .skipTouchpoint(scheduledTouchpointId, smsGuard.reason)
      .catch(async (error) => {
        logger.error('Failed to skip blocked SMS touchpoint', error);
        await patientProtocolRepository.releaseTouchpointClaim(scheduledTouchpointId).catch(() => undefined);
      });
    return 'skipped_blocked';
  }

  await sms.sendSMS({ to: patient.phone, body: message });

  try {
    await patientProtocolRepository.recordTouchpointOutcome(scheduledTouchpointId, 'completed');
  } catch (error) {
    logger.error('Failed to record SMS touchpoint outcome', error);
  }
}

async function executeCallTouchpoint(
  touchpoint: Pick<ProtocolTouchpoint, 'purpose'> & {
    id?: string;
    messageTemplate?: string | null;
    promptOverride?: string | null;
    callVariant?: string | null;
  },
  patientProtocol: PatientProtocol,
  patient: Patient,
  checklistId?: string,
  /**
   * Set to true the moment a Twilio dial is attempted, so the caller knows
   * whether an error can safely release the pre-dial claim (it cannot once
   * makeCall may have gone out).
   */
  dialAttempt?: { started: boolean }
): Promise<true | AutomatedContactBlockedReason> {
  const voice = getVoiceClient();
  const baseUrl = process.env.BASE_URL || 'http://localhost:3000';
  const voiceWsUrl = process.env.VOICE_WS_URL;

  if (baseUrl.includes('localhost') || baseUrl.includes('127.0.0.1')) {
    throw new Error(
      `Twilio requires a publicly accessible URL, but BASE_URL is ${baseUrl}. ` +
      `Use ngrok: BASE_URL=https://your-ngrok-url.ngrok-free.dev`
    );
  }

  // No scheduled-call intro is prepended. The opening is owned by the caller-
  // first greeting block (the same one the Patient Test Lab uses), so the
  // scheduled protocol call is the SAME call as the tested one — Heather waits
  // for the patient, gives one gated opening, then proceeds. A dynamic-style
  // "introduce yourself first" intro here would both diverge from the Test Lab
  // call and fight the caller-first opening.
  //
  // callGuidance is the per-day agenda only (promptOverride, then a plain
  // purpose). It deliberately does NOT fall back to messageTemplate: that is the
  // SMS template (canned text-message phrasing like "Reply any time with
  // questions"), and injecting it into the voice prompt made Heather echo
  // text-message wording on the phone. A touchpoint that wants voice-specific
  // framing should set promptOverride.
  const callGuidance = touchpoint.promptOverride
    || `Purpose: ${touchpoint.purpose.replace(/_/g, ' ')}`;

  // Teach-back, the protocol cron, and every other call touchpoint share this
  // dial. Empty AMD env: no org lookup, and makeCall still sets async AMD.
  const amdPatient = await amdSkipPatientFor(patient);

  if (voiceWsUrl && !voiceWsUrl.includes('localhost')) {
    // Realtime WebSocket path (OpenAI Realtime API)
    const { streamingSessionRepository } = await import('../../storage/src/repositories/streaming-session-repository');

    // Block 11: a caregiver designated as primary contact is who we dial.
    const dialTarget = await resolveOutboundDialTarget(patient);
    // Demo-org dial guard, before a session row exists.
    const guard = await assertAutomatedContactAllowed({
      patientId: patient.id,
      organizationId: patient.organizationId,
      to: dialTarget.phone,
    });
    if (!guard.allowed) {
      logger.warn('Protocol call blocked by the contact policy', {
        patientId: patient.id,
        purpose: touchpoint.purpose,
        contactedRole: dialTarget.role,
        reason: guard.reason,
      });
      return guard.reason;
    }
    const session = await streamingSessionRepository.create({
      patientId: patient.id,
      direction: 'outbound',
      status: 'connecting',
      contactedRole: dialTarget.role,
      contactedTargetId: dialTarget.caregiver?.targetId ?? null,
    });

    const qp = new URLSearchParams({
      sessionId: session.id,
      callGuidance: callGuidance.slice(0, 2000),
      initiatedBy: 'protocol_executor',
    });
    // Doc 11 PR-3: the variant key travels as its own compact parameter so
    // the module text is rendered server-side (callGuidance is capped at 2k).
    if (touchpoint.callVariant) {
      qp.set('callVariant', touchpoint.callVariant.slice(0, 40));
    }

    const realtimeBaseUrl = voiceWsUrl
      .replace('wss://', 'https://')
      .replace('ws://', 'http://')
      .replace(/\/ws\/voice.*$/, '');

    const twimlUrl = `${realtimeBaseUrl}/api/voice/outbound-twiml?${qp.toString()}`;
    const statusCallbackUrl = `${realtimeBaseUrl}/webhooks/twilio/outbound-call-status`;
    const recordingStatusCallback = `${realtimeBaseUrl}/webhooks/twilio/recording-status`;

    logger.info('Initiating realtime protocol call', {
      callflowEvent: 'voice.dial.target',
      patientId: patient.id,
      purpose: touchpoint.purpose,
      sessionId: session.id,
      contactedRole: dialTarget.role,
      caregiverRelationship: dialTarget.caregiver?.relationshipToPatient ?? undefined,
    });

    // Record from answer (4th arg) so scheduled pilot calls are captured, not
    // just manual dashboard calls.
    if (dialAttempt) dialAttempt.started = true;
    const call = await voice.makeCall(
      dialTarget.phone,
      twimlUrl,
      statusCallbackUrl,
      recordingStatusCallback,
      undefined,
      amdPatient,
    );

    const { callRecordRepository } = await import('../../storage/src/repositories/call-record-repository');
    const callRecord = await callRecordRepository.create({
      patientId: patient.id,
      twilioCallSid: call.sid,
      initiatedBy: 'protocol_executor',
      callStatus: 'queued',
      createdAt: new Date(),
    });

    // Pending call_recordings row so the recording-status callback can flip it to
    // `stored` (updateByCallSid only updates existing rows).
    try {
      const { callRecordingRepository } = await import('../../storage/src/repositories/call-recording-repository');
      await callRecordingRepository.create({
        callSid: call.sid,
        sessionId: session.id,
        patientId: patient.id,
        status: 'pending',
      });
    } catch (recErr) {
      logger.warn('Failed to insert pending call_recordings row for protocol call', {
        callSid: call.sid,
        error: recErr instanceof Error ? recErr.message : 'Unknown error',
      });
    }

    await streamingSessionRepository.update(session.id, {
      callSid: call.sid,
      status: 'connecting',
    });

    if (checklistId) {
      await interactionChecklistRepository.update(checklistId, {
        callRecordId: callRecord.id,
      });
    }

    logger.info('Realtime call initiated', {
      callSid: call.sid,
      callRecordId: callRecord.id,
      sessionId: session.id,
    });
  } else {
    // Legacy TwiML path
    const params = new URLSearchParams();
    params.append('patientId', patient.id);
    params.append('protocolId', patientProtocol.id);
    if (touchpoint.id) {
      params.append('touchpointId', touchpoint.id);
    }
    params.append('touchpointPurpose', touchpoint.purpose);
    if (checklistId) params.append('checklistId', checklistId);

    const twimlUrl = `${baseUrl}/webhooks/twilio/protocol-call?${params.toString()}`;
    const statusCallbackUrl = `${baseUrl}/webhooks/twilio/outbound-call-status`;

    // Block 11: dial the primary-contact caregiver when one is designated.
    const legacyDialTarget = await resolveOutboundDialTarget(patient);
    const legacyGuard = await assertAutomatedContactAllowed({
      patientId: patient.id,
      organizationId: patient.organizationId,
      to: legacyDialTarget.phone,
    });
    if (!legacyGuard.allowed) {
      logger.warn('Legacy protocol call blocked by the contact policy', {
        patientId: patient.id,
        purpose: touchpoint.purpose,
        contactedRole: legacyDialTarget.role,
        reason: legacyGuard.reason,
      });
      return legacyGuard.reason;
    }
    logger.info('Initiating protocol call', {
      callflowEvent: 'voice.dial.target',
      patientId: patient.id,
      contactedRole: legacyDialTarget.role,
    });
    if (dialAttempt) dialAttempt.started = true;
    const call = await voice.makeCall(
      legacyDialTarget.phone,
      twimlUrl,
      statusCallbackUrl,
      undefined,
      undefined,
      amdPatient,
    );

    const { callRecordRepository } = await import('../../storage/src/repositories/call-record-repository');
    const callRecord = await callRecordRepository.create({
      patientId: patient.id,
      twilioCallSid: call.sid,
      initiatedBy: 'protocol_executor',
      callStatus: 'queued',
      createdAt: new Date(),
    });

    if (checklistId) {
      await interactionChecklistRepository.update(checklistId, {
        callRecordId: callRecord.id,
      });
    }

    logger.info('Legacy call initiated', {
      callSid: call.sid,
      callRecordId: callRecord.id,
    });
  }
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

async function markProtocolCompleteIfDone(patientProtocolId: string): Promise<void> {
  const touchpoints = await db
    .select({ status: scheduledProtocolTouchpoints.status })
    .from(scheduledProtocolTouchpoints)
    .where(eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocolId));

  if (touchpoints.length === 0) return;

  const allDone = touchpoints.every(
    tp => tp.status === 'completed' || tp.status === 'skipped' || tp.status === 'cancelled'
  );

  if (allDone) {
    // Guard on the active→completed transition so completion side effects
    // (graduation handoff) fire exactly once per protocol.
    const transitioned = await db
      .update(patientProtocols)
      .set({ status: 'completed', updatedAt: new Date() })
      .where(
        and(eq(patientProtocols.id, patientProtocolId), eq(patientProtocols.status, 'active'))
      )
      .returning({ id: patientProtocols.id });
    if (transitioned.length > 0) {
      logger.info('Protocol marked as completed', { patientProtocolId });
      // Doc 11 PR-6 (dark behind FEATURE_GRADUATION_HANDOFF): deliver the
      // end-of-program handoff artifact. Best-effort, never blocks.
      void generateGraduationHandoff(patientProtocolId);
      // ED transitions (ADD-A2 §4): the last line of the episode. Best-effort
      // and inert off-lane; guarded by the active→completed CAS above, so it
      // runs exactly once per protocol.
      await recordEpisodeCloseOut(patientProtocolId);
    }
  }
}

/**
 * ED transitions episode close-out (ADD-A2 §4 / addendum B).
 *
 * The protocol's last touchpoint is done, so the episode gets an ending: ONE
 * `closed` action carrying the close-out counts, and — when something is still
 * open — ONE handoff so it does not simply stop being anybody's. Lane-gated
 * (nothing is written for an HF or WCM patient), idempotent (a `closed` row
 * already linked to this protocol wins), and entirely best-effort: a failure
 * here must never un-complete a protocol.
 *
 * `assembleEpisode` and its loader live in apps/api, which this package cannot
 * import statically — hence the lazy import, the same shape the verification
 * sweep uses.
 */
async function recordEpisodeCloseOut(patientProtocolId: string): Promise<void> {
  try {
    const protocol = await patientProtocolRepository.findById(patientProtocolId);
    if (!protocol) return;

    const { isEdTransitionsLanePatient } = await import('../../storage/src/lib/ed-transitions-lane');
    if (!(await isEdTransitionsLanePatient(protocol.patientId))) return;

    // Idempotency: one close-out per protocol. The ledger is the record, so
    // the check reads it rather than keeping separate state.
    const { heatherActionRepository } = await import(
      '../../storage/src/repositories/heather-action-repository'
    );
    const existing = await heatherActionRepository.listForPatient(protocol.patientId);
    if (
      existing.some(
        (row) =>
          row.kind === 'closed' &&
          row.refType === 'scheduled_touchpoint' &&
          row.refId === patientProtocolId
      )
    ) {
      return;
    }

    const [{ assembleEpisode }, { loadEpisodeInput }, { logHeatherAction, logHeatherHandoff }] =
      await Promise.all([
        import('../../../apps/api/src/lib/ed-episode'),
        import('../../../apps/api/src/lib/ed-episode-loader'),
        import('../../triage/src/heather-action-sites'),
      ]);
    const { closeOut } = assembleEpisode(await loadEpisodeInput(protocol.patientId));

    await logHeatherAction({
      patientId: protocol.patientId,
      kind: 'closed',
      summary: `Episode closed: ${closeOut.found} found, ${closeOut.closedByHeather} closed by Heather, ${closeOut.handedOff} to the navigator, ${closeOut.stillOpen} open`,
      refType: 'scheduled_touchpoint',
      refId: patientProtocolId,
      outcome: 'done',
      verification: 'every touchpoint in the protocol is done, skipped or cancelled',
    });

    // Something is still open at the end of the episode. Nobody spoke to the
    // patient here, so no promise was made.
    if (closeOut.stillOpen > 0) {
      await logHeatherHandoff({
        patientId: protocol.patientId,
        reason: 'unreachable_after_ladder',
        summary: `The follow-up episode ended with ${closeOut.stillOpen} item(s) still open.`,
        refType: 'scheduled_touchpoint',
        refId: patientProtocolId,
      });
    }
  } catch (error) {
    logger.error('Failed to record the ED transitions episode close-out (non-blocking)', error, {
      patientProtocolId,
    });
  }
}

async function createExhaustedEscalation(patientProtocolId: string): Promise<void> {
  try {
    const protocolData = await patientProtocolRepository.findWithTemplate(patientProtocolId);
    if (!protocolData) return;

    const { protocol: pp, template } = protocolData;
    const escalationRules = (template.escalationRules as any) || {};
    const onExhausted = escalationRules.on_exhausted || {
      action: 'create_escalation',
      reason: 'All automated outreach attempts exhausted.',
    };

    const escalation = await escalationRepository.create({
      patientId: pp.patientId,
      transcriptId: null,
      promptType: 'protocol_attempts_exhausted',
      level: 'urgent',
      reason: onExhausted.reason,
      patientMessage: null,
      aiResponse: `Protocol: ${template.name}. Action: ${onExhausted.action}.`,
      status: 'unreviewed',
      createdAt: new Date(),
    });

    // heather-action: handoff (unreachable_after_ladder) — the retry ladder is
    // finished. Lane-gated, best-effort, linked to the escalation that already
    // exists; nobody spoke to the patient, so no promise was made.
    if (escalation?.id) {
      const { logHeatherHandoff } = await import('../../triage/src/heather-action-sites');
      await logHeatherHandoff({
        patientId: pp.patientId,
        reason: 'unreachable_after_ladder',
        summary: 'Every automated call and text in the outreach ladder went unanswered.',
        refType: 'escalation',
        refId: escalation.id,
      });
    }

    logger.warn('Escalation created for exhausted protocol', { patientProtocolId });
  } catch (error) {
    logger.error('Failed to create exhausted escalation', error);
  }
}

async function sendCaregiverNotification(
  touchpoint: Pick<ProtocolTouchpoint, 'purpose'>,
  patientProtocol: PatientProtocol,
  patient: Patient
): Promise<void> {
  if (!patientProtocol.caregiverPhone) return;
  const sms = getSMSClient();
  const patientName = patient.firstName || 'Your loved one';
  let message: string;

  switch (patientProtocol.caregiverMode) {
    case 'cc_only':
      message = `Care update for ${patientName}: We just reached out for a ${touchpoint.purpose.replace(/_/g, ' ')} check-in. No action needed from you.`;
      break;
    case 'separate_thread':
      message = `Hi! This is ${patientName}'s care team. We're checking in on ${patientName}'s ${touchpoint.purpose.replace(/_/g, ' ')}. How are things going from your perspective?`;
      break;
    case 'proxy_reply':
      message = `Hi! We're trying to check in with ${patientName} for their ${touchpoint.purpose.replace(/_/g, ' ')}. Can you help us get the following info? Weight, any new symptoms, medication adherence.`;
      break;
    default:
      return;
  }

  // Demo-org dial guard: a caregiver CC is still an automated outbound text.
  const guard = await assertAutomatedContactAllowed({
    patientId: patient.id,
    organizationId: patient.organizationId,
    to: patientProtocol.caregiverPhone,
  });
  if (!guard.allowed) {
    logger.warn('Caregiver notification blocked by the demo dial guard', {
      patientId: patient.id,
      purpose: touchpoint.purpose,
      reason: guard.reason,
    });
    return;
  }

  await sms.sendSMS({ to: patientProtocol.caregiverPhone, body: message });
}

function getDefaultMessage(purpose: string, patient: Patient): string {
  const name = patient.firstName || '';
  const messages: Record<string, string> = {
    welcome_home: `Welcome home${name ? ` ${name}` : ''}! This is your care team. We'll be checking in to support your recovery. Reply STOP to opt out.`,
    weight_check: `Hi${name ? ` ${name}` : ''}! Quick weight check - what does your scale say today?`,
    symptom_check: `Checking in${name ? ` ${name}` : ''}. Any new symptoms today? Shortness of breath, swelling, or chest pain?`,
    appointment_reminder: `Reminder: You have a follow-up appointment coming up. Do you need help with transportation?`,
    medication_check: `Hi${name ? ` ${name}` : ''}! Just checking - are you taking all your medications as prescribed?`,
  };
  return messages[purpose] || `Hi${name ? ` ${name}` : ''}! This is your care team checking in. How are you feeling today?`;
}

// ─────────────────────────────────────────────────────────────────────────────
// CRON (safety net only)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Safety-net cron: picks up any pending touchpoints past their scheduled time.
 * Groups by protocol and triggers executeProtocolSequence so the full
 * sequential flow (SMS -> delay -> Call -> webhook) is preserved.
 */
export async function executeProtocolTouchpoints(): Promise<void> {
  return safetyNetExecution();
}

async function safetyNetExecution(): Promise<void> {
  try {
    // Global outreach hold (Admin → Stop all calls & texts): skip the whole
    // tick with one log line instead of one per due protocol.
    if (await isOutreachOnHold()) {
      logger.info('Safety-net: skipped — global outreach hold is active');
      return;
    }
    const dueTouchpoints = await patientProtocolRepository.findDueTouchpoints(new Date());
    if (dueTouchpoints.length === 0) return;

    // Deduplicate by patientProtocolId so we trigger the sequence once per protocol
    const protocolIds = [...new Set(dueTouchpoints.map(tp => tp.patientProtocol.id))];
    logger.info(`Safety-net: found ${dueTouchpoints.length} overdue touchpoints across ${protocolIds.length} protocol(s)`);

    for (const protocolId of protocolIds) {
      try {
        await executeProtocolSequence(protocolId);
      } catch (error) {
        logger.error('Safety-net: failed to execute protocol sequence', {
          patientProtocolId: protocolId,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }
  } catch (error) {
    logger.error('Safety-net execution error', error);
  }
}

let protocolExecutorStopped = false;

/** False once this process is shutting down, or while another process holds the scheduler lease. */
function inProcessSchedulerMayRun(): boolean {
  return !protocolExecutorStopped && isSchedulerLeader();
}

/**
 * Stop the in-process cron tasks (shutdown drain). A pass already running
 * finishes; no new one starts. Returns how many tasks were stopped. Never throws.
 */
export async function stopProtocolExecutor(): Promise<number> {
  protocolExecutorStopped = true;
  let count = 0;
  try {
    for (const task of cron.getTasks().values()) {
      await task.stop();
      count += 1;
    }
  } catch (error) {
    logger.error('Stopping protocol executor cron tasks failed', error);
  }
  return count;
}

export function initializeProtocolExecutor(): void {
  protocolExecutorStopped = false;
  logger.info('Initializing protocol executor');

  // Safety-net: every minute, pick up any missed touchpoints
  cron.schedule('* * * * *', async () => {
    if (!inProcessSchedulerMayRun()) return;
    await safetyNetExecution();
    // The CTP home-visit confirmation check is NOT run here: it runs once at
    // 2pm ET below. Every minute, it raised the "unconfirmed" alert on the first
    // tick of the day before the visit, before the 9:15am confirmation text and
    // call had gone out.
    try {
      await processDueConversationSafetyAudits({ limit: 5, discoverSms: true });
    } catch (error) {
      logger.error('Conversation safety audit scheduler failed', error);
    }
    try {
      await processDuePatientStatusSummaries({ limit: 5, discoverSms: true });
    } catch (error) {
      logger.error('Patient status summary scheduler failed', error);
    }
    try {
      await processDueCadenceRecommendations({ limit: 5 });
    } catch (error) {
      logger.error('Cadence recommendation scheduler failed', error);
    }
    try {
      // Live call supervision recovery (FEATURE_LIVE_CALL_SUPERVISION; off =
      // returns before any I/O). Durable timeout recovery for care-manager
      // questions and unconfirmed calls: deadlines live in Postgres, so a
      // restart loses nothing. Runs in every ENABLE_BACKGROUND_SCHEDULER
      // process (the only scheduler in wcm-pilot, which has no HTTP cron).
      const { isCallSupervisionEnabled } = await import('../../triage/src/call-supervision/settings');
      if (isCallSupervisionEnabled()) {
        const { runCallSupervisionSweepWithDatabase } = await import('../../triage/src/call-supervision/db-ports');
        await runCallSupervisionSweepWithDatabase();
      }
    } catch (error) {
      logger.error('Call supervision sweep failed', error);
    }
    try {
      // Sweep sessions left status='active' by a hard process kill mid-call, so
      // protocol checkpoints don't hang on 'pending' with an empty log. 30-min
      // cutoff is well beyond any real call, so a live call is never reaped.
      const { streamingSessionRepository } = await import(
        '../../storage/src/repositories/streaming-session-repository'
      );
      await streamingSessionRepository.reapStaleActiveSessions(30);
    } catch (error) {
      logger.error('Stale streaming-session reaper failed', error);
    }
  });


  // CTP Home Visit confirmation escalation at 2pm ET daily: after the day-before
  // confirmation's 12pm deadline. Pinned to Eastern time because node-cron
  // otherwise uses the host clock, and on a UTC host '0 14' was 9am ET, before
  // the 9:15am text and call. Vercel Cron runs the same check at 19:05 UTC
  // (vercel.json: 2:05pm EST, 3:05pm EDT), so the two never fire in the same
  // minute and the later run finds the alert the earlier one raised.
  cron.schedule(
    CTP_CONFIRMATION_CRON,
    async () => {
      await checkCTPHomeVisitConfirmations();
    },
    { timezone: CTP_CONFIRMATION_TIMEZONE }
  );

  // No startup catch-up: we deliberately do NOT dial overdue touchpoints the
  // moment the server boots (that caused a call on every restart). The
  // every-minute safety net picks up genuinely-due touchpoints on the next tick.

  logger.info('Protocol executor initialized (simplified sequential mode)');
}

// ─────────────────────────────────────────────────────────────────────────────
// CTP HOME VISIT CONFIRMATION CHECK
// ─────────────────────────────────────────────────────────────────────────────

const CTP_VISIT_UNCONFIRMED_PROMPT_TYPE = 'ctp_home_visit_unconfirmed';

/** In-process schedule for the check: 2pm, Eastern (see initializeProtocolExecutor). */
export const CTP_CONFIRMATION_CRON = '0 14 * * *';
export const CTP_CONFIRMATION_TIMEZONE = 'America/New_York';

/**
 * Start of the window in which an existing `ctp_home_visit_unconfirmed` alert
 * counts as "already raised" for a visit: midnight of the day before the visit
 * day. The check only ever sees a visit on the day before it (it selects
 * tomorrow's anchors), so every alert for this visit was created inside this
 * window, and an alert for an earlier visit was not.
 */
export function ctpVisitAlertWindowStart(anchorDate: Date): Date {
  const start = new Date(anchorDate);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - 1);
  return start;
}

/**
 * Raises one urgent `ctp_home_visit_unconfirmed` alert per patient per visit
 * day when tomorrow's CTP home visit has no confirmation.
 *
 * It runs at 2pm ET in-process and from `/api/cron/ctp-confirmations` (Vercel
 * Cron, 19:05 UTC), and it used to run every minute too, inserting a fresh alert
 * on every run. So it must be idempotent: an existing alert in the visit's window
 * counts whatever its status or level, so a care manager who reviews, resolves
 * or re-levels it is not handed a new one on the next tick. Two day-before
 * protocols for the same patient and visit day share the one alert.
 */
export async function checkCTPHomeVisitConfirmations(): Promise<{
  checked: number;
  escalationsCreated: number;
  alreadyRaised: number;
  errors: number;
}> {
  let checked = 0;
  let escalationsCreated = 0;
  let alreadyRaised = 0;
  let errors = 0;

  try {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(0, 0, 0, 0);
    const tomorrowEnd = new Date(tomorrow);
    tomorrowEnd.setHours(23, 59, 59, 999);

    const unconfirmedProtocols = await db
      .select({
        patientProtocol: patientProtocols,
        patient: patients,
        template: protocolTemplates,
      })
      .from(patientProtocols)
      .innerJoin(protocolTemplates, eq(patientProtocols.templateId, protocolTemplates.id))
      .innerJoin(patients, eq(patientProtocols.patientId, patients.id))
      .where(
        and(
          eq(patientProtocols.status, 'active'),
          sql`${protocolTemplates.presetKey} IN ('ctp_home_visit_day_before', 'ctp_visit_confirm_day_before')`,
          eq(patientProtocols.anchorType, 'scheduled_visit'),
          sql`${patientProtocols.anchorDate} >= ${tomorrow}`,
          sql`${patientProtocols.anchorDate} <= ${tomorrowEnd}`
        )
      );

    for (const { patientProtocol, patient, template } of unconfirmedProtocols) {
      checked++;
      try {
        const checklists = await db
          .select()
          .from(interactionChecklists)
          .where(eq(interactionChecklists.patientProtocolId, patientProtocol.id));

        let isConfirmed = false;
        for (const checklist of checklists) {
          const completedItems = (checklist.completedItems as Array<{ key: string; value?: string }>) || [];
          const visitConfirmed = completedItems.find(
            item => item.key === 'visit_confirmed' || item.key === 'visit_confirmation_status_recorded'
          );
          if (visitConfirmed) {
            const status = visitConfirmed.value?.toLowerCase();
            if (status !== 'cancelled' && status !== 'no_contact') {
              isConfirmed = true;
              break;
            }
          }
        }

        if (!isConfirmed) {
          const existing = await escalationRepository.findRecentForPatient({
            patientId: patient.id,
            since: ctpVisitAlertWindowStart(patientProtocol.anchorDate ?? tomorrow),
          });
          if (existing.some(e => e.promptType === CTP_VISIT_UNCONFIRMED_PROMPT_TYPE)) {
            alreadyRaised++;
            continue;
          }
          await escalationRepository.create({
            patientId: patient.id,
            transcriptId: null,
            promptType: CTP_VISIT_UNCONFIRMED_PROMPT_TYPE,
            level: 'urgent',
            reason: `No confirmation received for home visit scheduled for ${patientProtocol.anchorDate?.toLocaleDateString()}. Care Manager intervention needed.`,
            patientMessage: null,
            aiResponse: `Protocol: ${template.name}\nAnchor Date: ${patientProtocol.anchorDate?.toISOString()}`,
            status: 'unreviewed',
            createdAt: new Date(),
          });
          escalationsCreated++;
        }
      } catch (error) {
        errors++;
        logger.error('Error checking CTP Home Visit confirmation', {
          patientId: patient.id,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }

    return { checked, escalationsCreated, alreadyRaised, errors };
  } catch (error) {
    logger.error('Error in CTP Home Visit confirmation check', error);
    return { checked, escalationsCreated, alreadyRaised, errors: errors + 1 };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PROTOCOL EXECUTION
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// MANUAL EXECUTION (for dashboard buttons / testing)
// ─────────────────────────────────────────────────────────────────────────────

export async function executeSingleTouchpoint(
  scheduledTouchpointId: string,
  opts: { asOf?: Date } = {}
): Promise<{
  success: boolean;
  message: string;
}> {
  // `asOf` defaults to real wall-clock time, so every existing caller is
  // unchanged. Only the dev time-travel tick passes a simulated `asOf`, which
  // lets a touchpoint scheduled for a future real time fire once the patient's
  // simulated clock has reached it.
  const asOf = opts.asOf ?? new Date();
  logger.info('Manual single touchpoint execution', { scheduledTouchpointId, asOf: asOf.toISOString() });

  try {
    const result = await patientProtocolRepository.findScheduledTouchpointWithDetails(scheduledTouchpointId);
    if (!result) {
      return { success: false, message: 'Scheduled touchpoint not found' };
    }

    const { scheduledTouchpoint, touchpoint, patientProtocol, patient } = result;
    const status = scheduledTouchpoint.status as string;
    const definition = getTouchpointDefinition(scheduledTouchpoint, touchpoint || undefined);

    if (status !== 'pending' && status !== 'overdue' && status !== 'skipped') {
      return { success: false, message: `Touchpoint already ${status}` };
    }

    if (scheduledTouchpoint.isBlocked) {
      return { success: false, message: 'Touchpoint is blocked by an unmet dependency' };
    }

    if (new Date(scheduledTouchpoint.scheduledAt).getTime() > asOf.getTime()) {
      return { success: false, message: 'Touchpoint is scheduled for a future time' };
    }

    if (await isOutreachOnHold()) {
      return {
        success: false,
        message: 'All outreach is on hold (Admin → Stop all calls & texts). Resume outreach before placing this call.',
      };
    }

    // Same for one patient (0123): refuse up front, so "run now" never reports
    // success or overwrites the touchpoint's recorded skip.
    if (await isPatientOutreachStopped(patient.id)) {
      return {
        success: false,
        message: 'An admin stopped all outreach for this patient. An admin must allow outreach again before this can run.',
      };
    }

    await executeTouchpoint(scheduledTouchpoint, touchpoint, patientProtocol, patient);
    return { success: true, message: `${definition.channel} touchpoint executed` };
  } catch (error) {
    logger.error('Error executing single touchpoint', {
      scheduledTouchpointId,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
    return { success: false, message: error instanceof Error ? error.message : 'Execution failed' };
  }
}

export async function triggerProtocolExecution(): Promise<{ executed: number; errors: number }> {
  logger.info('Manual protocol execution triggered');
  let executed = 0;
  let errors = 0;

  try {
    const dueTouchpoints = await patientProtocolRepository.findDueTouchpoints(new Date());
    const protocolIds = [...new Set(dueTouchpoints.map(tp => tp.patientProtocol.id))];
    for (const protocolId of protocolIds) {
      try {
        const result = await executeProtocolSequence(protocolId);
        executed += result.executed;
        errors += result.errors;
      } catch (error) {
        errors++;
      }
    }
  } catch (error) {
    logger.error('Error in manual protocol execution', error);
  }

  return { executed, errors };
}
