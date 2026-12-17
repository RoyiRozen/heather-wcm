/**
 * Assign a protocol to a patient — the ONE assignment path.
 *
 * Extracted verbatim from `POST /api/protocols/patients/:patientId/assign`
 * (ED session fix P0-2, 2026-09-28) so the dev "start over" route (P0-7) and
 * the session cohort script assign exactly the way an RA enrollment does.
 * The route is now a thin wrapper: every check, default and side effect below
 * is what the route did before, in the same order, with the same responses.
 *
 * One addition, ED only: an `ed_*` preset is refused with
 * `409 { code: 'ED_PROTOCOL_ALREADY_ACTIVE', activePresetKey }` while the
 * patient already has an ACTIVE `ed_*` protocol, unless the caller sends
 * `replaceExisting: true`, which cancels the active ED protocol first
 * (reason `replaced_by_assignment`) through the same repository cancel the
 * single-cancel route uses. Two ED arms on one patient is how a teach-back-only
 * patient ended up with the 7-day follow-up (the plan's item 3). Non-ED presets
 * never reach the lookup, so HF / CTP assignment is unchanged.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { isPlatformRole, patientWritableInScope } from '../middleware/org-scope';
import {
  protocolTemplateRepository,
  templateVisibleInScope,
} from '../../../../packages/storage/src/repositories/protocol-template-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { resolveProtocolStartDate } from './protocol-start-date';
import { checkWoundCareAssignment } from './wound-care/assignment-guard';
import { isWoundCarePresetKey } from '../../../../packages/storage/src/lib/wound-care-lane';
import {
  PATIENT_OUTREACH_STOPPED_CODE,
  isPatientOutreachStopped,
} from '../../../../packages/storage/src/lib/patient-outreach-stop';
import type { NewPatientProtocol } from '../../../../packages/storage/src/schema';

const logger = createLogger('protocols-api');

/** Every ED pilot preset shares this prefix (`ed_teachback_7day`, `ed_followup_7day`, …). */
export function isEdPresetKey(presetKey: string | null | undefined): boolean {
  return typeof presetKey === 'string' && presetKey.startsWith('ed_');
}

export const ED_PROTOCOL_ALREADY_ACTIVE = 'ED_PROTOCOL_ALREADY_ACTIVE';

/** The assign request body, as the route accepts it. */
export interface AssignProtocolInput {
  patientId: string;
  templateId?: string;
  startDate?: string | Date | null;
  language?: string | null;
  caregiverPhone?: string | null;
  caregiverName?: string | null;
  caregiverMode?: string | null;
  /** Default true: execute Day 0 touchpoints immediately when due. */
  executeImmediately?: boolean;
  anchorType?: string;
  anchorDate?: string | Date | null;
  anchorConfirmed?: boolean;
  /** ED only: cancel the patient's active ED protocol first instead of refusing. */
  replaceExisting?: boolean;
}

/** Who is assigning. The route passes `req.user` + `req.orgScope`. */
export interface AssignProtocolActor {
  userId?: string;
  role?: string | null;
  department?: string | null;
  /** `req.orgScope?.organizationIds` — null/undefined = unscoped. */
  orgScopeIds?: string[] | null;
}

export interface AssignProtocolResult {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Cancel one protocol and its pending touchpoints, then clear the patient's
 * status label when nothing active or paused remains — what
 * `PATCH /api/protocols/:id/cancel` does. Shared so every cancel behaves alike.
 */
export async function cancelPatientProtocol(
  protocolId: string,
  reason: string,
  options: { resetPatientStatus?: boolean } = {}
) {
  const updated = await patientProtocolRepository.cancel(protocolId, reason);
  logger.info('Protocol cancelled', { id: protocolId, reason });

  if (options.resetPatientStatus !== false && updated.patientId) {
    try {
      const remaining = await patientProtocolRepository.findByPatientId(updated.patientId);
      const hasActive = remaining.some(
        (p) => p.id !== protocolId && (p.status === 'active' || p.status === 'paused')
      );
      if (!hasActive) {
        await patientRepository.updatePatient(updated.patientId, { status: null });
        logger.info('Reset patient status after last protocol cancelled', {
          patientId: updated.patientId,
        });
      }
    } catch (err) {
      logger.error('Failed to reset patient status after cancel', err);
    }
  }

  return updated;
}

/** The patient's ACTIVE protocols whose template preset starts with `ed_`. */
export async function findActiveEdProtocols(
  patientId: string
): Promise<Array<{ protocolId: string; presetKey: string }>> {
  const active = await patientProtocolRepository.findActiveByPatientId(patientId);
  const found: Array<{ protocolId: string; presetKey: string }> = [];
  for (const protocol of active) {
    if (!protocol.templateId) continue;
    const template = await protocolTemplateRepository.findById(protocol.templateId);
    if (template && isEdPresetKey(template.presetKey)) {
      found.push({ protocolId: protocol.id, presetKey: template.presetKey as string });
    }
  }
  return found;
}

/**
 * For CTP Home Visit protocols: anchorDate is REQUIRED and must be confirmed
 * For CTP Labs protocols: anchorDate is optional (defaults to current time)
 */
export async function assignProtocolToPatient(
  input: AssignProtocolInput,
  actor: AssignProtocolActor = {}
): Promise<AssignProtocolResult> {
  const { patientId } = input;
  const userId = actor.userId;
  const {
    templateId,
    startDate,
    language,
    caregiverPhone,
    caregiverName,
    caregiverMode,
    executeImmediately = true, // Default to executing Day 0 touchpoints immediately
    // Anchor-based scheduling fields
    anchorType = 'manual',
    anchorDate,
    anchorConfirmed = false,
  } = input;

  if (!templateId) {
    return { status: 400, body: { error: 'Missing required field: templateId' } };
  }

  // Verify patient exists
  const patient = await patientRepository.findById(patientId);
  if (!patient) {
    return { status: 404, body: { error: 'Patient not found' } };
  }
  // Org isolation: the assigner may only act on a patient in one of their orgs
  // (or a patient with no org). Checked here because the protocols router's
  // patient param guard runs before requireAuth has set req.orgScope, so it
  // cannot catch this. 404, never 403: no existence leakage.
  if (!patientWritableInScope(actor.orgScopeIds, patient)) {
    return { status: 404, body: { error: 'Patient not found' } };
  }

  // An admin stopped all outreach for this patient (0123). Assigning would
  // put calls and texts back on their schedule, so it is refused until an
  // admin allows outreach again. Restart journey goes through here too.
  if (await isPatientOutreachStopped(patientId)) {
    logger.warn('Refused protocol assignment: outreach stopped for patient', { userId, patientId, templateId });
    return {
      status: 409,
      body: {
        error: 'Outreach for this patient was stopped by an admin. An admin must allow outreach again before a protocol can be assigned.',
        code: PATIENT_OUTREACH_STOPPED_CODE,
      },
    };
  }

  // Verify template exists
  const templateResult = await protocolTemplateRepository.findWithTouchpoints(templateId);
  if (!templateResult) {
    return { status: 404, body: { error: 'Protocol template not found' } };
  }

  // Org isolation (doc 12): the assigner must be able to see the template,
  // and an org-owned template can only be assigned to that org's patients.
  if (!templateVisibleInScope(templateResult.template, actor.orgScopeIds, userId)) {
    return { status: 404, body: { error: 'Protocol template not found' } };
  }
  if (
    templateResult.template.organizationId &&
    patient.organizationId !== templateResult.template.organizationId
  ) {
    return {
      status: 400,
      body: { error: 'Protocol template belongs to a different organization than the patient' },
    };
  }

  const presetKey = templateResult.template.presetKey || '';

  // Department gate (ED pilot, migration 0076). An 'ed' research assistant may
  // only assign ED protocols and a 'ctp' care manager only CTP ones. NULL
  // department (every legacy user) and platform roles are unscoped.
  //
  // Enforced HERE, not only in the enrollment UI's tile filter: a filtered
  // dropdown is a hint, and this endpoint is reachable directly.
  const assignerDepartment = actor.department ?? null;
  if (assignerDepartment && !isPlatformRole(actor.role)) {
    const presetFamily = presetKey.startsWith('ed_')
      ? 'ed'
      : presetKey.startsWith('hf_') || presetKey.startsWith('ctp_')
        ? 'ctp'
        : null;
    if (presetFamily && presetFamily !== assignerDepartment) {
      logger.warn('Blocked cross-department protocol assignment', {
        userId,
        assignerDepartment,
        presetKey,
        patientId,
      });
      return {
        status: 403,
        body: { error: `Your department (${assignerDepartment}) cannot assign this protocol.` },
      };
    }
  }

  // Wound care ED protocol (FEATURE_WOUND_CARE_PROTOCOL): site, language,
  // wound type and no ED study diagnosis. The org lookup runs only for the
  // wound care preset, so every other assignment is untouched.
  if (isWoundCarePresetKey(presetKey)) {
    const org = patient.organizationId
      ? await organizationRepository.getById(patient.organizationId).catch(() => null)
      : null;
    const woundCheck = checkWoundCareAssignment(presetKey, patient, org?.slug ?? null);
    if (woundCheck && !woundCheck.ok) {
      logger.warn('Blocked wound care protocol assignment', { userId, patientId, reason: woundCheck.error });
      return { status: woundCheck.status, body: { error: woundCheck.error } };
    }
  }

  // One ED arm at a time (P0-2). Only an ED preset pays for this lookup.
  if (isEdPresetKey(presetKey)) {
    const activeEd = await findActiveEdProtocols(patientId);
    if (activeEd.length > 0) {
      if (input.replaceExisting !== true) {
        logger.warn('Refused second active ED protocol', {
          userId,
          patientId,
          templateId,
          activeProtocolId: activeEd[0].protocolId,
        });
        return {
          status: 409,
          body: {
            error: `This patient already has an active ED protocol (${activeEd[0].presetKey}). Cancel it first, or send replaceExisting: true to replace it.`,
            code: ED_PROTOCOL_ALREADY_ACTIVE,
            activePresetKey: activeEd[0].presetKey,
          },
        };
      }
      for (const existing of activeEd) {
        // A new protocol is assigned right below, so the patient's status
        // label is not cleared in between.
        await cancelPatientProtocol(existing.protocolId, 'replaced_by_assignment', {
          resetPatientStatus: false,
        });
        logger.info('Replaced active ED protocol on assignment', {
          userId,
          patientId,
          cancelledProtocolId: existing.protocolId,
          templateId,
        });
      }
    }
  }

  // ========================================================================
  // ANCHOR VALIDATION FOR CTP PROTOCOLS
  // ========================================================================

  // Check if this is a TEST protocol (bypasses strict validation for rapid testing)
  const isTestProtocol = presetKey.includes('test_protocol');

  // CTP Home Visit protocols - if no anchor date provided, use current time for immediate start
  const isCTPHomeVisit = presetKey.includes('ctp_visit') || presetKey.includes('home_visit');

  // CTP Labs protocols use current time as anchor if not provided
  const isCTPLabs = presetKey.includes('ctp_lab') || presetKey.includes('labs');

  // Determine the anchor date for scheduling
  let effectiveAnchorDate: Date | null = null;
  let effectiveAnchorType = anchorType;

  // IMPORTANT: For quick-assignment from the dashboard (PatientRow),
  // we MUST default anchorDate to current time if not provided,
  // even for CTP Home Visit protocols.
  if (isTestProtocol) {
    // Test protocols use current time as anchor for immediate execution
    effectiveAnchorDate = new Date();
    effectiveAnchorType = 'test';
  } else if (isCTPHomeVisit) {
    // CTP Home Visit: use provided anchor date or default to current time for immediate start
    // This is crucial for avoiding 400 errors when assigning from the patient list dropdown
    effectiveAnchorDate = anchorDate ? new Date(anchorDate) : new Date();
    effectiveAnchorType = anchorDate ? 'scheduled_visit' : 'immediate';
  } else if (isCTPLabs) {
    effectiveAnchorDate = anchorDate ? new Date(anchorDate) : new Date();
    effectiveAnchorType = 'lab_order';
  }

  // Prefer an explicit start or CTP/test anchor, then discharge. A past
  // discharge day is clamped to now so late enrollment does not materialize
  // an entire cascade in the past (empty "today" calendar + overdue dials).
  // Anchors and explicit startDate are honored as-is.
  const { startDate: protocolStartDate, clampedFromDischarge } = resolveProtocolStartDate({
    explicitStartDate: startDate ?? effectiveAnchorDate ?? null,
    preferredStartDate: patient.dischargeDate ?? null,
    // ED: the discharge date is the enrollment day, so Day 0 starts now.
    pastSameDayStartsNow: isEdPresetKey(presetKey),
  });

  // Create patient protocol assignment with anchor metadata
  const patientProtocol = await patientProtocolRepository.create({
    patientId,
    templateId,
    startDate: protocolStartDate,
    status: 'active',
    language: (language || patient.language || 'en') as NewPatientProtocol['language'],
    caregiverPhone: caregiverPhone || null,
    caregiverName: caregiverName || null,
    caregiverMode: (caregiverMode ||
      templateResult.template.caregiverMode ||
      null) as NewPatientProtocol['caregiverMode'],
    assignedBy: userId,
    // Anchor fields
    anchorType: effectiveAnchorType,
    anchorDate: effectiveAnchorDate,
    anchorConfirmed: anchorConfirmed || false,
    anchorConfirmedBy: anchorConfirmed ? userId : null,
    triggerSource: 'manual_assignment',
  });

  const scheduledTouchpoints = await patientProtocolRepository.scheduleTemplateTouchpoints(
    patientProtocol.id,
    protocolStartDate,
    templateResult.template,
    templateResult.touchpoints
  );

  // Contact-timing benchmark: shift automated CALL touchpoints to the best time
  // of day (WPH Cares benchmark + patient/medication factors). No-op unless
  // FEATURE_CONTACT_TIME_REASONING is enabled. Best-effort — it must never
  // block assignment. When it moves anything, re-read so the start-time logic
  // below reflects the adjusted times.
  let effectiveTouchpoints = scheduledTouchpoints;
  try {
    const { applyBenchmarkTimingToProtocol } = await import(
      '../../../../packages/scheduler/src/apply-benchmark-timing'
    );
    const { adjusted } = await applyBenchmarkTimingToProtocol(patientProtocol.id);
    if (adjusted > 0) {
      effectiveTouchpoints = await patientProtocolRepository.findScheduledTouchpoints(
        patientProtocol.id
      );
    }
  } catch (benchmarkError) {
    logger.warn('Benchmark contact timing failed; keeping template times', {
      patientProtocolId: patientProtocol.id,
      error: benchmarkError instanceof Error ? benchmarkError.message : String(benchmarkError),
    });
  }

  // Nov 6, 2026: the in-ED teach-back call waits for the RA to press Start on
  // the profile (no timer), and the patient gets one text saying Heather will
  // call shortly. Runs before the contact timing, which leaves held calls alone.
  if (!isTestProtocol) {
    const held = await holdInEdSessionForRaStart(
      patientProtocol.id,
      patientProtocol.language ?? patient.language ?? 'en',
      patientId
    );
    if (held) {
      effectiveTouchpoints = await patientProtocolRepository.findScheduledTouchpoints(patientProtocol.id);
    }
  }

  // Enrollment contact timing (Royi, 2026-10-15): a heads-up text first, and no
  // call sooner than 5 minutes after assignment. Test protocols keep their own
  // timing on purpose. Never throws.
  if (!isTestProtocol) {
    const { applyEnrollmentContactTiming } = await import(
      '../../../../packages/scheduler/src/enrollment-contact-timing'
    );
    const { changed } = await applyEnrollmentContactTiming(patientProtocol.id, {
      language: patientProtocol.language ?? patient.language ?? 'en',
    });
    if (changed > 0) {
      effectiveTouchpoints = await patientProtocolRepository.findScheduledTouchpoints(
        patientProtocol.id
      );
    }
  }

  // Determine whether to execute now or defer until the scheduled time.
  // The first touchpoint's scheduledAt tells us when the protocol should start.
  const firstScheduledAt =
    effectiveTouchpoints.length > 0
      ? new Date(
          Math.min(...effectiveTouchpoints.map((tp) => new Date(tp.scheduledAt).getTime()))
        )
      : null;
  const now = new Date();
  const shouldExecuteNow = executeImmediately && (!firstScheduledAt || firstScheduledAt <= now);

  logger.info('Assigned protocol to patient', {
    patientId,
    templateId,
    protocolId: patientProtocol.id,
    touchpointsScheduled: scheduledTouchpoints.length,
    startDate: protocolStartDate,
    clampedFromDischarge,
    anchorType: effectiveAnchorType,
    anchorDate: effectiveAnchorDate,
    firstScheduledAt,
    shouldExecuteNow,
  });

  // Execute now if scheduled time is in the past, otherwise defer to the cron safety net
  let immediateExecution = null;
  if (shouldExecuteNow) {
    try {
      const { executeProtocolSequence } = await import(
        '../../../../packages/scheduler/src/protocol-executor'
      );
      immediateExecution = await executeProtocolSequence(patientProtocol.id);
      logger.info('Immediate execution completed', {
        protocolId: patientProtocol.id,
        ...immediateExecution,
      });
    } catch (execError) {
      logger.error('Error in immediate execution', execError);
      immediateExecution = { executed: 0, errors: 1, waitingForCall: false };
    }
  } else if (firstScheduledAt) {
    logger.info('Protocol deferred for future execution', {
      protocolId: patientProtocol.id,
      firstScheduledAt,
      delayMs: firstScheduledAt.getTime() - now.getTime(),
    });
  }

  return {
    status: 201,
    body: {
      protocol: patientProtocol,
      template: templateResult.template,
      scheduledTouchpoints: effectiveTouchpoints,
      immediateExecution,
      scheduledFor: shouldExecuteNow ? null : firstScheduledAt,
    },
  };
}

/**
 * Nov 6, 2026: hold the in-ED teach-back call for the RA's Start button and
 * queue one heads-up text ("you'll get a call from me shortly"). The call's
 * purpose decides it, so every ED arm with an in-ED session is covered and no
 * pinned preset changes. Returns true when a call was held. Never throws: a
 * failure leaves today's timing, so the patient is still called.
 */
/** Nov 9, 2026: a heads-up sent this recently (e.g. before Restart journey) is not sent again. */
const HEADS_UP_REPEAT_WINDOW_MS = 60 * 60 * 1000;

/** Whether this patient already got (or has queued) an enrollment heads-up text within the window. */
async function recentHeadsUpExists(patientId: string, purpose: string, now: Date): Promise<boolean> {
  const protocols = await patientProtocolRepository.findByPatientId(patientId);
  for (const protocol of protocols) {
    const rows = await patientProtocolRepository.findScheduledTouchpoints(protocol.id);
    for (const row of rows) {
      const snapshot = (row.definitionSnapshot ?? {}) as { purpose?: string };
      const rowPurpose = (snapshot.purpose ?? '').replace(/^manual_/, '');
      if (rowPurpose !== purpose) continue;
      if (row.status !== 'completed' && row.status !== 'pending') continue;
      const at = new Date((row as { executedAt?: Date | string | null }).executedAt ?? row.scheduledAt).getTime();
      if (now.getTime() - at < HEADS_UP_REPEAT_WINDOW_MS) return true;
    }
  }
  return false;
}

async function holdInEdSessionForRaStart(protocolId: string, language: string, patientId: string): Promise<boolean> {
  try {
    const { ENROLLMENT_HEADS_UP_SMS_PURPOSE, ENROLLMENT_RA_START_HEADS_UP_SMS, RA_START_HOLD_REASON } = await import(
      '../../../../packages/scheduler/src/enrollment-contact-timing'
    );
    const rows = await patientProtocolRepository.findScheduledTouchpoints(protocolId);
    let held = 0;
    for (const row of rows) {
      const snapshot = (row.definitionSnapshot ?? {}) as { channel?: string; purpose?: string };
      if (row.status !== 'pending' || snapshot.channel !== 'call' || snapshot.purpose !== 'ed_teachback_session') continue;
      if (await patientProtocolRepository.holdTouchpointForRaStart(row.id, RA_START_HOLD_REASON)) held += 1;
    }
    if (held === 0) return false;
    logger.info('In-ED teach-back call held for the RA to start', { protocolId, held });
    // The call is held either way; a failed text only loses the heads-up.
    try {
      if (await recentHeadsUpExists(patientId, ENROLLMENT_HEADS_UP_SMS_PURPOSE, new Date())) {
        logger.info('Enrollment heads-up text already sent within the hour; not sent again', { protocolId });
        return true;
      }
      await patientProtocolRepository.addTouchpointToProtocol(protocolId, {
        channel: 'sms',
        scheduledAt: new Date(),
        purpose: ENROLLMENT_HEADS_UP_SMS_PURPOSE,
        messageTemplate: ENROLLMENT_RA_START_HEADS_UP_SMS[language === 'es' ? 'es' : 'en'],
      });
    } catch (error) {
      logger.warn('Could not queue the enrollment heads-up text', {
        protocolId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  } catch (error) {
    logger.warn('Could not hold the in-ED call for the RA; keeping the timed call', {
      protocolId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
