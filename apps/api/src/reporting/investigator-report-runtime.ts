/**
 * Production wiring for the weekly investigator report: the sender's
 * `buildReport` backed by the database loader and the summary model. The
 * in-process scheduler (server.ts), /api/cron/protocol-executor and the
 * Admin build route call the sender through these wrappers; tests and the sim
 * call the sender directly with their own builder. Keeping this out of the
 * sender means the sender never imports the loader's repository graph.
 */

import { applySummaries, summarizePatients } from './investigator-summary';
import { loadInvestigatorReport, loadSummaryInputs } from './investigator-report-loader';
import type { InvestigatorReport } from './investigator-report';
import {
  buildRunNow,
  runInvestigatorReportPass,
  type BuildReportParams,
  type SenderDeps,
} from './investigator-report-sender';

/** Loader (one org + group + week), then two-sentence summaries. */
export async function buildReportFromDatabase(params: BuildReportParams): Promise<InvestigatorReport> {
  const { report, loaded } = await loadInvestigatorReport(params);
  const inputs = await loadSummaryInputs(report, loaded, params.week);
  const summaries = await summarizePatients([...inputs.values()], {
    chat: params.summaryChat,
    cache: params.summaryCache,
  });
  return applySummaries(report, summaries);
}

/** The every-minute pass with the production builder. Never throws. */
export function runInvestigatorReportPassWithDatabase(
  opts: Parameters<typeof runInvestigatorReportPass>[0] = {}
): ReturnType<typeof runInvestigatorReportPass> {
  return runInvestigatorReportPass({ buildReport: buildReportFromDatabase, ...opts });
}

/** Admin "build last week" with the production builder. */
export function buildRunNowWithDatabase(
  params: Parameters<typeof buildRunNow>[0],
  deps: SenderDeps = {}
): ReturnType<typeof buildRunNow> {
  return buildRunNow(params, { buildReport: buildReportFromDatabase, ...deps });
}
