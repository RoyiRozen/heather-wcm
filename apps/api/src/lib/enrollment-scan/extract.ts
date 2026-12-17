/**
 * Enrollment scan: join, parse, demographics, check, result (PLAN section 3.10). Owner: Agent B.
 *
 * Reads the store through ports.scanStore; every write goes through state.ts
 * (the one writer). One SCAN_LIMITS.extractTimeoutMs budget covers the parse
 * and the demographics (with its model fallback). Only values the page check
 * kept reach the result. Log lines carry ids, counts, codes and model names.
 *
 * PAPER_FACTS (paper-facts PLAN section 3.3, on by default): the paper-facts
 * pass (ports.extractPaperFacts) runs in parallel with the parse and the
 * demographics, inside the same budget; its reply goes through the paper-facts
 * page check and the result is stored as `paperFacts` on the checked parse
 * (never on the result or the view). A failed, late or empty pass leaves
 * `paperFacts` absent and changes nothing else. Every existing step reads the
 * pages without the page reader's "Schedule:" lines; only the pass and its page
 * check see them. Its logs go through createLogger('paper-facts'), never
 * ports.log.
 */
import type {
  DischargeSummaryParsed,
  EnrollmentScanPageRow,
  EnrollmentScanPorts,
  EnrollmentScanRow,
  ScanDemographics,
  ScanErrorCode,
  ScanModels,
  ScanNotice,
  ScanOutcome,
  ScanView,
} from '../../../../../packages/triage/src/enrollment-scan/types';
import { SCAN_LIMITS } from '../../../../../packages/triage/src/enrollment-scan/types';
import {
  OPEN_FOR_EXPIRY,
  activePagesInOrder,
  isUsablePage,
  pageQuality,
} from '../../../../../packages/triage/src/enrollment-scan/state-rules';
import {
  beginExtract,
  completeExtract,
  expireScan,
  failExtract,
} from '../../../../../packages/triage/src/enrollment-scan/state';
import { verifyParsedAgainstPages } from '../../../../../packages/triage/src/enrollment-scan/verify';
import { stripSuspiciousLines } from '../../../../../packages/triage/src/enrollment-scan/attach-rules';
import {
  DEMOGRAPHICS_SYSTEM_PROMPT,
  buildDemographicsUserText,
  checkModelDemographics,
  extractDemographicsFromText,
} from '../../../../../packages/triage/src/enrollment-scan/demographics';
import { checkScanIdentity } from '../../../../../packages/triage/src/enrollment-scan/identity';
import { deriveScanHints } from '../../../../../packages/triage/src/enrollment-scan/hints';
import { buildScanResult } from '../../../../../packages/triage/src/enrollment-scan/result';
import { detectPageLanguage, joinPageTexts } from '../../../../../packages/triage/src/discharge-photos/facts';
import { isPaperFactsEnabled } from '../../../../../packages/triage/src/paper-facts/settings';
import { stripScheduleLines, verifyPaperFacts } from '../../../../../packages/triage/src/paper-facts/verify';
import { createLogger } from '../../../../../packages/common/src/logger';
import { logPaperFactsRead } from '../paper-facts/extract';
import { resolveEnrollmentScanPorts } from './ports';
import { buildScanView } from './view';

type DemographicsKey = 'dob' | 'sex' | 'admissionDate';

interface DemographicsOutcome {
  demographics: ScanDemographics;
  pages: Partial<Record<DemographicsKey, number>>;
  notices: ScanNotice[];
  model?: string;
  fallback: 'not_needed' | 'used' | 'skipped';
}

function fail(status: number, code: ScanErrorCode): { ok: false; status: number; code: ScanErrorCode } {
  return { ok: false, status, code };
}

function statusForBeginConflict(code: ScanErrorCode): number {
  if (code === 'NO_READABLE_PAGES') return 422;
  if (code === 'NOT_FOUND') return 404;
  if (code === 'SCAN_EXPIRED') return 410;
  return 409;
}

function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

class ExtractBudgetExceeded extends Error {
  constructor() {
    super('extract_timeout');
    this.name = 'ExtractBudgetExceeded';
  }
}

const paperFactsLogger = createLogger('paper-facts');

/**
 * Resolves with the work's value, or null when it fails or `ms` runs out first
 * (never rejects). `cancel` clears the timer.
 */
function settleWithin<T>(work: Promise<T>, ms: number): { promise: Promise<T | null>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<T | null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    (timer as { unref?: () => void }).unref?.();
    work.then(
      (value) => {
        if (timer) clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (timer) clearTimeout(timer);
        resolve(null);
      }
    );
  });
  return { promise, cancel: () => timer && clearTimeout(timer) };
}

/** Rejects after `ms`; `cancel` clears the timer. */
function budget(ms: number): { promise: Promise<never>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ExtractBudgetExceeded()), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  return { promise, cancel: () => timer && clearTimeout(timer) };
}

/**
 * The labelled values from the text, then (only for gaps listed in `missing`)
 * one model call whose values are kept only when the papers prove them. A
 * fallback error or timeout only skips the fallback.
 */
async function readDemographics(
  ports: Pick<EnrollmentScanPorts, 'chat'>,
  pageTexts: string[],
  now: Date,
  language: 'en' | 'es' | 'other'
): Promise<DemographicsOutcome> {
  const fromText = extractDemographicsFromText(pageTexts, { now, language });
  const outcome: DemographicsOutcome = {
    demographics: { ...fromText.demographics, phones: [...fromText.demographics.phones] },
    pages: { ...fromText.pages },
    notices: [...fromText.notices],
    fallback: 'not_needed',
  };
  if (fromText.missing.length === 0) return outcome;

  try {
    const reply = await ports.chat({
      feature: 'enrollment_scan_demographics',
      messages: [
        { role: 'system', content: DEMOGRAPHICS_SYSTEM_PROMPT },
        { role: 'user', content: buildDemographicsUserText(pageTexts) },
      ],
      maxTokens: 300,
      temperature: 0,
      jsonObject: true,
      timeoutMs: SCAN_LIMITS.demographicsTimeoutMs,
    });
    const checked = checkModelDemographics(reply.text, pageTexts, { now, language });
    outcome.model = reply.model || undefined;
    outcome.fallback = 'used';
    for (const key of fromText.missing) {
      const value = checked.demographics[key];
      if (value === undefined || value === null) continue;
      if (key === 'sex') outcome.demographics.sex = value as ScanDemographics['sex'];
      else outcome.demographics[key] = value as string;
      const page = checked.pages[key];
      if (typeof page === 'number') outcome.pages[key] = page;
    }
  } catch {
    // Only the fallback is skipped; extract_done reports it as a code.
    outcome.fallback = 'skipped';
  }
  return outcome;
}

function withoutRawText(parsed: DischargeSummaryParsed): Omit<DischargeSummaryParsed, 'rawText'> {
  const { rawText: _rawText, ...rest } = parsed;
  return rest;
}

async function extractModelName(): Promise<string | undefined> {
  try {
    const { resolveLlmModel } = await import('../../../../../packages/models/src/model-roles');
    return resolveLlmModel('discharge_extraction').model;
  } catch {
    return undefined;
  }
}

function countKeptMedications(parsed: DischargeSummaryParsed): number {
  const names = new Set<string>();
  for (const list of [
    parsed.medications,
    parsed.medicationsToStart,
    parsed.medicationsToContinue,
    parsed.medicationsToChange,
    parsed.medicationsToStop,
  ]) {
    for (const entry of list ?? []) names.add(entry.trim().toLowerCase());
  }
  return names.size;
}

export async function extractScan(
  input: { scanId: string; userId: string; orgIds: string[] | undefined; typed?: { firstName?: string; lastName?: string } },
  portOverrides?: Partial<EnrollmentScanPorts>
): Promise<ScanOutcome<ScanView>> {
  const ports = resolveEnrollmentScanPorts(portOverrides);
  const store = ports.scanStore;
  const startedAt = ports.now();
  const elapsed = (): number => ports.now().getTime() - startedAt.getTime();

  // 1. The scan and its pages.
  const scan = await store.findScanById(input.scanId);
  if (!scan || scan.createdByUserId !== input.userId) return fail(404, 'NOT_FOUND');
  if (scan.status === 'expired') return fail(410, 'SCAN_EXPIRED');
  if ((OPEN_FOR_EXPIRY as readonly string[]).includes(scan.status) && scan.expiresAt.getTime() <= startedAt.getTime()) {
    await expireScan(store, { scan, now: ports.now() });
    ports.log.info('expired', { scanId: scan.id });
    return fail(410, 'SCAN_EXPIRED');
  }
  const pages = await store.listPages(scan.id);

  // 2. The one writer moves the scan to extracting (or says why not).
  const begun = await beginExtract(store, { scan, pages, now: ports.now() });
  if (!begun.ok) return fail(statusForBeginConflict(begun.code), begun.code);
  const extracting: EnrollmentScanRow = begun.value;

  // 3. The page texts in display order ('' for a page that is not usable).
  // With PAPER_FACTS on, every existing step reads them without the page
  // reader's "Schedule:" lines; the paper-facts pass reads them as read.
  const active = activePagesInOrder(pages);
  const paperFactsOn = isPaperFactsEnabled();
  const readTexts = active.map((p) => (isUsablePage(p) ? (p.text ?? '') : ''));
  const pageTexts = paperFactsOn ? readTexts.map(stripScheduleLines) : readTexts;
  const usedPages: number[] = [];
  const retakePages: number[] = [];
  const skippedPages: number[] = [];
  active.forEach((p, i) => {
    if (isUsablePage(p)) {
      usedPages.push(i + 1);
      if (pageQuality(p) === 'retake') retakePages.push(i + 1);
    } else {
      skippedPages.push(i + 1);
    }
  });
  const joined = joinPageTexts(pageTexts);
  const truncated = joined.length > SCAN_LIMITS.modelTextCapChars;
  const language = detectPageLanguage(pageTexts);
  ports.log.info('extract_started', {
    scanId: scan.id,
    pageCount: active.length,
    usedPages: usedPages.length,
    truncated,
  });

  const failWith = async (reason: string, errorName?: string): Promise<ScanOutcome<ScanView>> => {
    await failExtract(store, { scan: extracting, errorCode: 'EXTRACT_FAILED', now: ports.now() });
    ports.log.error('extract_failed', {
      scanId: scan.id,
      errorCode: 'EXTRACT_FAILED',
      reason,
      ...(errorName ? { errorName } : {}),
      durationMs: elapsed(),
    });
    return fail(502, 'EXTRACT_FAILED');
  };

  // 4. The parse and the demographics, in parallel, inside one budget.
  const now = ports.now();
  const warnings: string[] = [];
  const parsing = ports.parseText(joined, warnings);
  const demographicsWork = readDemographics(ports, pageTexts, now, language);
  // A late rejection after the budget ran out must not go unhandled.
  parsing.catch(() => undefined);
  demographicsWork.catch(() => undefined);
  // PAPER_FACTS: the paper-facts pass, in parallel, with the same deadline. It
  // never fails the step: late or failed means no paper facts. Its input has
  // every suspicious line removed (a second guard; the page check drops them
  // too) and keeps the reader's "Schedule:" lines.
  const paperFactsWork =
    paperFactsOn && readTexts.some((t) => t.trim().length > 0)
      ? settleWithin(
          Promise.resolve()
            .then(() => ports.extractPaperFacts(readTexts.map(stripSuspiciousLines)))
            .catch(() => null),
          SCAN_LIMITS.extractTimeoutMs
        )
      : null;
  const timer = budget(SCAN_LIMITS.extractTimeoutMs);
  let parseOutcome: Awaited<ReturnType<EnrollmentScanPorts['parseText']>>;
  let demographics: DemographicsOutcome;
  try {
    [parseOutcome, demographics] = await Promise.race([Promise.all([parsing, demographicsWork]), timer.promise]);
  } catch (error) {
    // 5. A parse that threw, or the budget ran out.
    paperFactsWork?.cancel();
    return failWith(error instanceof ExtractBudgetExceeded ? 'timeout' : 'parse_error', errorNameOf(error));
  } finally {
    timer.cancel();
  }

  let completed: EnrollmentScanRow | null;
  let keptMedications = 0;
  let leftOutCount = 0;
  let noticeCodes = '';
  const demographicsFallback = demographics.fallback;
  try {
    // 6. Only values that are on a page. The suggestion builder also reads
    // values (weight, EF, NYHA, HF type) straight from rawText with its own
    // patterns, so everything downstream gets a raw text with every suspicious
    // line removed: an injected line can never become a value. combinedText is
    // stored as read (attach strips it again).
    const checked = verifyParsedAgainstPages(parseOutcome.parsed, pageTexts, {
      joinedText: joined,
      language: language === 'es' ? 'es' : 'en',
      // PAPER_FACTS: a structured follow-up phone labelled as the patient's own is dropped.
      ...(paperFactsOn ? { trapPatientPhones: true } : {}),
    });
    const verify = { ...checked, parsed: { ...checked.parsed, rawText: stripSuspiciousLines(joined) } };

    // 7. Suggestions from the checked parse, org-scoped matches, identity, hints.
    const suggestions = ports.buildSuggestions(verify.parsed);
    const unparseable = ports.collectUnparseable(verify.parsed);
    const matches = await ports.findMatches(verify.parsed, input.orgIds);
    const identity = checkScanIdentity(pageTexts, input.typed);
    const hints = deriveScanHints({ parsed: verify.parsed, pageTexts });

    // 8. The result.
    const result = buildScanResult({
      now: ports.now(),
      pageCount: active.length,
      usedPages,
      retakePages,
      skippedPages,
      truncated,
      language,
      verify,
      suggestions,
      matches,
      extractionWarnings: [...warnings],
      llmAvailable: parseOutcome.llm !== null,
      unparseableMedications: unparseable,
      demographics: demographics.demographics,
      demographicsPages: demographics.pages,
      demographicsNotices: demographics.notices,
      identity,
      hints,
    });

    const readModels = [
      ...new Set(active.map((p) => p.readModel).filter((m): m is string => typeof m === 'string' && m.length > 0)),
    ];
    const extractModel = parseOutcome.llm !== null ? await extractModelName() : undefined;
    const models: ScanModels = {
      ...(readModels.length ? { read: readModels } : {}),
      ...(extractModel ? { extract: extractModel } : {}),
      ...(demographics.model ? { demographics: demographics.model } : {}),
    };

    // 8b. PAPER_FACTS: the pass's reply through the paper-facts page check,
    // stored on the checked parse only (never on the result or the view).
    let storedParse: Omit<DischargeSummaryParsed, 'rawText'> = withoutRawText(verify.parsed);
    if (paperFactsWork) {
      const reply = await paperFactsWork.promise;
      if (reply) {
        try {
          const facts = verifyPaperFacts(reply.raw, readTexts, { readAt: now.toISOString(), source: 'enrollment_scan' });
          logPaperFactsRead({ source: 'enrollment_scan', scanId: scan.id, facts, model: reply.model, durationMs: elapsed() });
          if (facts) storedParse = { ...storedParse, paperFacts: facts };
        } catch (error) {
          paperFactsLogger.warn('paper facts check failed', {
            callflowEvent: 'paper_facts.check_failed',
            scanId: scan.id,
            errorName: errorNameOf(error),
          });
        }
      }
    }

    // 9. The one writer stores it (a lost race answers SCAN_BUSY).
    completed = await completeExtract(store, {
      scan: extracting,
      combinedText: joined,
      truncated,
      parsed: storedParse,
      result,
      models,
      now: ports.now(),
    });
    keptMedications = countKeptMedications(verify.parsed);
    leftOutCount = verify.leftOut.reduce((sum, row) => sum + row.count, 0);
    noticeCodes = result.notices.map((n) => n.code).join(',');
  } catch (error) {
    paperFactsWork?.cancel();
    return failWith('error', errorNameOf(error));
  }

  if (!completed) {
    ports.log.warn('extract_failed', { scanId: scan.id, errorCode: 'SCAN_BUSY', reason: 'lost_race', durationMs: elapsed() });
    return fail(409, 'SCAN_BUSY');
  }

  // 10. One log line, then the view.
  ports.log.info('extract_done', {
    scanId: scan.id,
    pageCount: active.length,
    usedPages: usedPages.length,
    skippedPages: skippedPages.length,
    keptMedications,
    leftOut: leftOutCount,
    notices: noticeCodes,
    truncated,
    demographicsFallback,
    durationMs: elapsed(),
  });
  const latestPages: EnrollmentScanPageRow[] = await store.listPages(scan.id);
  return { ok: true, value: buildScanView(completed, latestPages) };
}
