/**
 * Paper facts: the ONE reader (PLAN sections 3.5 and 3.6). Owner: the lead (Wave 0).
 *
 * - `readPaperFacts` returns the checked facts stored at
 *   `caseContext.dischargeSummary.paperFacts`, or null when PAPER_FACTS is off,
 *   when there are none, or when the stored value fails the strict schema (logged
 *   once per patient per process as `paper_facts.invalid_stored`, ids only).
 *   Every reader in this build goes through it.
 * - `caseContextForModel` returns the case context without
 *   `dischargeSummary.paperFacts`, with the switch on or off, so no raw JSON copy
 *   of the facts ever reaches a model (Heather reads them only through the papers
 *   block and its rules). A chart without paper facts comes back as the same value,
 *   so it serializes byte-identically.
 * - `edPaperFactsField` is what the one ED context builder sets on
 *   `EdDischargeContext.paperFacts`.
 *
 * No repository, no model, no network. The patient's time zone is an argument
 * (the reader `patientTimeZone` lives in ed-episode-loader.ts, which imports
 * repositories).
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { DEFAULT_PATIENT_TIMEZONE, localDayKey } from '../../../../../packages/storage/src/lib/local-time';
import { isPaperFactsEnabled } from '../../../../../packages/triage/src/paper-facts/settings';
import {
  DischargePaperFactsSchema,
  type DischargePaperFacts,
} from '../../../../../packages/triage/src/paper-facts/types';

const logger = createLogger('paper-facts');

/** Patient keys already logged as invalid_stored in this process. */
const loggedInvalid = new Set<string>();

/** Test helper: forget which patients were logged as invalid_stored. */
export function resetPaperFactsReadLogForTests(): void {
  loggedInvalid.clear();
}

export interface PaperFactsReadOptions {
  /** For the invalid_stored log line only (ids, never values). */
  patientId?: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    if (!value.trim()) return null;
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The raw stored value, or undefined when the chart has none (null counts as none). */
function storedPaperFacts(caseContext: unknown): unknown {
  const context = asRecord(caseContext);
  const summary = context ? asRecord(context.dischargeSummary) : null;
  if (!summary || !Object.prototype.hasOwnProperty.call(summary, 'paperFacts')) return undefined;
  const stored = summary.paperFacts;
  return stored === null ? undefined : stored;
}

function logInvalidOnce(patientId: string | null | undefined): void {
  const key = patientId ?? '(no patient id)';
  if (loggedInvalid.has(key)) return;
  loggedInvalid.add(key);
  logger.warn('paper facts stored value failed the schema; ignored', {
    patientId: patientId ?? null,
    callflowEvent: 'paper_facts.invalid_stored',
  });
}

/**
 * The checked paper facts on this chart, or null (switch off, none stored, or the
 * stored value fails DischargePaperFactsSchema). Accepts the case context as the
 * stored JSON string or as an object.
 */
export function readPaperFacts(
  caseContext: unknown,
  env: NodeJS.ProcessEnv = process.env,
  opts: PaperFactsReadOptions = {}
): DischargePaperFacts | null {
  if (!isPaperFactsEnabled(env)) return null;
  const stored = storedPaperFacts(caseContext);
  if (stored === undefined) return null;
  const parsed = DischargePaperFactsSchema.safeParse(stored);
  if (!parsed.success) {
    logInvalidOnce(opts.patientId);
    return null;
  }
  return parsed.data as DischargePaperFacts;
}

function withoutPaperFacts(context: Record<string, unknown>): Record<string, unknown> | null {
  const raw = context.dischargeSummary;
  if (typeof raw === 'string') {
    const summary = asRecord(raw);
    if (!summary || !Object.prototype.hasOwnProperty.call(summary, 'paperFacts')) return null;
    const { paperFacts: _drop, ...rest } = summary;
    void _drop;
    return { ...context, dischargeSummary: JSON.stringify(rest) };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const summary = raw as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(summary, 'paperFacts')) return null;
  const { paperFacts: _drop, ...rest } = summary;
  void _drop;
  return { ...context, dischargeSummary: rest };
}

/**
 * The case context with `dischargeSummary.paperFacts` removed, for every place
 * that serializes the whole case context for a model. With the switch on or off.
 * No paper facts: the same value comes back (same reference, same string), so it
 * serializes byte-identically. A JSON string comes back as a JSON string.
 */
export function caseContextForModel<T>(caseContext: T): T {
  if (typeof caseContext === 'string') {
    const context = asRecord(caseContext);
    if (!context) return caseContext;
    const stripped = withoutPaperFacts(context);
    return (stripped ? JSON.stringify(stripped) : caseContext) as T;
  }
  if (!caseContext || typeof caseContext !== 'object' || Array.isArray(caseContext)) return caseContext;
  const stripped = withoutPaperFacts(caseContext as Record<string, unknown>);
  return (stripped ?? caseContext) as T;
}

/**
 * What the ED context builder sets on `EdDischargeContext.paperFacts`: the facts
 * and today's date in the patient's zone. Undefined when there are no facts (the
 * caller then leaves the property off entirely).
 */
export function edPaperFactsField(
  caseContext: unknown,
  now: Date,
  timeZone: string,
  opts: PaperFactsReadOptions = {}
): { facts: DischargePaperFacts; today: string } | undefined {
  const facts = readPaperFacts(caseContext, process.env, opts);
  if (!facts) return undefined;
  let today: string;
  try {
    today = localDayKey(now, timeZone);
  } catch {
    today = localDayKey(now, DEFAULT_PATIENT_TIMEZONE);
  }
  return { facts, today };
}
