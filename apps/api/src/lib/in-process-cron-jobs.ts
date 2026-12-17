/**
 * The scheduled jobs that used to run ONLY from Vercel Cron, now also run by
 * the long-lived server (consolidation plan B3):
 *
 *   - escalation SLA sweep (re-pages unanswered alerts, retries failed pages,
 *     verification windows), every 5 minutes
 *   - campaign interventions, every minute
 *   - judge at volume, hourly
 *   - judge agreement, daily
 *
 * Why: the re-page sweep is a safety path and it depended on one outside
 * scheduler. If that cron stopped, or a runtime profile turned HTTP crons off
 * (wcm-pilot does), an unanswered emergency was never re-paged.
 *
 * Vercel's crons keep running beside these until they are removed. That is
 * safe: re-pages are claimed by compare-and-set, campaign rows are claimed
 * before sending, and the judge jobs hold a lease (plan step B2).
 *
 * IN_PROCESS_CRON_JOBS=false turns all four off here (the Vercel crons are
 * untouched). In wcm-pilot only the safety sweep runs.
 */
import cron from 'node-cron';
import { createLogger } from '../../../../packages/common/src/logger';
import { isSchedulerLeader } from '../../../../packages/storage/src/lib/scheduler-leader';
import { backgroundSchedulersStopped, scheduleBackground } from './background-scheduler';
import { isFeatureEnabled } from './feature-flags';
import { isWcmPilotRuntime } from './pilot-runtime';

const logger = createLogger('in-process-cron-jobs');

export const ESCALATION_SWEEP_INTERVAL_MS = 5 * 60_000;
export const CAMPAIGN_INTERVAL_MS = 60_000;
/** Hourly at :07, off Vercel's :00 so the two rarely start together (the lease covers it when they do). */
export const JUDGE_VOLUME_CRON = '7 * * * *';
/** Daily 03:45 UTC, fifteen minutes after Vercel's 03:30. */
export const JUDGE_AGREEMENT_CRON = '45 3 * * *';
/** A report newer than this means today's agreement run already happened somewhere. */
export const JUDGE_AGREEMENT_FRESH_MS = 6 * 60 * 60_000;

export function inProcessCronJobsEnabled(): boolean {
  const v = process.env.IN_PROCESS_CRON_JOBS?.trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'off');
}

export interface InProcessJobDeps {
  sweepEscalationSlas: () => Promise<unknown>;
  stampSweepHeartbeat: () => Promise<unknown> | void;
  executeDueCampaignInterventions: () => Promise<{ executed: number; errors: number }>;
  runJudgeVolumeSweep: () => Promise<{ scored: number; skipped: number; failed: number }>;
  runJudgeUpdate: () => Promise<unknown>;
  latestJudgeReportAt: () => Promise<Date | null>;
  isFeatureEnabled: (flag: 'FEATURE_CLINICAL_STUDIO' | 'FEATURE_JUDGE_AT_VOLUME') => boolean;
  now: () => Date;
}

async function defaultDeps(): Promise<InProcessJobDeps> {
  return {
    sweepEscalationSlas: async () =>
      (await import('../../../../packages/triage/src/escalation-sla')).sweepEscalationSlas(),
    stampSweepHeartbeat: async () => {
      const { OPS_KEYS, stampOpsHeartbeat } = await import('./ops-watchdog');
      await stampOpsHeartbeat(OPS_KEYS.escalationSweep);
    },
    executeDueCampaignInterventions: async () =>
      (
        await import('../../../../packages/scheduler/src/campaign-intervention-executor')
      ).executeDueCampaignInterventions(),
    runJudgeVolumeSweep: async () => (await import('./judge-volume-runner')).runJudgeVolumeSweep(),
    runJudgeUpdate: async () => (await import('./clinical-judge-runner')).runJudgeUpdate(),
    latestJudgeReportAt: async () => {
      const report = await (await import('./clinical-judge-runner')).getLatestJudgeReport();
      const at = report?.generatedAt ? new Date(report.generatedAt) : null;
      return at && !Number.isNaN(at.getTime()) ? at : null;
    },
    isFeatureEnabled: (flag) => isFeatureEnabled(flag),
    now: () => new Date(),
  };
}

export type JobOutcome = 'ran' | 'disabled' | 'skipped_fresh' | 'skipped_running' | 'failed';

/** The re-page sweep, then its heartbeat. The heartbeat is stamped only after a sweep that did not throw. */
export async function runEscalationSweepJob(overrides?: Partial<InProcessJobDeps>): Promise<JobOutcome> {
  const deps = { ...(await defaultDeps()), ...(overrides ?? {}) };
  try {
    await deps.sweepEscalationSlas();
  } catch (error) {
    logger.error('In-process escalation SLA sweep failed', error);
    return 'failed';
  }
  try {
    await deps.stampSweepHeartbeat();
  } catch {
    // The heartbeat is a signal, never a reason to report the sweep as failed.
  }
  return 'ran';
}

export async function runCampaignJob(overrides?: Partial<InProcessJobDeps>): Promise<JobOutcome> {
  const deps = { ...(await defaultDeps()), ...(overrides ?? {}) };
  try {
    await deps.executeDueCampaignInterventions();
    return 'ran';
  } catch (error) {
    logger.error('In-process campaign intervention pass failed', error);
    return 'failed';
  }
}

export async function runJudgeVolumeJob(overrides?: Partial<InProcessJobDeps>): Promise<JobOutcome> {
  const deps = { ...(await defaultDeps()), ...(overrides ?? {}) };
  if (!deps.isFeatureEnabled('FEATURE_JUDGE_AT_VOLUME')) return 'disabled';
  try {
    await deps.runJudgeVolumeSweep();
    return 'ran';
  } catch (error) {
    logger.error('In-process judge volume sweep failed', error);
    return 'failed';
  }
}

/**
 * The daily agreement run. Every run re-judges the whole heldout set, so a
 * second run the same night would pay for it twice: it stands down when a
 * report was stored in the last six hours (Vercel's 03:30 run, while that cron
 * still exists) or when another run is in progress.
 */
export async function runJudgeAgreementJob(overrides?: Partial<InProcessJobDeps>): Promise<JobOutcome> {
  const deps = { ...(await defaultDeps()), ...(overrides ?? {}) };
  if (!deps.isFeatureEnabled('FEATURE_CLINICAL_STUDIO')) return 'disabled';
  try {
    const last = await deps.latestJudgeReportAt();
    if (last && deps.now().getTime() - last.getTime() < JUDGE_AGREEMENT_FRESH_MS) return 'skipped_fresh';
    await deps.runJudgeUpdate();
    return 'ran';
  } catch (error) {
    if (error instanceof Error && error.name === 'JudgeRunInProgressError') return 'skipped_running';
    logger.error('In-process judge agreement run failed', error);
    return 'failed';
  }
}

/** False once this process is shutting down, or while another process holds the scheduler lease. */
function mayRun(): boolean {
  return !backgroundSchedulersStopped() && isSchedulerLeader();
}

/**
 * Register the four jobs on this process. Call once, inside the
 * ENABLE_BACKGROUND_SCHEDULER block. Returns the names registered.
 */
export function startInProcessCronJobs(): string[] {
  if (!inProcessCronJobsEnabled()) {
    logger.info('In-process cron jobs are off (IN_PROCESS_CRON_JOBS=false); Vercel Cron remains the only runner');
    return [];
  }
  const started: string[] = [];

  scheduleBackground(() => {
    void runEscalationSweepJob();
  }, ESCALATION_SWEEP_INTERVAL_MS);
  started.push('escalation_sla_sweep');

  // The pilot runtime gets the safety sweep only: campaigns and the judge are
  // not part of that deployment's contract.
  if (!isWcmPilotRuntime()) {
    scheduleBackground(() => {
      void runCampaignJob();
    }, CAMPAIGN_INTERVAL_MS);
    started.push('campaign_interventions');

    cron.schedule(
      JUDGE_VOLUME_CRON,
      async () => {
        if (mayRun()) await runJudgeVolumeJob();
      },
      { timezone: 'UTC' }
    );
    started.push('judge_volume');

    cron.schedule(
      JUDGE_AGREEMENT_CRON,
      async () => {
        if (mayRun()) await runJudgeAgreementJob();
      },
      { timezone: 'UTC' }
    );
    started.push('judge_agreement');
  }

  logger.info('In-process cron jobs started', { callflowEvent: 'scheduler.in_process_jobs_started', jobs: started });
  return started;
}
