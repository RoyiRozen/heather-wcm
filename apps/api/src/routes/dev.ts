import express from 'express';
import { registerPatientParamScopeGuard } from '../middleware/org-scope';
import type { Request, Response, NextFunction } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { devPatientTestingRepository } from '../../../../packages/storage/src/repositories/dev-patient-testing-repository';
import { patientMemoryV2Repository } from '../../../../packages/storage/src/repositories/patient-memory-v2-repository';
import { clinicalConcernRepository } from '../../../../packages/storage/src/repositories/clinical-concern-repository';
import { patientCallSummaryRepository } from '../../../../packages/storage/src/repositories/patient-call-summary-repository';
import { patientDaySummaryRepository } from '../../../../packages/storage/src/repositories/patient-day-summary-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { isLastCallSummaryEnabled } from '../../../../packages/triage/src/last-call-summary';
import { dayKeyOf } from '../../../../packages/triage/src/day-call-summary';
import { buildRecentContactBlock } from '../../../../packages/models/src/language-guidelines';
import { parseStructuredCallSummary } from '../../../../packages/storage/src/types/call-summary';
import {
  buildPatientMemoryAgenda,
  startPatientMemoryV2ForTranscript,
  processDuePatientMemoryV2,
} from '../../../../packages/triage/src/patient-memory-v2';
import { requireAuth } from '../middleware/auth';
import {
  buildCallAttemptMemory,
  buildOpeningInstruction,
} from '../../../../packages/triage/src/call-attempt-memory';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { resolveHeatherEscalationMode } from '../lib/heather-production-config';
import { loadPatientContextFromDatabase } from '../lib/patient-context-loader';
import { buildRealtimeAutoVoiceConfigSet, resolveVoiceProtocol } from '../lib/voice-phase-config';
import { buildEdDischargeContextForPatient } from '../lib/ed-discharge-context';
import { isEdDischargeProtocolEnabled } from '../lib/feature-flags';
import {
  buildCallerFirstSessionBlock,
  isAwaitingCallerFirstTurn,
  isGreetingAlreadySpoken,
  resolveOutboundVoiceGreetingMode,
} from '../lib/voice-greeting-mode';
import { isPlatformRole } from '../middleware/org-scope';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { protocolTemplateRepository } from '../../../../packages/storage/src/repositories/protocol-template-repository';
import { isResettableTestPatient } from '../lib/test-patient';
import { findEdTeachBackSession } from '../lib/ed-teachback-session';
import {
  START_OVER_CONFIRMATION,
  resolveEdArmPresetKey,
  startOverEdTestPatient,
} from '../lib/ed-test-patient';

const logger = createLogger('dev-routes');
const router = express.Router();
// Org isolation (doc 12): every :patientId route on this router 404s for
// scoped users when the patient is outside their organizations.
registerPatientParamScopeGuard(router);


async function loadDevStatePart<T>(
  label: string,
  loader: () => Promise<T>,
  fallback: T,
  warnings: string[]
): Promise<T> {
  try {
    return await loader();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(`${label}: ${message}`);
    logger.warn('Dev patient state section failed', { label, error: message });
    return fallback;
  }
}

function requireDevUser(req: Request, res: Response, next: NextFunction) {
  const role = req.user?.role;
  const professionalRole = req.user?.professionalRole;
  if (
    role !== 'admin' &&
    role !== 'developer' &&
    role !== 'dev' &&
    professionalRole !== 'technical_team'
  ) {
    res.status(403).json({ error: 'Developer access required' });
    return;
  }
  next();
}

async function requirePatient(req: Request, res: Response, next: NextFunction) {
  const { patientId } = req.params;
  const patient = await patientRepository.findById(patientId);
  if (!patient) {
    res.status(404).json({ error: 'Patient not found' });
    return;
  }
  next();
}

/**
 * Is this patient positively marked as test data? (lib/test-patient.ts)
 * Loads the org slug too, since a `demo` / `clinical-studio` org counts.
 */
async function loadResettableState(patientId: string) {
  const patient = await patientRepository.findById(patientId);
  if (!patient) return { patient: null, orgSlug: null, resettable: false } as const;
  const org = patient.organizationId
    ? await organizationRepository.getById(patient.organizationId)
    : null;
  const orgSlug = org?.slug ?? null;
  return { patient, orgSlug, resettable: isResettableTestPatient(patient, orgSlug) };
}

const NOT_A_TEST_PATIENT = {
  error: 'Only test patients can be changed from the tester controls.',
  code: 'NOT_A_TEST_PATIENT',
} as const;

/**
 * ED session fix P0-7: every time-travel route that CHANGES data refuses a
 * patient that is not marked as test data, unless the user is an admin or a
 * developer (their workflows are unchanged). A technical-team tester can no
 * longer fast-forward, tick, clear or restore a live heart-failure patient.
 * Fails closed: if the lookup errors, the request is refused.
 *
 * Deliberately NOT applied to `DELETE /time-travel/patients/:patientId` (back
 * to real time): that only removes a simulated clock and cancels the pending
 * rows it created, which is the safe direction for any patient.
 */
export async function requireTestPatientUnlessPlatform(
  req: Request,
  res: Response,
  next: NextFunction
) {
  if (isPlatformRole(req.user?.role)) {
    next();
    return;
  }
  try {
    const { resettable } = await loadResettableState(req.params.patientId);
    if (!resettable) {
      logger.warn('Tester control refused on a non-test patient', {
        patientId: req.params.patientId,
        userId: req.user?.id,
        path: req.route?.path,
      });
      res.status(403).json(NOT_A_TEST_PATIENT);
      return;
    }
    next();
  } catch (error) {
    logger.error('Test-patient check failed; refusing the tester control', error, {
      patientId: req.params.patientId,
    });
    res.status(500).json({ error: 'Could not check whether this is a test patient' });
  }
}

/**
 * What the tester bar may offer for this patient (ED session fix P0-7):
 * whether it is a resettable test patient, its ED arm (null = not an ED
 * patient), and where its in-ED teach-back stands — 'pending' (a session is
 * waiting to run), 'ran' (only finished sessions: the button reruns one) or
 * 'none' (no in-ED session on this arm).
 */
async function loadTestControls(patientId: string) {
  const { patient, resettable } = await loadResettableState(patientId);
  if (!patient) return null;
  const protocols = await patientProtocolRepository.findByPatientId(patientId);
  const rows: Array<{ presetKey: string | null; createdAt: Date | null }> = [];
  for (const protocol of protocols) {
    if (!protocol.templateId) continue;
    const template = await protocolTemplateRepository.findById(protocol.templateId);
    rows.push({ presetKey: template?.presetKey ?? null, createdAt: protocol.createdAt ?? null });
  }
  const edArmPresetKey = resolveEdArmPresetKey(rows);
  let teachBack: 'pending' | 'ran' | 'none' = 'none';
  if (edArmPresetKey) {
    const { target, lastRun } = await findEdTeachBackSession(patientId);
    teachBack = target ? 'pending' : lastRun ? 'ran' : 'none';
  }
  return { resettable, edArmPresetKey, teachBack };
}

router.use(requireAuth, requireDevUser);

router.get(
  '/time-travel/patients/:patientId',
  requirePatient,
  async (req: Request, res: Response) => {
    try {
      const { patientId } = req.params;
      const warnings: string[] = [];
      const realNow = new Date();
      const [override, checkpoints, review, runs, topicStates, memoryEvents, loops, concerns, agenda, testControls] = await Promise.all([
        loadDevStatePart(
          'time override',
          () => devPatientTestingRepository.getTimeOverride(patientId),
          undefined,
          warnings
        ),
        loadDevStatePart(
          'checkpoints',
          () => devPatientTestingRepository.listCheckpoints(patientId),
          [],
          warnings
        ),
        loadDevStatePart('protocol review', () => devPatientTestingRepository.getProtocolReview(patientId), null, warnings),
        loadDevStatePart(
          'memory runs',
          () => patientMemoryV2Repository.listRunsByPatientId(patientId, 10),
          [],
          warnings
        ),
        loadDevStatePart(
          'topic states',
          () => patientMemoryV2Repository.findTopicStatesByPatientId(patientId),
          [],
          warnings
        ),
        loadDevStatePart(
          'memory events',
          () => patientMemoryV2Repository.findEventsByPatientId(patientId, 200),
          [],
          warnings
        ),
        loadDevStatePart(
          'active loops',
          () => patientMemoryV2Repository.findActiveLoops(patientId),
          [],
          warnings
        ),
        loadDevStatePart(
          'clinical concerns',
          () => clinicalConcernRepository.findByPatientIdWithRecentObservations(patientId, {
            includeResolved: true,
            observationsPerConcern: 25,
          }),
          [],
          warnings
        ),
        loadDevStatePart(
          'agenda',
          () => buildPatientMemoryAgenda(patientId, { useDevPatientClock: true }),
          {
            now: realNow.toISOString(),
            criticalContext: 'No agenda preview.',
            availableTopics: [],
            loops: [],
            concerns: [],
          },
          warnings
        ),
        loadDevStatePart('test controls', () => loadTestControls(patientId), null, warnings),
      ]);

      res.json({
        realNow: realNow.toISOString(),
        simulatedNow: override?.simulatedNow?.toISOString?.() ?? null,
        override,
        checkpoints,
        protocolReview: review,
        latestRun: runs[0] ?? null,
        runs,
        topicStates,
        memoryEvents,
        loops,
        concerns,
        agenda,
        testControls,
        warnings,
      });
    } catch (error) {
      logger.error('Failed to load dev patient time-travel state', error);
      res.status(500).json({ error: 'Failed to load dev patient state' });
    }
  }
);

router.post('/time-travel/patients/:patientId/protocol-review/start', requirePatient, requireTestPatientUnlessPlatform, async (req: Request, res: Response) => {
  try {
    const dayZeroAt = new Date(req.body?.dayZeroAt);
    if (Number.isNaN(dayZeroAt.getTime())) {
      res.status(400).json({ error: 'dayZeroAt must be a valid date' });
      return;
    }
    const review = await devPatientTestingRepository.startProtocolReview(req.params.patientId, dayZeroAt, req.user?.id);
    res.json({ review, warning: 'External side effects such as sent SMS, pages, and Twilio calls are not undone.' });
  } catch (error) { logger.error('Failed to start protocol review', error); res.status(500).json({ error: 'Failed to start protocol review' }); }
});

router.post('/time-travel/patients/:patientId/protocol-review/steps/:stepId/select', requirePatient, requireTestPatientUnlessPlatform, async (req: Request, res: Response) => {
  try { res.json({ review: await devPatientTestingRepository.selectProtocolReviewStep(req.params.patientId, req.params.stepId, req.user?.id) }); }
  catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to select checkpoint' }); }
});

router.post('/time-travel/patients/:patientId/protocol-review/steps/:stepId/prepare', requirePatient, requireTestPatientUnlessPlatform, async (req: Request, res: Response) => {
  try { res.json({ step: await devPatientTestingRepository.prepareProtocolReviewStep(req.params.patientId, req.params.stepId, req.user?.id) }); }
  catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to prepare checkpoint' }); }
});

router.post('/time-travel/patients/:patientId/protocol-review/steps/:stepId/attach-call', requirePatient, requireTestPatientUnlessPlatform, async (_req: Request, res: Response) => {
  // Checkpoint provenance is established atomically by the outbound-call route.
  // Accepting an arbitrary session ID here allowed callbacks or ad-hoc calls to
  // be mistaken for the prepared protocol checkpoint.
  res.status(409).json({
    error: 'Calls cannot be attached manually. Launch the checkpoint call from the test lab.',
  });
});

router.post('/time-travel/patients/:patientId/protocol-review/steps/:stepId/process', requirePatient, requireTestPatientUnlessPlatform, async (req: Request, res: Response) => {
  try {
    const result = await devPatientTestingRepository.resolveProtocolReviewTranscript(
      req.params.patientId,
      req.params.stepId
    );
    if (result.state === 'no_contact' || result.state === 'failed') {
      const review = await devPatientTestingRepository.completeProtocolReviewTerminalAttempt(
        req.params.patientId,
        req.params.stepId,
        result.session.id,
        result.state === 'no_contact' ? 'not_reached' : 'call_failed',
        result.state === 'no_contact' ? result.transcript?.id : null
      );
      res.json({
        review,
        processing: false,
        outcome: result.state,
        reason: result.reason,
        transcriptId: result.state === 'no_contact' ? result.transcript?.id ?? null : null,
        memoryRunId: null,
      });
      return;
    }
    const { session, transcript } = result;
    // Kick off memory extraction WITHOUT blocking the request. The client
    // re-polls this endpoint (which is idempotent) until the run completes, so a
    // slow extraction no longer hangs the HTTP request or the test-lab UI.
    const memoryRun = await startPatientMemoryV2ForTranscript(transcript.id, {
      useDevPatientClock: true,
    });
    if (memoryRun.status !== 'completed') {
      // Extraction still running in the background; do not advance the checkpoint
      // yet. Return the current review so the panel can keep rendering.
      const review = await devPatientTestingRepository.getProtocolReview(req.params.patientId);
      res.json({
        review,
        processing: true,
        outcome: 'conversation',
        transcriptId: transcript.id,
        memoryRunId: memoryRun.id,
      });
      return;
    }
    const review = await devPatientTestingRepository.completeProtocolReviewStep(
      req.params.patientId,
      req.params.stepId,
      session.id,
      transcript.id,
      memoryRun.id
    );
    res.json({
      review,
      processing: false,
      outcome: 'conversation',
      transcriptId: transcript.id,
      memoryRunId: memoryRun.id,
    });
  } catch (error) {
    logger.warn('Failed to process protocol review checkpoint', {
      patientId: req.params.patientId,
      stepId: req.params.stepId,
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(409).json({ error: error instanceof Error ? error.message : 'Failed to process checkpoint' });
  }
});

router.post('/time-travel/patients/:patientId/protocol-review/steps/:stepId/complete', requirePatient, requireTestPatientUnlessPlatform, async (req: Request, res: Response) => {
  try {
    const review = await devPatientTestingRepository.completeProtocolReviewStep(req.params.patientId, req.params.stepId, req.body?.sessionId, req.body?.transcriptId, req.body?.memoryRunId);
    res.json({ review });
  } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to complete checkpoint' }); }
});

router.post('/time-travel/patients/:patientId/protocol-review/steps/:stepId/rerun', requirePatient, requireTestPatientUnlessPlatform, async (req: Request, res: Response) => {
  try {
    // The summary MUST be dropped BEFORE invalidation, not after.
    //
    // patient_call_summaries.source_transcript_id is ON DELETE SET NULL, and
    // invalidateProtocolReviewFrom deletes the transcript. Deleting afterwards
    // matched nothing: the row survived with a null link, and since
    // findLatestByPatientId orders by generated_at it was still the newest note,
    // so a redone checkpoint kept being fed the discarded call's own summary.
    const priorReview = await devPatientTestingRepository.getProtocolReview(req.params.patientId);
    const discardedTranscriptIds = (priorReview?.steps ?? [])
      .filter((step: any) => step.id === req.params.stepId && step.transcript_id)
      .map((step: any) => String(step.transcript_id));

    // Calls that were never attached to a checkpoint produce summaries too, and
    // those are invisible to the step-driven sweep above. The rollback now
    // discards such transcripts (see rollbackProtocolReviewAttempts), but
    // patient_call_summaries.source_transcript_id is ON DELETE SET NULL and the
    // table is not in PATIENT_SCOPED_TABLES, so the note would survive with a
    // null link and still be the newest row findLatestByPatientId returns —
    // feeding a redone checkpoint the memory of a call that no longer exists.
    // Add every voice transcript at or after this checkpoint's baseline.
    const targetStep = (priorReview?.steps ?? []).find((step: any) => step.id === req.params.stepId);
    const baselineTranscriptIds = new Set(
      (Array.isArray(targetStep?.pre_snapshot?.transcripts)
        ? targetStep.pre_snapshot.transcripts
        : []
      )
        .map((row: any) => (row && typeof row === 'object' && row.id ? String(row.id) : null))
        .filter((id: string | null): id is string => Boolean(id))
    );
    try {
      const existing = await transcriptRepository
        .findByPatientIdAndChannel(req.params.patientId, 'voice')
        .catch(() => []);
      for (const transcript of existing) {
        if (!baselineTranscriptIds.has(transcript.id) && !discardedTranscriptIds.includes(transcript.id)) {
          discardedTranscriptIds.push(transcript.id);
        }
      }
    } catch (error) {
      logger.warn('Could not enumerate voice transcripts for checkpoint redo', {
        patientId: req.params.patientId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // Drops the note generated FROM the discarded call only. Summaries are stored
    // per call since 0065, so earlier checkpoints keep theirs — redoing Day 5 no
    // longer wipes Day 2's memory as the old per-patient row did.
    let clearedLastCallSummary = false;
    try {
      for (const transcriptId of discardedTranscriptIds) {
        const removed = await patientCallSummaryRepository.deleteBySourceTranscriptId(transcriptId);
        clearedLastCallSummary = clearedLastCallSummary || removed;
      }
    } catch (error) {
      logger.warn('Could not clear last-call summary on checkpoint redo', {
        patientId: req.params.patientId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (clearedLastCallSummary) {
      logger.info('Cleared last-call summary for checkpoint redo', {
        patientId: req.params.patientId,
        stepId: req.params.stepId,
      });
    }

    // The day rollups built from those calls go too, or the redone day would
    // keep showing a summary of the run being discarded. Invalidation runs FROM
    // this step, so every later day is discarded as well and reopens.
    try {
      const target = (priorReview?.steps ?? []).find((step: any) => step.id === req.params.stepId);
      const discardedDays = new Set(
        (priorReview?.steps ?? [])
          .filter((step: any) => !target || step.step_order >= target.step_order)
          .map((step: any) => dayKeyOf(new Date(step.planned_at)))
      );
      for (const day of discardedDays) {
        await patientDaySummaryRepository.deleteByPatientAndDay(req.params.patientId, day);
      }
    } catch (error) {
      logger.warn('Could not clear day summaries on checkpoint redo', {
        patientId: req.params.patientId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // Everything ELSE the discarded call produced — transcript, streaming
    // session, escalations, memory runs/events, concern observations, weight
    // logs — is rolled back here from the step's pre_snapshot. Summaries need
    // the separate handling above only because patient_call_summaries is not in
    // PATIENT_SCOPED_TABLES, so the snapshot never captured them.
    const review = await devPatientTestingRepository.invalidateProtocolReviewFrom(req.params.patientId, req.params.stepId, req.user?.id);
    res.json({
      review,
      clearedLastCallSummary,
      warning: 'External side effects such as sent SMS, pages, and Twilio calls are not undone.',
    });
  }
  catch (error) {
    // Logged because this returned a bare 400 for ~2 hours while every redo of a
    // completed checkpoint failed on a foreign-key violation, and nothing in the
    // logs said so — the only symptom was a button that appeared to do nothing.
    logger.error('Failed to re-run protocol review checkpoint', error, {
      patientId: req.params.patientId,
      stepId: req.params.stepId,
    });
    res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to re-run checkpoint' });
  }
});

router.post('/time-travel/patients/:patientId/protocol-review/steps/:stepId/drills', requirePatient, requireTestPatientUnlessPlatform, async (req: Request, res: Response) => {
  const variant = req.body?.variant;
  if (variant !== 'recheck' && variant !== 'med_change_safety') {
    res.status(400).json({ error: 'variant must be recheck or med_change_safety' });
    return;
  }
  try { res.json({ step: await devPatientTestingRepository.addProtocolReviewDrill(req.params.patientId, req.params.stepId, variant) }); }
  catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to add drill' }); }
});

router.put(
  '/time-travel/patients/:patientId',
  requirePatient,
  requireTestPatientUnlessPlatform,
  async (req: Request, res: Response) => {
    try {
      const simulatedNow = new Date(req.body?.simulatedNow);
      if (Number.isNaN(simulatedNow.getTime())) {
        res.status(400).json({ error: 'simulatedNow must be a valid date/time' });
        return;
      }
      const override = await devPatientTestingRepository.setTimeOverride(
        req.params.patientId,
        simulatedNow,
        req.user?.id
      );
      res.json({ override, realNow: new Date().toISOString() });
    } catch (error) {
      logger.error('Failed to set dev patient time override', error);
      res.status(500).json({ error: 'Failed to set patient clock' });
    }
  }
);

router.delete(
  '/time-travel/patients/:patientId',
  requirePatient,
  async (req: Request, res: Response) => {
    try {
      // Cancel any touchpoints CREATED while the sim clock was active (retries,
      // adaptive follow-ups), so ending a fast-forward leaves no real calls
      // queued for real dates. Best-effort: a cleanup failure must never block
      // resetting the clock. Rescheduled ORIGINAL touchpoints are not tagged, so
      // the real protocol schedule is left intact.
      const cancelledSimTouchpoints = await patientProtocolRepository
        .cancelSimClockCreatedPending(req.params.patientId)
        .catch((error) => {
          logger.warn('Failed to cancel sim-clock touchpoints on reset', {
            patientId: req.params.patientId,
            error: error instanceof Error ? error.message : String(error),
          });
          return 0;
        });
      await devPatientTestingRepository.resetTimeOverride(req.params.patientId);
      res.json({
        success: true,
        realNow: new Date().toISOString(),
        simulatedNow: null,
        cancelledSimTouchpoints,
      });
    } catch (error) {
      logger.error('Failed to reset dev patient time override', error);
      res.status(500).json({ error: 'Failed to reset patient clock' });
    }
  }
);

/**
 * Move the patient's simulated clock. Body is either `{ deltaMs }` (jump by a
 * fixed amount from the current simulated time — positive to fast-forward,
 * negative to rewind) or `{ toNextEvent: true }` (jump to the patient's next
 * pending scheduled touchpoint, so it comes due). Rewinding only moves the
 * simulated clock back; it does not un-fire calls or restore deleted history.
 */
router.post(
  '/time-travel/patients/:patientId/advance',
  requirePatient,
  requireTestPatientUnlessPlatform,
  async (req: Request, res: Response) => {
    try {
      const { patientId } = req.params;
      const existing = await devPatientTestingRepository.getTimeOverride(patientId);
      const current = existing?.simulatedNow ?? new Date();

      let target: Date;
      if (req.body?.toNextEvent) {
        // The in-ED call waiting for the RA's Start counts as the next call: the
        // tick releases that hold on a test patient and places it (Nov 10, 2026).
        const { RA_START_HOLD_REASON } = await import(
          '../../../../packages/scheduler/src/enrollment-contact-timing'
        );
        const next = await patientProtocolRepository.findNextPendingTouchpointForPatient(
          patientId,
          current,
          { includeHeldFor: RA_START_HOLD_REASON }
        );
        if (!next) {
          res.json({
            override: existing ?? null,
            simulatedNow: current.toISOString(),
            realNow: new Date().toISOString(),
            message: 'No upcoming scheduled call to jump to.',
          });
          return;
        }
        // Land one second past the scheduled time so it is unambiguously due.
        target = new Date(new Date(next.scheduledAt).getTime() + 1000);
      } else {
        const deltaMs = Number(req.body?.deltaMs);
        if (!Number.isFinite(deltaMs) || deltaMs === 0) {
          res.status(400).json({
            error: 'deltaMs must be a non-zero number (positive to fast-forward, negative to rewind), or pass toNextEvent',
          });
          return;
        }
        target = new Date(current.getTime() + deltaMs);
      }

      const override = await devPatientTestingRepository.setTimeOverride(
        patientId,
        target,
        req.user?.id
      );
      res.json({
        override,
        simulatedNow: target.toISOString(),
        realNow: new Date().toISOString(),
      });
    } catch (error) {
      logger.error('Failed to advance dev patient clock', error);
      res.status(500).json({ error: 'Failed to advance patient clock' });
    }
  }
);

/**
 * Run the patient's due scheduled work AS OF their simulated clock — the piece
 * that makes fast-forwarding actually fire calls instead of only moving a
 * number. Dev-guarded (this router requires a dev user) and patient-scoped: the
 * production sweep is untouched and keeps using real wall-clock time. Refuses
 * unless a simulated clock is set, so it can never fire against real "now".
 */
router.post(
  '/time-travel/patients/:patientId/tick',
  requirePatient,
  requireTestPatientUnlessPlatform,
  async (req: Request, res: Response) => {
    try {
      const { patientId } = req.params;
      const override = await devPatientTestingRepository.getTimeOverride(patientId);
      if (!override?.simulatedNow) {
        res.status(400).json({ error: 'Enable simulated time before running a tick.' });
        return;
      }
      const asOf = override.simulatedNow;

      // Nov 6, 2026: on a test patient the bar also runs the in-ED call that
      // waits for the RA's Start button (real patients still need the button).
      const { RA_START_HOLD_REASON } = await import(
        '../../../../packages/scheduler/src/enrollment-contact-timing'
      );
      const released = new Set(
        await patientProtocolRepository.releaseRaStartHoldsForPatient(patientId, asOf, RA_START_HOLD_REASON)
      );

      const due = await patientProtocolRepository.findDuePendingForPatient(patientId, asOf);
      const { executeSingleTouchpoint } = await import(
        '../../../../packages/scheduler/src/protocol-executor'
      );

      const results: Array<{
        scheduledTouchpointId: string;
        success: boolean;
        message: string;
        /** 'call' | 'sms' | ... so the bar can say "1 call, 1 text" (Nov 11, 2026). */
        channel: string | null;
      }> = [];
      for (const item of due) {
        const outcome = await executeSingleTouchpoint(item.scheduledTouchpoint.id, { asOf });
        const snapshotChannel = (item.scheduledTouchpoint.definitionSnapshot as { channel?: unknown } | null)?.channel;
        results.push({
          scheduledTouchpointId: item.scheduledTouchpoint.id,
          success: outcome.success,
          message: outcome.message,
          channel:
            typeof snapshotChannel === 'string' ? snapshotChannel : (item.touchpoint?.channel ?? null),
        });
        // Not placed: back to waiting for Start, so the real scheduler never rings it.
        if (!outcome.success && released.has(item.scheduledTouchpoint.id)) {
          await patientProtocolRepository.holdTouchpointForRaStart(item.scheduledTouchpoint.id, RA_START_HOLD_REASON);
        }
      }

      res.json({
        simulatedNow: asOf.toISOString?.() ?? new Date(asOf).toISOString(),
        realNow: new Date().toISOString(),
        dueCount: due.length,
        executed: results.filter((r) => r.success).length,
        results,
      });
    } catch (error) {
      logger.error('Failed to run dev patient tick', error);
      res.status(500).json({ error: 'Failed to run patient tick' });
    }
  }
);

router.post(
  '/time-travel/patients/:patientId/clear-history',
  requirePatient,
  requireTestPatientUnlessPlatform,
  async (req: Request, res: Response) => {
    if (req.body?.confirmation !== 'CLEAR_PATIENT_HISTORY') {
      res.status(400).json({
        error: 'Explicit confirmation required',
        message: 'Send confirmation: CLEAR_PATIENT_HISTORY to clear this patient history.',
      });
      return;
    }

    try {
      const result = await devPatientTestingRepository.clearPatientHistory(req.params.patientId);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        patientId: req.params.patientId,
        ...result,
        warning: 'External side effects such as sent SMS, pages, and Twilio calls are not undone.',
      });
    } catch (error) {
      logger.error('Failed to clear dev patient history', error);
      const message = error instanceof Error ? error.message : 'Failed to clear patient history';
      res.status(500).json({ error: 'Failed to clear patient history', message });
    }
  }
);

router.post(
  '/time-travel/patients/:patientId/checkpoints',
  requirePatient,
  requireTestPatientUnlessPlatform,
  async (req: Request, res: Response) => {
    try {
      const checkpoint = await devPatientTestingRepository.createCheckpoint(
        req.params.patientId,
        String(req.body?.label || '').trim(),
        req.user?.id
      );
      res.json({ checkpoint });
    } catch (error) {
      logger.error('Failed to create dev patient checkpoint', error);
      res.status(500).json({ error: 'Failed to create checkpoint' });
    }
  }
);

router.post(
  '/time-travel/patients/:patientId/checkpoints/:checkpointId/restore',
  requirePatient,
  requireTestPatientUnlessPlatform,
  async (req: Request, res: Response) => {
    try {
      const checkpoints = await devPatientTestingRepository.listCheckpoints(req.params.patientId);
      if (!checkpoints.some((checkpoint) => checkpoint.id === req.params.checkpointId)) {
        res.status(404).json({ error: 'Checkpoint not found' });
        return;
      }
      const checkpoint = await devPatientTestingRepository.restoreCheckpoint(req.params.checkpointId);
      res.json({ checkpoint, warning: 'External side effects such as sent SMS/pages/Twilio calls are not undone.' });
    } catch (error) {
      logger.error('Failed to restore dev patient checkpoint', error);
      res.status(500).json({ error: 'Failed to restore checkpoint' });
    }
  }
);

router.delete(
  '/time-travel/patients/:patientId/checkpoints/:checkpointId',
  requirePatient,
  requireTestPatientUnlessPlatform,
  async (req: Request, res: Response) => {
    try {
      const checkpoints = await devPatientTestingRepository.listCheckpoints(req.params.patientId);
      if (!checkpoints.some((checkpoint) => checkpoint.id === req.params.checkpointId)) {
        res.status(404).json({ error: 'Checkpoint not found' });
        return;
      }
      await devPatientTestingRepository.deleteCheckpoint(req.params.checkpointId);
      res.json({ success: true });
    } catch (error) {
      logger.error('Failed to delete dev patient checkpoint', error);
      res.status(500).json({ error: 'Failed to delete checkpoint' });
    }
  }
);

router.post(
  '/time-travel/patients/:patientId/process-memory',
  requirePatient,
  requireTestPatientUnlessPlatform,
  async (req: Request, res: Response) => {
    try {
      const result = await processDuePatientMemoryV2({
        limit: Number(req.body?.limit || 5),
        discoverSms: true,
        useDevPatientClock: true,
      });
      const [runs, topicStates, memoryEvents, loops, concerns, agenda] = await Promise.all([
        patientMemoryV2Repository.listRunsByPatientId(req.params.patientId, 10),
        patientMemoryV2Repository.findTopicStatesByPatientId(req.params.patientId),
        patientMemoryV2Repository.findEventsByPatientId(req.params.patientId, 200),
        patientMemoryV2Repository.findActiveLoops(req.params.patientId),
        clinicalConcernRepository.findByPatientIdWithRecentObservations(req.params.patientId, {
          includeResolved: true,
          observationsPerConcern: 25,
        }),
        buildPatientMemoryAgenda(req.params.patientId, { useDevPatientClock: true }),
      ]);
      res.json({ result, runs, latestRun: runs[0] ?? null, topicStates, memoryEvents, loops, concerns, agenda });
    } catch (error) {
      logger.error('Failed to process due Patient Memory V2 runs from dev panel', error);
      res.status(500).json({ error: 'Failed to process memory runs' });
    }
  }
);

/**
 * POST /api/dev/time-travel/patients/:patientId/restart-teach-back
 *
 * Tester bar "Start teach-back" / "Run teach-back again" (ED session fix
 * P0-7). Test patients only (403 otherwise, for every role). Finds the in-ED
 * session with the same lookup as the enrollment banner's start-teach-back:
 *   - a session still waiting to run is pulled to NOW and run — including one
 *     long overdue (RA enrollment anchors Day 0 at the discharge midnight, so
 *     the scheduler never dialed it);
 *   - otherwise the latest finished session is copied (same checklist, prompt
 *     and variant) WITHOUT the daily call cap — testers rerun it many times a
 *     day — and the copy is run; a copy that fails to run is cancelled.
 */
export async function restartTeachBackHandler(req: Request, res: Response): Promise<void> {
  try {
    const { patientId } = req.params;
    const gate = await loadResettableState(patientId);
    if (!gate.patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    if (!gate.resettable) {
      res.status(403).json(NOT_A_TEST_PATIENT);
      return;
    }

    const { target, lastRun } = await findEdTeachBackSession(patientId);
    let touchpointId: string;
    let rerunOf: string | null = null;
    let releasedHold = false;
    if (target) {
      // Nov 27, 2026 (Hal Jordan run 4): the in-ED call is held for the RA's
      // start (is_blocked), so pressing this button only got "blocked by an
      // unmet dependency". Release the hold like the banner's start-teach-back.
      const { RA_START_HOLD_REASON } = await import('../../../../packages/scheduler/src/enrollment-contact-timing');
      releasedHold = await patientProtocolRepository.releaseRaStartHold(target.id, RA_START_HOLD_REASON);
      await patientProtocolRepository.rescheduleTouchpoint(target.id, new Date());
      touchpointId = target.id;
    } else if (lastRun) {
      // Test patient confirmed above: the only caller allowed to skip the cap.
      const clone = await patientProtocolRepository.cloneScheduledTouchpointForRerun(
        lastRun.id,
        new Date(),
        { skipDailyCap: true }
      );
      touchpointId = clone.id;
      rerunOf = lastRun.id;
    } else {
      res.status(404).json({
        error: 'No teach-back session found for this patient',
        code: 'NO_TEACHBACK_SESSION',
        hint: 'This patient may be on the follow-up-only arm, which has no in-ED session.',
      });
      return;
    }

    const { executeSingleTouchpoint } = await import(
      '../../../../packages/scheduler/src/protocol-executor'
    );
    const result = await executeSingleTouchpoint(touchpointId);
    if (result.success) {
      logger.info('Tester restarted the in-ED teach-back', {
        patientId,
        touchpointId,
        rerunOf: rerunOf ?? undefined,
        userId: req.user?.id,
      });
      res.json({ success: true, message: result.message, touchpointId, rerun: Boolean(rerunOf), rerunOf });
      return;
    }
    // A copy that never ran must not linger as a stray pending call.
    if (rerunOf) {
      await patientProtocolRepository.cancelTouchpointIfPending(touchpointId);
    }
    // Not placed: back to waiting for the start button, never ringing on its own.
    if (releasedHold) {
      const { RA_START_HOLD_REASON } = await import('../../../../packages/scheduler/src/enrollment-contact-timing');
      await patientProtocolRepository.holdTouchpointForRaStart(touchpointId, RA_START_HOLD_REASON);
    }
    res.status(400).json({
      success: false,
      message: result.message,
      touchpointId,
      rerun: Boolean(rerunOf),
      rerunOf,
      copyCancelled: Boolean(rerunOf),
    });
  } catch (error) {
    logger.error('Failed to restart the in-ED teach-back', error, { patientId: req.params.patientId });
    res.status(500).json({ error: 'Failed to restart the teach-back session' });
  }
}

router.post('/time-travel/patients/:patientId/restart-teach-back', restartTeachBackHandler);

/**
 * POST /api/dev/time-travel/patients/:patientId/start-over
 * Body: { confirm: 'START_OVER' }
 *
 * Tester bar "Start over" (ED session fix P0-7). Test patients only. Never
 * clears history (that would delete the clinicians' ratings): builds a fresh
 * copy of this test patient on the same ED arm, starting now, then cancels
 * this patient's protocols and closes its open escalations
 * (lib/ed-test-patient.ts). Returns { newPatientId, … }.
 */
export async function startOverHandler(req: Request, res: Response): Promise<void> {
  if (req.body?.confirm !== START_OVER_CONFIRMATION) {
    res.status(400).json({
      error: 'Explicit confirmation required',
      message: `Send confirm: ${START_OVER_CONFIRMATION} to start this test patient over.`,
    });
    return;
  }
  try {
    const gate = await loadResettableState(req.params.patientId);
    if (!gate.patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    if (!gate.resettable) {
      res.status(403).json(NOT_A_TEST_PATIENT);
      return;
    }
    const result = await startOverEdTestPatient({
      source: gate.patient,
      actor: {
        userId: req.user?.id,
        role: req.user?.role,
        department: req.user?.department ?? null,
        orgScopeIds: req.orgScope?.organizationIds,
      },
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    logger.error('Failed to start the test patient over', error, { patientId: req.params.patientId });
    res.status(500).json({ error: 'Failed to start the test patient over' });
  }
}

router.post('/time-travel/patients/:patientId/start-over', startOverHandler);

router.get(
  '/time-travel/patients/:patientId/agenda-preview',
  requirePatient,
  async (req: Request, res: Response) => {
    try {
      const agenda = await buildPatientMemoryAgenda(req.params.patientId, {
        useDevPatientClock: true,
      });
      res.json({ agenda });
    } catch (error) {
      logger.error('Failed to build Patient Memory V2 agenda preview', error);
      res.status(500).json({ error: 'Failed to build agenda preview' });
    }
  }
);

router.get(
  '/time-travel/patients/:patientId/next-call-system-prompt',
  requirePatient,
  async (req: Request, res: Response) => {
    try {
      const { patientId } = req.params;
      const initiatedBy =
        typeof req.query.initiatedBy === 'string' && req.query.initiatedBy.trim()
          ? req.query.initiatedBy.trim()
          : 'Dev Tester';
      const callGuidance =
        typeof req.query.callGuidance === 'string'
          ? req.query.callGuidance.trim().slice(0, 2000)
          : '';
      const patientContext = await loadPatientContextFromDatabase(patientId, {
        includeMemories: true,
        includeRawCaseContextDocument: true,
      });
      const greetingMode = resolveOutboundVoiceGreetingMode(initiatedBy);
      const awaitingCallerFirstTurn = isAwaitingCallerFirstTurn(greetingMode);
      const greetingAlreadySpoken = isGreetingAlreadySpoken(greetingMode);

      // Mirror what the live call actually does (realtime.ts): the continuity
      // note from the previous call and the returning-vs-first-call opening are
      // both real inputs to the next prompt, so a preview that omits them shows
      // something the patient will never hear.
      const lastCallSummaryEnabled = isLastCallSummaryEnabled();
      // Every note, not just the newest. The live path composes the day's calls
      // (buildCallAttemptMemory); previewing a single row showed one summary and
      // had silently stopped matching what the call actually receives.
      const [callSummaryRows, priorVoiceTranscripts, previewProtocols, previewEscalations] =
        await Promise.all([
          lastCallSummaryEnabled
            ? patientCallSummaryRepository.listByPatientId(patientId, 12).catch(() => [])
            : Promise.resolve([]),
          transcriptRepository.findByPatientIdAndChannel(patientId, 'voice').catch(() => []),
          patientProtocolRepository.findActiveByPatientId(patientId).catch(() => []),
          escalationRepository.findByPatientId(patientId).catch(() => []),
        ]);
      const callSummaryRow = callSummaryRows[0];
      // Earliest-starting active protocol is the care one; ad-hoc is created
      // later, when the first one-off call is booked.
      const previewCareProtocol = [...previewProtocols].sort(
        (a, b) => new Date(a.startDate ?? 0).getTime() - new Date(b.startDate ?? 0).getTime()
      )[0];
      const previewMemory = lastCallSummaryEnabled
        ? buildCallAttemptMemory({
            rows: callSummaryRows,
            protocolStartDate: previewCareProtocol?.startDate ?? null,
            escalations: previewEscalations,
          })
        : null;
      // No in-flight call here, so unlike the websocket path (which sees its own
      // row) the next call is the returning one as soon as ONE transcript exists.
      const isReturningCheckIn = priorVoiceTranscripts.length >= 1;

      const safeSessionInstructions = awaitingCallerFirstTurn
        ? buildCallerFirstSessionBlock('en', { isReturningCheckIn })
        : undefined;

      // The live path folds the continuity note into patient context history
      // before building the prompt; do the same here so the previewed
      // systemPrompt contains the RECENT CONTACT block the patient's next call
      // will actually carry.
      const previewPatientContext =
        patientContext && previewMemory?.text?.trim()
          ? {
              ...patientContext,
              history: [
                buildRecentContactBlock(previewMemory.text, 'en', previewMemory.structured),
                buildOpeningInstruction(previewMemory),
                patientContext.history,
              ]
                .filter(Boolean)
                .join('\n\n'),
            }
          : patientContext;

      const heatherEscalationMode = resolveHeatherEscalationMode();

      // ED pilot: the preview must show the protocol the patient will ACTUALLY
      // hear. Without this, previewing an ED-routed patient rendered HF prompts
      // and looked like the ED wiring was broken when it wasn't.
      const previewPatient = await patientRepository.findById(patientId).catch(() => null);
      const previewProtocol = resolveVoiceProtocol(previewPatient?.conditionRoute);
      const previewEd =
        previewProtocol === 'ed_discharge'
          ? await buildEdDischargeContextForPatient(patientId).catch(() => undefined)
          : undefined;

      const phaseConfig = buildRealtimeAutoVoiceConfigSet({
        language: 'en',
        patientContext: previewPatientContext,
        callGuidance,
        safeSessionInstructions,
        escalationMode: heatherEscalationMode,
        waitForCallerFirst: awaitingCallerFirstTurn,
        toolSet: 'heather_2',
        toolDescriptionProfile: 'heather_2',
        isReturningCheckIn,
        protocol: previewProtocol,
        edDischargeContext: previewEd?.context,
        edDiagnosis: previewEd?.diagnosis,
        edGenericModule: previewEd?.genericModule,
        // The knowledge bank and teach-back v2 inputs the live call passes, so
        // the preview shows the KB block, assess_ed_symptom and its chest
        // questions exactly as the patient's call gets them (Oct 15, 2026).
        edKnowledge: previewEd?.edKnowledge,
        edTeachBackV2: previewEd?.teachBackV2,
        edTeachBackV3: previewEd?.teachBackV3,
        edWhereToGo: previewEd?.whereToGo,
        edTransitionsLane: previewEd?.onTransitionsLane,
        purpose: previewEd?.touchpointPurpose,
        patientAgeYears: previewEd?.patientAgeYears,
        teachBackHistory: previewEd?.teachBackHistory,
        // Preview a specific touchpoint variant (e.g. ?callVariant=wound_care).
        ...(typeof req.query.callVariant === 'string' && req.query.callVariant.trim()
          ? { callVariant: req.query.callVariant.trim().slice(0, 40) }
          : {}),
        woundCare: previewEd?.woundCare,
      });
      const initialPhase = greetingAlreadySpoken ? 'assessment' : 'greeting';
      const initialConfig = phaseConfig[initialPhase];

      res.json({
        patientId,
        generatedAt: new Date().toISOString(),
        initialPhase,
        greetingMode,
        heatherEscalationMode,
        toolSet: 'heather_2',
        // Which clinical protocol this patient's next call will run, and why.
        // Exposed because "is the ED flag actually on in this environment?" was
        // otherwise unanswerable without placing a real call.
        protocol: previewProtocol,
        edProtocolFlagEnabled: isEdDischargeProtocolEnabled(),
        conditionRoute: previewPatient?.conditionRoute ?? null,
        edDiagnosis: previewEd?.diagnosis ?? null,
        callGuidance: callGuidance || null,
        waitForCallerFirst: awaitingCallerFirstTurn,
        hasPatientContext: Boolean(patientContext),
        hasIdentityGatePrompt: Boolean(phaseConfig.greeting.identityGatePrompt),
        isReturningCheckIn,
        // The continuity note carried into the next call. `enabled: false` means
        // ENABLE_LAST_CALL_SUMMARY is off and Heather gets nothing regardless of
        // what is stored; `enabled: true` with a null summary means the flag is on
        // but no call has produced one yet.
        lastCallSummary: {
          enabled: lastCallSummaryEnabled,
          // What the next call actually carries: the day's calls composed
          // together, not just the newest note.
          summary: previewMemory?.text ?? null,
          structured: previewMemory?.structured ?? null,
          generatedAt: callSummaryRow?.generatedAt
            ? new Date(callSummaryRow.generatedAt).toISOString()
            : null,
          model: callSummaryRow?.model ?? null,
          sourceTranscriptId: callSummaryRow?.sourceTranscriptId ?? null,
          /** How the next call will open, given the gap since the last one. */
          openingInstruction: buildOpeningInstruction(previewMemory),
          lastCallPhrase: previewMemory?.lastCallPhrase ?? null,
          attemptsToday: previewMemory?.attemptsToday ?? 0,
          // One entry per call, newest first — a scheduled call and a callback
          // minutes later each keep their own note. The test lab could only ever
          // show one because the route fetched one row.
          calls: callSummaryRows.map((row) => ({
            summary: row.summary,
            generatedAt: row.generatedAt ? new Date(row.generatedAt).toISOString() : null,
            model: row.model ?? null,
            sourceTranscriptId: row.sourceTranscriptId ?? null,
            // Which day the call belongs to. Not the same as generatedAt's date
            // under the test-lab clock, where a whole protocol is written within
            // one wall-clock hour.
            effectiveDay: row.effectiveDay ?? null,
            structured: parseStructuredCallSummary(row.structured),
          })),
        },
        systemPrompt: initialConfig.systemPrompt,
        identityGatePrompt: phaseConfig.greeting.identityGatePrompt ?? null,
        callerFirstSpokenPrompt: phaseConfig.greeting.callerFirstSpokenPrompt ?? null,
        realtimeToolNames: initialConfig.realtimeTools.map((tool) => tool.name),
      });
    } catch (error) {
      logger.error('Failed to preview next-call system prompt', error);
      res.status(500).json({ error: 'Failed to preview next-call system prompt' });
    }
  }
);

export default router;
export { router as devRoutes };
