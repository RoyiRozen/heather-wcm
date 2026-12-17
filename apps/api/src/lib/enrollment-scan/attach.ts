/**
 * Enrollment scan: attach to the new patient (the one chart write), and discard
 * (PLAN section 3.11). Owner: Agent C.
 *
 * Attach is the only path from a scan to a chart: after the nurse pressed Enroll
 * and the patient exists, exactly one ports.applyToPatient call (the real port is
 * the only new call site of applyParsedDischargeSummary). What it writes:
 *   - the checked parse stored at extraction, with rawText = the stored joined
 *     page text minus every line isSuspiciousLine flags;
 *   - the stored suggestions;
 *   - minus every section the nurse edited in the form (stripEditedSections), so
 *     the form's values written at create are what Heather reads; when any
 *     section was edited the raw text is written as '' (no raw paper text).
 * Papers flagged as two patients' never reach a chart without confirmSamePatient.
 *
 * PAPER_FACTS (paper-facts PLAN section 3.5, on by default): the checked paper
 * facts stored on the parse are cut down by the nurse's edits
 * (applyEditsToPaperFacts, with her medicine lines from the new patient's
 * caseContext.medications) and the patient's own number is dropped from them
 * and from every structured follow-up phone, in the parse and the suggestions.
 * After the chart write the paper medicine names go to the medicine database
 * gather (fire-and-forget). Switch off: no paper facts reach the chart.
 *
 * Every write goes through state.ts (the one writer). Logs carry ids, codes and
 * counts only.
 */
import { isFeatureEnabled } from '../feature-flags';
import {
  beginAttach,
  completeAttach,
  discardScan,
  expireScan,
  releaseAttach,
} from '../../../../../packages/triage/src/enrollment-scan/state';
import { OPEN_FOR_EXPIRY } from '../../../../../packages/triage/src/enrollment-scan/state-rules';
import {
  dropPatientPhonesFromFollowUps,
  nurseMedicationLinesOf,
  patientPhonesOf,
  stripEditedSections,
  stripSuspiciousLines,
} from '../../../../../packages/triage/src/enrollment-scan/attach-rules';
import { applyEditsToPaperFacts } from '../../../../../packages/triage/src/paper-facts/edits';
import { isPaperFactsEnabled } from '../../../../../packages/triage/src/paper-facts/settings';
import { isDischargePaperFacts } from '../../../../../packages/triage/src/paper-facts/types';
import { paperFactsCounts } from '../../../../../packages/triage/src/paper-facts/verify';
import { createLogger } from '../../../../../packages/common/src/logger';
import { gatherPaperFactsMedicines } from '../paper-facts/extract';
import type {
  DischargeSummaryParsed,
  EnrollmentScanPorts,
  EnrollmentScanRow,
  ScanEditedSections,
  ScanErrorCode,
  ScanOutcome,
  ScanPatient,
  ScanResult,
  ScanView,
} from '../../../../../packages/triage/src/enrollment-scan/types';
import { patientWritableInScope } from '../../middleware/org-scope';
import { resolveEnrollmentScanPorts } from './ports';
import { buildScanView } from './view';

const paperFactsLogger = createLogger('paper-facts');

/**
 * PAPER_FACTS: what attach writes of the paper facts. Switch off: none (the key
 * is removed). On: the stored facts (only when they pass the strict schema),
 * cut down by the nurse's edits and the patient's own number; the structured
 * follow-up phones that equal the patient's number are dropped too.
 */
function withPaperFactsForAttach(
  built: { parsed: DischargeSummaryParsed; suggestions: ScanResult['suggestions'] },
  patient: ScanPatient,
  edited: ScanEditedSections | undefined,
  ids: { scanId: string; patientId: string }
): { parsed: DischargeSummaryParsed; suggestions: ScanResult['suggestions'] } {
  const stored = built.parsed.paperFacts;
  const parsed: DischargeSummaryParsed = { ...built.parsed };
  delete parsed.paperFacts;
  if (!isPaperFactsEnabled()) return { parsed, suggestions: built.suggestions };

  const patientPhones = patientPhonesOf(patient);
  const cleaned = dropPatientPhonesFromFollowUps(parsed, built.suggestions, patientPhones);
  if (stored === undefined) return { parsed: cleaned.parsed, suggestions: cleaned.suggestions };
  if (!isDischargePaperFacts(stored)) {
    paperFactsLogger.warn('paper facts on the scan failed the schema', {
      callflowEvent: 'paper_facts.invalid_stored',
      scanId: ids.scanId,
      patientId: ids.patientId,
    });
    return { parsed: cleaned.parsed, suggestions: cleaned.suggestions };
  }
  const facts = applyEditsToPaperFacts(stored, {
    edited,
    nurseMedicationLines: edited?.medications === true ? nurseMedicationLinesOf(patient) : [],
    patientPhones,
  });
  paperFactsLogger.info('paper facts attached', {
    callflowEvent: 'paper_facts.attach',
    scanId: ids.scanId,
    patientId: ids.patientId,
    kept: facts !== null,
    ...paperFactsCounts(facts),
    followUpPhonesDropped: cleaned.dropped,
  });
  return {
    parsed: facts ? { ...cleaned.parsed, paperFacts: facts } : cleaned.parsed,
    suggestions: cleaned.suggestions,
  };
}

function fail<T>(status: number, code: ScanErrorCode): ScanOutcome<T> {
  return { ok: false, status, code };
}

/** HTTP status for a conflict code state.ts returns. */
function statusForCode(code: ScanErrorCode): number {
  switch (code) {
    case 'NOT_FOUND':
    case 'PATIENT_NOT_FOUND':
      return 404;
    case 'SCAN_EXPIRED':
      return 410;
    case 'BAD_REQUEST':
      return 400;
    case 'NO_READABLE_PAGES':
      return 422;
    case 'EXTRACT_FAILED':
      return 502;
    case 'ATTACH_FAILED':
      return 500;
    default:
      return 409;
  }
}

function isExpiredByClock(scan: EnrollmentScanRow, now: Date): boolean {
  return (
    (OPEN_FOR_EXPIRY as readonly string[]).includes(scan.status) &&
    new Date(scan.expiresAt).getTime() <= now.getTime()
  );
}

function editedCount(edited: ScanEditedSections | undefined): number {
  if (!edited) return 0;
  return Object.values(edited).filter((v) => v === true).length;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

async function viewOf(ports: EnrollmentScanPorts, scan: EnrollmentScanRow): Promise<ScanView> {
  const pages = await ports.scanStore.listPages(scan.id);
  return buildScanView(scan, pages);
}

export async function attachScanToPatient(
  input: {
    scanId: string;
    userId: string;
    patientId: string;
    orgIds: string[] | null | undefined;
    confirmSamePatient?: boolean;
    edited?: ScanEditedSections;
  },
  overrides?: Partial<EnrollmentScanPorts>
): Promise<ScanOutcome<ScanView>> {
  const ports = resolveEnrollmentScanPorts(overrides);
  const store = ports.scanStore;
  const now = ports.now();

  // 1. The scan: the creator's only.
  const scan = await store.findScanById(input.scanId);
  if (!scan || scan.createdByUserId !== input.userId) return fail(404, 'NOT_FOUND');

  if (scan.status === 'attached') {
    if (scan.patientId === input.patientId) return { ok: true, value: await viewOf(ports, scan) };
    return fail(409, 'SCAN_CLOSED');
  }
  if (scan.status === 'discarded') return fail(409, 'SCAN_CLOSED');
  if (scan.status === 'expired') return fail(410, 'SCAN_EXPIRED');
  if (isExpiredByClock(scan, now)) {
    const expired = await expireScan(store, { scan, now });
    if (expired) ports.log.info('expired', { scanId: scan.id, status: expired.status });
    return fail(410, 'SCAN_EXPIRED');
  }
  if (scan.status !== 'extracted') return fail(409, 'SCAN_BUSY');

  // 2. The patient: must exist and be writable in the caller's org scope.
  const patient = await ports.findPatient(input.patientId);
  if (!patient || !patientWritableInScope(input.orgIds, patient)) return fail(404, 'PATIENT_NOT_FOUND');

  const result = scan.result as unknown as ScanResult | null;
  const storedParse = scan.parsed as unknown as Omit<DischargeSummaryParsed, 'rawText'> | null;
  if (!result || !storedParse) {
    ports.log.error('attach_failed', { scanId: scan.id, patientId: input.patientId, errorCode: 'no_result' });
    return fail(500, 'ATTACH_FAILED');
  }

  // 3. Papers from two patients reach a chart only after the nurse confirmed.
  if (result.identity?.mixedPapers === true && input.confirmSamePatient !== true) {
    return fail(409, 'MIXED_PAPERS');
  }

  // 4. Claim the scan.
  const begun = await beginAttach(store, { scan, patientId: input.patientId, now });
  if (!begun.ok) return fail(statusForCode(begun.code), begun.code);
  const attaching = begun.value;

  // 5. Build what is written and apply it, once.
  let pageTextForCallPlan = '';
  try {
    const rawText = stripSuspiciousLines(scan.combinedText);
    const stripped = stripEditedSections(
      { ...(storedParse as DischargeSummaryParsed), rawText },
      result.suggestions,
      input.edited
    );
    // WS-D (R1 WSD-P1-2, RA edits win): the call plan reads the page text only
    // when the nurse edited nothing; with any edited section the chart's raw text
    // is written empty and the plan reads her sections, like Heather does.
    pageTextForCallPlan = stripped.parsed.rawText ?? '';
    let built: { parsed: DischargeSummaryParsed; suggestions: ScanResult['suggestions'] };
    try {
      built = withPaperFactsForAttach(stripped, patient, input.edited, { scanId: scan.id, patientId: input.patientId });
    } catch (error) {
      // PAPER_FACTS failed: attach exactly as built, without paper facts.
      const withoutFacts: DischargeSummaryParsed = { ...stripped.parsed };
      delete withoutFacts.paperFacts;
      built = { parsed: withoutFacts, suggestions: stripped.suggestions };
      paperFactsLogger.warn('paper facts attach step failed', {
        callflowEvent: 'paper_facts.attach_failed',
        scanId: scan.id,
        patientId: input.patientId,
        errorName: errorName(error),
      });
    }
    const { parsed, suggestions } = built;
    await ports.applyToPatient({ patientId: input.patientId, parsed, suggestions });
    gatherPaperFactsMedicines(parsed, patient as { edDiagnosis?: string | null; conditionRoute?: string | null });
  } catch (error) {
    // 7. Failure: back to extracted, so the browser can retry.
    await releaseAttach(store, { scan: attaching, now: ports.now() });
    ports.log.error('attach_failed', {
      scanId: scan.id,
      patientId: input.patientId,
      errorName: errorName(error),
    });
    return fail(500, 'ATTACH_FAILED');
  }

  // 6. Success: attached, and the PHI is cleared.
  const done = await completeAttach(store, { scan: attaching, now: ports.now() });
  if (!done) {
    // The sweep reset a stale attach while we were applying. The chart was
    // written; the scan is extracted again. Report busy so nothing is assumed.
    ports.log.warn('attach_failed', { scanId: scan.id, patientId: input.patientId, errorCode: 'lost_race' });
    return fail(409, 'SCAN_BUSY');
  }
  // ED pilot (WS-D, FEATURE_ED_CALL_PLAN): build the papers-first call plan, with
  // the page text read here (before it is gone) only when nothing was edited.
  // Flag first; fire-and-forget; the runner never throws and never holds up the attach.
  if (isFeatureEnabled('FEATURE_ED_CALL_PLAN')) {
    const pageTexts = pageTextForCallPlan ? [pageTextForCallPlan] : [];
    void import('../call-plan/runner')
      .then(({ requestCallPlanRebuild }) =>
        requestCallPlanRebuild(input.patientId, { trigger: 'enrollment_scan', ...(pageTexts.length > 0 ? { pageTexts } : {}) })
      )
      .catch(() => undefined);
  }
  ports.log.info('attach_done', {
    scanId: scan.id,
    patientId: input.patientId,
    userId: input.userId,
    editedSections: editedCount(input.edited),
    confirmedSamePatient: input.confirmSamePatient === true,
  });
  return { ok: true, value: await viewOf(ports, done) };
}

export async function discardScanForUser(
  input: { scanId: string; userId: string },
  overrides?: Partial<EnrollmentScanPorts>
): Promise<ScanOutcome<{ discarded: true }>> {
  const ports = resolveEnrollmentScanPorts(overrides);
  const store = ports.scanStore;
  const scan = await store.findScanById(input.scanId);
  if (!scan || scan.createdByUserId !== input.userId) return fail(404, 'NOT_FOUND');
  if (scan.status === 'attached' || scan.status === 'discarded' || scan.status === 'expired') {
    return { ok: true, value: { discarded: true } };
  }
  const now = ports.now();
  if (isExpiredByClock(scan, now)) {
    const expired = await expireScan(store, { scan, now });
    if (expired) ports.log.info('expired', { scanId: scan.id, status: expired.status });
    return fail(410, 'SCAN_EXPIRED');
  }
  const outcome = await discardScan(store, { scan, now });
  if (!outcome.ok) {
    if (outcome.code === 'SCAN_CLOSED') return { ok: true, value: { discarded: true } };
    return fail(statusForCode(outcome.code), outcome.code);
  }
  ports.log.info('discarded', { scanId: scan.id, userId: input.userId });
  return { ok: true, value: { discarded: true } };
}
