/**
 * Cron API Routes
 * Endpoints for scheduled tasks triggered by Vercel Cron or external schedulers
 * 
 * Security: These endpoints should be protected by CRON_SECRET in production
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { 
  executeProtocolTouchpoints,
  checkCTPHomeVisitConfirmations
} from '../../../../packages/scheduler/src/protocol-executor';
import { executeDueCampaignInterventions } from '../../../../packages/scheduler/src/campaign-intervention-executor';
import { runRuntimeLogRetentionCleanupNow } from '../lib/runtime-log-db-sink';
import { processDueConversationSafetyAudits } from '../../../../packages/triage/src/conversation-safety-audit';
import { resolveEdRedFlagsForAuditRun } from '../lib/ed-audit-red-flags';
import { resolveSymptomChecksForAuditRun } from '../lib/symptom-check/audit';
import { sweepEscalationSlas } from '../../../../packages/triage/src/escalation-sla';
import { computePilotSlaRollup } from '../../../../packages/triage/src/pilot-sla-metrics';
import { sendWeeklyEvidencePacks } from '../reporting/weekly-evidence-email';
import { processDuePatientStatusSummaries } from '../../../../packages/triage/src/patient-status-summary';
import { processDueCadenceRecommendations } from '../../../../packages/scheduler/src/cadence-recommendation';
import { processDuePatientMemoryV2 } from '../../../../packages/triage/src/patient-memory-v2';
import { runConsumerOrchestratorTick } from '../llm/consumer-orchestrator';
import { runCoordinatorCallSweep } from '../lib/coordinator-call';
import { sweepAppointmentFollowups } from '../../../../packages/triage/src/appointment-followup';
import { processDueSdohCaptures } from '../../../../packages/triage/src/sdoh-code-capture-runner';
import { runInvestigatorReportPassWithDatabase } from '../reporting/investigator-report-runtime';
import { runEhrPoll } from '../lib/ehr/poll';
import { runCareLoopSweep } from '../lib/care-loops/worker';
import { sendCareLoopReceipts } from '../lib/care-loops/receipt';
import { processDueDischargePhotoWork } from '../lib/discharge-photos/worker';
import { runEnrollmentScanSweep } from '../lib/enrollment-scan/sweep';
import { runSymptomCheckSweep } from '../lib/symptom-check/sweep';
import { processDuePatientSummaries } from '../lib/patient-summary/worker';
import { runCallSupervisionSweepWithDatabase } from '../../../../packages/triage/src/call-supervision/db-ports';
import { sendDayOfAppointmentReminders } from '../lib/appointment-reminders';
import { streamingSessionRepository } from '../../../../packages/storage/src/repositories/streaming-session-repository';
import { OPS_KEYS, runOpsWatchdog, stampOpsHeartbeat } from '../lib/ops-watchdog';

const logger = createLogger('cron-routes');
const router = express.Router();

/**
 * Verify cron secret for security
 * Prevents unauthorized triggering of cron jobs
 */
function verifyCronSecret(req: Request, res: Response): boolean {
  const cronSecret = process.env.CRON_SECRET;
  
  // In development, allow without secret
  if (process.env.NODE_ENV === 'development') {
    return true;
  }

  // In production, require secret
  if (!cronSecret) {
    logger.error('CRON_SECRET not configured in production');
    res.status(500).json({ 
      error: 'Cron jobs not configured',
      message: 'CRON_SECRET environment variable must be set'
    });
    return false;
  }

  // Check secret in Authorization header or query param
  const providedSecret = req.headers.authorization?.replace('Bearer ', '') || req.query.secret;
  
  if (providedSecret !== cronSecret) {
    logger.warn('Invalid cron secret provided', { 
      ip: req.ip,
      path: req.path 
    });
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }

  return true;
}

/**
 * POST /api/cron/protocol-executor
 * Execute all due protocol touchpoints
 * 
 * Schedule: Every minute
 * Vercel Cron: * * * * *
 */
// router.all so both POST (external schedulers) and GET (Vercel Cron) work.
router.all('/protocol-executor', async (req: Request, res: Response) => {
  try {
    if (!verifyCronSecret(req, res)) {
      return;
    }

    logger.info('Cron: Starting protocol touchpoint execution');

    await executeProtocolTouchpoints();

    logger.info('Cron: Protocol touchpoint execution completed');

    // The reaper otherwise only runs under the node-cron loop inside
    // initializeProtocolExecutor, which never starts on a serverless deploy —
    // so stranded 'connecting'/'active' rows were never swept there. Failing to
    // reap must not fail the touchpoint run, so it is reported, not thrown.
    let reapedSessions = 0;
    try {
      reapedSessions = await streamingSessionRepository.reapStaleActiveSessions(30, 10);
    } catch (reapError) {
      logger.error('Cron: Stale streaming session reap failed', reapError);
    }

    // Consumer Heather goal engine rides this same every-minute pass (no
    // second cron). No-op unless FEATURE_CONSUMER_AGENT; never fails the run.
    let consumerTick: Awaited<ReturnType<typeof runConsumerOrchestratorTick>> | undefined;
    try {
      consumerTick = await runConsumerOrchestratorTick({ limit: 5 });
    } catch (tickError) {
      logger.error('Cron: Consumer orchestrator tick failed', tickError);
    }

    // Coordinator/navigator booking calls ride the same pass (no second cron).
    // No-op unless FEATURE_COORDINATOR_BOOKING; never fails the run.
    let coordinatorSweep: Awaited<ReturnType<typeof runCoordinatorCallSweep>> | undefined;
    try {
      coordinatorSweep = await runCoordinatorCallSweep();
    } catch (sweepError) {
      logger.error('Cron: Coordinator call sweep failed', sweepError);
    }

    // Appointment follow-up loop (reminders → attendance → closed loop) rides the
    // same pass (no second cron). No-op unless FEATURE_APPOINTMENT_FOLLOWUP;
    // per-step claims make a concurrent in-process sweep harmless.
    let appointmentFollowups: Awaited<ReturnType<typeof sweepAppointmentFollowups>> | undefined;
    try {
      appointmentFollowups = await sweepAppointmentFollowups();
    } catch (sweepError) {
      logger.error('Cron: Appointment follow-up sweep failed', sweepError);
    }

    // SDOH code bank reasoning pass (FEATURE_SDOH_CODE_CAPTURE; no-op when off).
    // queued → running compare-and-set keeps the in-process pass from doubling.
    let sdohCaptures: Awaited<ReturnType<typeof processDueSdohCaptures>> | undefined;
    try {
      sdohCaptures = await processDueSdohCaptures();
    } catch (sweepError) {
      logger.error('Cron: SDOH code capture pass failed', sweepError);
    }

    // Close the loop: EHR discharge polling (FEATURE_EHR_FHIR; no-op when off).
    // Connections are claimed by CAS on poll_claimed_at, so the in-process pass
    // never double-polls. runEhrPoll never throws; the try/catch is belt-and-braces.
    let ehrPoll: Awaited<ReturnType<typeof runEhrPoll>> | undefined;
    try {
      ehrPoll = await runEhrPoll({ now: new Date() });
    } catch (pollError) {
      logger.error('Cron: EHR poll failed', pollError);
    }

    // Close the loop: the care-loop worker (FEATURE_CARE_LOOPS; no-op when off).
    // Loops are claimed by CAS on version, so the in-process pass never doubles a
    // step. runCareLoopSweep never throws; the try/catch is belt-and-braces.
    let careLoops: Awaited<ReturnType<typeof runCareLoopSweep>> | undefined;
    try {
      careLoops = await runCareLoopSweep({ now: new Date() });
    } catch (loopError) {
      logger.error('Cron: care-loop sweep failed', loopError);
    }
    // Close the loop (C6.3): the daily receipt text. Claimed per patient by CAS,
    // so the in-process pass never sends a second one. Never throws.
    let careLoopReceipts: Awaited<ReturnType<typeof sendCareLoopReceipts>> | undefined;
    try {
      careLoopReceipts = await sendCareLoopReceipts({ now: new Date() });
    } catch (receiptError) {
      logger.error('Cron: care-loop receipts failed', receiptError);
    }

    // Weekly investigator report (FEATURE_WEEKLY_INVESTIGATOR_REPORT; no-op when
    // off or before Monday's send hour). Runs and deliveries are claimed by CAS,
    // so the in-process pass never doubles an e-mail. Never throws.
    let investigatorReport: Awaited<ReturnType<typeof runInvestigatorReportPassWithDatabase>> | undefined;
    try {
      investigatorReport = await runInvestigatorReportPassWithDatabase({ now: new Date() });
    } catch (reportError) {
      logger.error('Cron: weekly investigator report pass failed', reportError);
    }

    // Discharge photos (FEATURE_DISCHARGE_PHOTOS; { disabled: true } when off).
    // On Vercel the pass only reads pages; builds run on the long-lived server.
    // Pages and packets are claimed by CAS, so the in-process pass never doubles
    // a read or a text. Never throws.
    let dischargePhotos: Awaited<ReturnType<typeof processDueDischargePhotoWork>> | undefined;
    try {
      dischargePhotos = await processDueDischargePhotoWork();
    } catch (photoError) {
      logger.error('Cron: discharge photo pass failed', photoError);
    }

    // Enrollment scan sweep (runs with ENROLLMENT_SCAN on or off: it expires
    // scans and clears text the feature stored). CAS writes; never throws.
    let enrollmentScans: Awaited<ReturnType<typeof runEnrollmentScanSweep>> | undefined;
    try {
      enrollmentScans = await runEnrollmentScanSweep();
    } catch (scanError) {
      logger.error('Cron: enrollment scan sweep failed', scanError);
    }

    // Symptom check sweep (FEATURE_SYMPTOM_CHECK; off = returns at once, no I/O):
    // heartbeat, text answer timers, stale call checks, unescalated decisions.
    let symptomChecks: Awaited<ReturnType<typeof runSymptomCheckSweep>> | undefined;
    try {
      symptomChecks = await runSymptomCheckSweep();
    } catch (symptomError) {
      logger.error('Cron: symptom check sweep failed', symptomError);
    }

    // Patient conversation summary (FEATURE_PATIENT_SUMMARY; off = returns at once,
    // no I/O): expire, draft, send. Every step is a CAS claim, so the in-process
    // pass never drafts or texts twice. Never throws.
    let patientSummaries: Awaited<ReturnType<typeof processDuePatientSummaries>> | undefined;
    try {
      patientSummaries = await processDuePatientSummaries();
    } catch (summaryError) {
      logger.error('Cron: patient summary pass failed', summaryError);
    }

    // Live call supervision recovery (FEATURE_LIVE_CALL_SUPERVISION; off = returns at
    // once, no I/O): expire due care-manager questions, route them to their owner,
    // reconcile unconfirmed calls, open handoffs. Every transition is a CAS, so this
    // and the in-process protocol executor tick may both run it.
    let callSupervision: Awaited<ReturnType<typeof runCallSupervisionSweepWithDatabase>> | undefined;
    try {
      callSupervision = await runCallSupervisionSweepWithDatabase();
    } catch (supervisionError) {
      logger.error('Cron: call supervision sweep failed', supervisionError);
    }

    // Ops watchdog (Nov 17, 2026): from this host it notices a stalled
    // Railway scheduler and OpenAI credit failures. Never throws.
    const opsWatchdog = await runOpsWatchdog();

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      message: 'Protocol touchpoints executed successfully',
      opsWatchdog,
      reapedSessions,
      consumerTick,
      coordinatorSweep,
      appointmentFollowups,
      sdohCaptures,
      ehrPoll,
      careLoops,
      careLoopReceipts,
      investigatorReport,
      dischargePhotos,
      enrollmentScans,
      symptomChecks,
      patientSummaries,
      callSupervision,
    });
  } catch (error) {
    logger.error('Cron: Protocol executor failed', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString()
    });
  }
});

/**
 * POST /api/cron/ctp-confirmations
 * Check for unconfirmed CTP Home Visit protocols
 * 
 * Schedule: daily after 2:00 PM ET (the day-before confirmation's deadline is 12pm)
 * Vercel Cron: 5 19 * * * (UTC, so 2:05 PM EST / 3:05 PM EDT). The in-process
 * scheduler runs the same check at 2:00 PM ET; it raises one alert per visit day.
 */
router.all('/ctp-confirmations', async (req: Request, res: Response) => {
  try {
    if (!verifyCronSecret(req, res)) {
      return;
    }

    logger.info('Cron: Starting CTP Home Visit confirmation check');
    
    const result = await checkCTPHomeVisitConfirmations();
    
    logger.info('Cron: CTP confirmation check completed', result);
    
    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      ...result
    });
  } catch (error) {
    logger.error('Cron: CTP confirmation check failed', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString()
    });
  }
});

/**
 * POST /api/cron/appointment-day-of-reminders
 * Text each patient with an appointment TODAY a reminder with the time.
 * No-op unless FEATURE_APPOINTMENT_LOOP / FEATURE_COORDINATOR_BOOKING.
 *
 * Schedule: once daily in the morning (e.g. 0 13 * * * UTC ≈ 9am ET).
 */
router.all('/appointment-day-of-reminders', async (req: Request, res: Response) => {
  try {
    if (!verifyCronSecret(req, res)) {
      return;
    }
    const result = await sendDayOfAppointmentReminders();
    logger.info('Cron: day-of appointment reminders completed', result);
    res.json({ success: true, timestamp: new Date().toISOString(), ...result });
  } catch (error) {
    logger.error('Cron: day-of appointment reminders failed', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

/**
 * POST /api/cron/campaign-interventions
 * Execute due patient campaign interventions (SMS + call)
 *
 * Schedule: Every minute
 */
router.all('/campaign-interventions', async (req: Request, res: Response) => {
  try {
    if (!verifyCronSecret(req, res)) {
      return;
    }

    logger.info('Cron: Starting campaign intervention execution');

    const result = await executeDueCampaignInterventions();

    logger.info('Cron: Campaign intervention execution completed', result);

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      ...result,
    });
  } catch (error) {
    logger.error('Cron: Campaign intervention executor failed', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

/**
 * POST /api/cron/runtime-log-retention
 * Force cleanup of expired DB-backed runtime logs.
 *
 * Schedule: hourly or daily
 */
router.all('/runtime-log-retention', async (req: Request, res: Response) => {
  try {
    if (!verifyCronSecret(req, res)) {
      return;
    }

    logger.info('Cron: Starting runtime log retention cleanup');
    await runRuntimeLogRetentionCleanupNow();
    logger.info('Cron: Runtime log retention cleanup completed');

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      message: 'Runtime log retention cleanup completed',
    });
  } catch (error) {
    logger.error('Cron: Runtime log retention cleanup failed', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

/**
 * POST /api/cron/conversation-safety-audits
 * Process due post-conversation safety audits and discover inactive SMS windows.
 *
 * Schedule: Every minute
 */
router.all('/conversation-safety-audits', async (req: Request, res: Response) => {
  try {
    if (!verifyCronSecret(req, res)) {
      return;
    }

    const rawLimit = Array.isArray(req.query.limit) ? req.query.limit[0] : req.query.limit;
    const parsedLimit = Number.parseInt(String(rawLimit ?? '5'), 10);
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 25) : 5;

    logger.info('Cron: Starting conversation safety audits', { limit });
    // Plan 5.4 (dark): supply the ED red-flag lists per run. Returns null for
    // every non-ED patient and with the flag off, leaving the prompt unchanged.
    const result = await processDueConversationSafetyAudits({
      limit,
      discoverSms: true,
      resolveEdRedFlags: resolveEdRedFlagsForAuditRun,
      // FEATURE_SYMPTOM_CHECK (dark): null with the flag off.
      resolveSymptomChecks: resolveSymptomChecksForAuditRun,
    });
    logger.info('Cron: Conversation safety audits completed', result);

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      ...result,
    });
  } catch (error) {
    logger.error('Cron: Conversation safety audits failed', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

/**
 * POST /api/cron/patient-status-summaries
 * Process due post-conversation patient status summaries and discover inactive real SMS windows.
 *
 * Schedule: Every minute
 */
router.all('/patient-status-summaries', async (req: Request, res: Response) => {
  try {
    if (!verifyCronSecret(req, res)) {
      return;
    }

    const rawLimit = Array.isArray(req.query.limit) ? req.query.limit[0] : req.query.limit;
    const parsedLimit = Number.parseInt(String(rawLimit ?? '5'), 10);
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 25) : 5;

    logger.info('Cron: Starting patient status summaries', { limit });
    const result = await processDuePatientStatusSummaries({ limit, discoverSms: true });
    logger.info('Cron: Patient status summaries completed', result);

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      ...result,
    });
  } catch (error) {
    logger.error('Cron: Patient status summaries failed', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

/**
 * POST /api/cron/cadence-recommendations
 * Post-call cadence reasoning pass: propose next-contact urgency from completed
 * patient-status summaries (recommendation-only; clinician accepts/overrides).
 * No-op unless FEATURE_CADENCE_RECOMMENDATIONS is set.
 *
 * Schedule: Every 2 minutes (after /patient-status-summaries)
 */
router.all('/cadence-recommendations', async (req: Request, res: Response) => {
  try {
    if (!verifyCronSecret(req, res)) {
      return;
    }

    const rawLimit = Array.isArray(req.query.limit) ? req.query.limit[0] : req.query.limit;
    const parsedLimit = Number.parseInt(String(rawLimit ?? '5'), 10);
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 25) : 5;

    const result = await processDueCadenceRecommendations({ limit });
    if (!result.disabled) {
      logger.info('Cron: Cadence recommendations completed', result);
    }

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      ...result,
    });
  } catch (error) {
    logger.error('Cron: Cadence recommendations failed', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

/**
 * POST /api/cron/patient-memory-v2
 * Process due post-conversation/admin-note memory extraction and discover inactive real SMS windows.
 *
 * Schedule: Every minute
 */
router.all('/patient-memory-v2', async (req: Request, res: Response) => {
  try {
    if (!verifyCronSecret(req, res)) {
      return;
    }

    const rawLimit = Array.isArray(req.query.limit) ? req.query.limit[0] : req.query.limit;
    const parsedLimit = Number.parseInt(String(rawLimit ?? '5'), 10);
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 25) : 5;

    logger.info('Cron: Starting Patient Memory V2 processing', { limit });
    const result = await processDuePatientMemoryV2({ limit, discoverSms: true });
    logger.info('Cron: Patient Memory V2 processing completed', result);

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      ...result,
    });
  } catch (error) {
    logger.error('Cron: Patient Memory V2 processing failed', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

/**
 * POST /api/cron/escalation-sla-sweep
 * Pilot P0-7: re-page unacknowledged Priority-1 (emergency) escalations past
 * the 10-minute re-page threshold, and retry silently-failed pages. Schedule
 * every 5 minutes.
 */
// router.all so both POST (external schedulers) and GET (Vercel Cron) work.
router.all('/escalation-sla-sweep', async (req: Request, res: Response) => {
  if (!verifyCronSecret(req, res)) return;

  try {
    const summary = await sweepEscalationSlas();
    // Dead-man heartbeat (Nov 17, 2026): the ops watchdog on Railway alerts
    // engineering if this stops being stamped (lib/ops-watchdog.ts).
    void stampOpsHeartbeat(OPS_KEYS.escalationSweep);
    res.json({ success: true, ...summary, timestamp: new Date().toISOString() });
  } catch (error) {
    logger.error('Cron: escalation SLA sweep failed', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

/**
 * POST /api/cron/pilot-sla-rollup
 * MED-37: daily rollup of the two numbers both pilot agreements hold us to —
 * escalation detection→notification latency (15 min) and availability during
 * calling windows (99.5%). Read-only; writes nothing. Schedule once a day.
 */
// router.all so both POST (external schedulers) and GET (Vercel Cron) work.
router.all('/pilot-sla-rollup', async (req: Request, res: Response) => {
  if (!verifyCronSecret(req, res)) return;

  try {
    // Default window is the last 24 hours; ?hours= overrides for backfills.
    const hours = Math.min(24 * 31, Math.max(1, Number(req.query.hours) || 24));
    const windowEnd = new Date();
    const windowStart = new Date(windowEnd.getTime() - hours * 60 * 60 * 1000);

    const rollup = await computePilotSlaRollup(windowStart, windowEnd);
    res.json({ success: true, ...rollup, timestamp: windowEnd.toISOString() });
  } catch (error) {
    logger.error('Cron: pilot SLA rollup failed', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

/**
 * POST /api/cron/weekly-evidence-pack
 * Laura's units W6: e-mail last week's de-identified evidence pack to each
 * org's configured recipients (FEATURE_WEEKLY_EVIDENCE_EMAIL; default off →
 * returns disabled:true and touches nothing). Idempotent per (org, week) via a
 * systemSettings dedup key, so scheduling it daily is safe; Monday morning is
 * the natural slot. `?organizationId=` restricts to one org; `?force=1`
 * ignores the dedup key (manual re-send).
 */
// router.all so both POST (external schedulers) and GET (Vercel Cron) work.
router.all('/weekly-evidence-pack', async (req: Request, res: Response) => {
  if (!verifyCronSecret(req, res)) return;

  try {
    const organizationId = typeof req.query.organizationId === 'string' ? req.query.organizationId : undefined;
    const force = ['1', 'true', 'yes'].includes(String(req.query.force ?? '').toLowerCase());
    const summary = await sendWeeklyEvidencePacks({
      organizationIds: organizationId ? [organizationId] : undefined,
      force,
    });
    res.json({ success: true, ...summary, timestamp: new Date().toISOString() });
  } catch (error) {
    logger.error('Cron: weekly evidence pack failed', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

/**
 * POST /api/cron/judge-agreement
 * Clinical Studio (CS6): nightly judge re-run over all HELDOUT-labeled
 * transcripts → versioned agreement report. FEATURE_CLINICAL_STUDIO off →
 * disabled:true and touches nothing. Same run as the admin "Update judge"
 * button, so scheduling it daily is safe (each run just versions a new report).
 */
router.all('/judge-agreement', async (req: Request, res: Response) => {
  if (!verifyCronSecret(req, res)) return;
  try {
    const { isFeatureEnabled } = await import('../lib/feature-flags');
    if (!isFeatureEnabled('FEATURE_CLINICAL_STUDIO')) {
      res.json({ success: true, disabled: true, timestamp: new Date().toISOString() });
      return;
    }
    const { runJudgeUpdate } = await import('../lib/clinical-judge-runner');
    const summary = await runJudgeUpdate();
    res.json({
      success: true,
      judgeVersion: summary.report.judgeVersion,
      judged: summary.report.judgedLabels,
      skipped: summary.skipped,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'JudgeRunInProgressError') {
      res.json({ success: true, skipped: 'already_running', timestamp: new Date().toISOString() });
      return;
    }
    logger.error('Cron: judge agreement run failed', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

/**
 * POST /api/cron/judge-volume
 * Judge-at-volume (CS8): score a bounded batch of REAL patient calls with the
 * studio judge. FEATURE_JUDGE_AT_VOLUME off → disabled:true and touches
 * nothing; the runner additionally stands down until the studio agreement
 * report clears JUDGE_VOLUME_MIN_KAPPA, so an unmeasured judge never scores
 * production traffic. Bounded per run and deduped by unique index, so running
 * it more often only shortens the backlog.
 */
router.all('/judge-volume', async (req: Request, res: Response) => {
  if (!verifyCronSecret(req, res)) return;
  try {
    const { isFeatureEnabled } = await import('../lib/feature-flags');
    if (!isFeatureEnabled('FEATURE_JUDGE_AT_VOLUME')) {
      res.json({ success: true, disabled: true, timestamp: new Date().toISOString() });
      return;
    }
    const { runJudgeVolumeSweep } = await import('../lib/judge-volume-runner');
    const summary = await runJudgeVolumeSweep();
    res.json({
      success: true,
      scored: summary.scored,
      skipped: summary.skipped,
      failed: summary.failed,
      gate: summary.gate,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error('Cron: judge volume sweep failed', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

/**
 * GET /api/cron/health
 * Health check for cron system
 */
router.get('/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    cronSecret: !!process.env.CRON_SECRET,
    environment: process.env.NODE_ENV
  });
});

export { router as cronRoutes };
