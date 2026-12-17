/**
 * Paper facts: the extraction model call (PLAN section 3.3).
 * Owner: Agent A (Wave 1).
 *
 * One focused reading pass over the joined pages (feature discharge_paper_facts,
 * OPENAI_API_KEY, never the back-office key), next to the existing discharge
 * parser. Its reply is only parsed here; the page check (verifyPaperFacts)
 * decides what is kept. Never throws: any error, timeout or empty reply is
 * null. Logs carry the error's name only (an API error message can echo the
 * input), never page text or a value.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { joinPageTexts } from '../../../../../packages/triage/src/discharge-photos/facts';
import {
  dropPatientPhonesFromFollowUps,
  patientPhonesOf,
  stripSuspiciousLines,
} from '../../../../../packages/triage/src/enrollment-scan/attach-rules';
import { PAPER_FACTS_SYSTEM_PROMPT, parsePaperFactsReply } from '../../../../../packages/triage/src/paper-facts/prompt';
import { isPaperFactsEnabled } from '../../../../../packages/triage/src/paper-facts/settings';
import { hasUnitWord, paperFactsCounts, verifyPaperFacts } from '../../../../../packages/triage/src/paper-facts/verify';
import type { DischargePaperFacts } from '../../../../../packages/triage/src/paper-facts/types';
import {
  STAFF_PHOTO_TEXT_NOTICE,
  type DischargeAutofillSuggestions,
  type DischargeSummaryParsed,
} from '../discharge-parser';

const logger = createLogger('paper-facts');

/** The chat the pass uses. The real one is realPaperFactsChat; tests inject a fake. */
export type PaperFactsChat = (req: {
  system: string;
  user: string;
  maxTokens: number;
  timeoutMs: number;
}) => Promise<{ text: string; model: string; finishReason: string }>;

/** The same input cap the existing parse applies (parseEnrollmentScanText). */
export const PAPER_FACTS_INPUT_CAP_CHARS = 40_000;
export const PAPER_FACTS_MAX_TOKENS = 8_000;
export const PAPER_FACTS_RETRY_MAX_TOKENS = 16_000;
/** One budget for the call and its one length retry. The upload route passes 60 s. */
export const PAPER_FACTS_TIMEOUT_MS = 90_000;
export const PAPER_FACTS_UPLOAD_TIMEOUT_MS = 60_000;

class PaperFactsTimeout extends Error {
  constructor() {
    super('paper_facts_timeout');
    this.name = 'PaperFactsTimeout';
  }
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PaperFactsTimeout()), Math.max(0, timeoutMs));
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** The user message: the staff-photo notice, then the joined pages cut to the input cap. */
export function buildPaperFactsUserText(pageTexts: string[]): string {
  const joined = joinPageTexts((pageTexts ?? []).map((t) => (typeof t === 'string' ? t : ''))).trim();
  return `${STAFF_PHOTO_TEXT_NOTICE}${joined.slice(0, PAPER_FACTS_INPUT_CAP_CHARS)}`;
}

/**
 * One extraction over the joined pages. Returns null on any error, timeout or
 * empty reply and never throws.
 */
export async function extractPaperFacts(
  pageTexts: string[],
  deps: { chat: PaperFactsChat },
  opts?: { timeoutMs?: number }
): Promise<{ raw: unknown; model: string } | null> {
  const budgetMs = opts?.timeoutMs ?? PAPER_FACTS_TIMEOUT_MS;
  const deadline = Date.now() + budgetMs;
  try {
    const hasText = (pageTexts ?? []).some((t) => typeof t === 'string' && t.trim().length > 0);
    if (!hasText) return null;
    const user = buildPaperFactsUserText(pageTexts);
    const ask = async (maxTokens: number) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new PaperFactsTimeout();
      return withTimeout(deps.chat({ system: PAPER_FACTS_SYSTEM_PROMPT, user, maxTokens, timeoutMs: remaining }), remaining);
    };
    let reply = await ask(PAPER_FACTS_MAX_TOKENS);
    // A reply cut off by the token limit: one retry with more room, inside the same budget.
    if (reply.finishReason === 'length') reply = await ask(PAPER_FACTS_RETRY_MAX_TOKENS);
    const raw = parsePaperFactsReply(reply.text ?? '');
    if (raw === null) return null;
    return { raw, model: reply.model };
  } catch (error) {
    logger.warn('paper facts extraction failed', {
      callflowEvent: 'paper_facts.extract_failed',
      errorName: errorNameOf(error),
    });
    return null;
  }
}

/** The real chat (feature discharge_paper_facts, OPENAI_API_KEY). Throws without a key. */
export const realPaperFactsChat: PaperFactsChat = async ({ system, user, maxTokens, timeoutMs }) => {
  const [{ OpenAIClient }, { resolveLlmModel }] = await Promise.all([
    import('../../../../../packages/models/src/openai-client'),
    import('../../../../../packages/models/src/model-roles'),
  ]);
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY is required for paper facts');
  const resolved = resolveLlmModel('discharge_paper_facts');
  const client = new OpenAIClient(apiKey, resolved.model);
  const result = await withTimeout(
    client.chat({
      feature: 'discharge_paper_facts',
      reasoningEffort: resolved.reasoningEffort,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      maxTokens,
      response_format: { type: 'json_object' },
    }),
    timeoutMs
  );
  return { text: result.message.content ?? '', model: result.model ?? client.model, finishReason: result.finishReason ?? '' };
};

/**
 * The one `paper_facts.read` log line per read: the counts kept and left out,
 * the source and the scan or patient id. Never a value.
 */
export function logPaperFactsRead(input: {
  source: 'enrollment_scan' | 'upload';
  facts: DischargePaperFacts | null;
  scanId?: string;
  patientId?: string;
  model?: string;
  durationMs?: number;
}): void {
  logger.info('paper facts read', {
    callflowEvent: 'paper_facts.read',
    source: input.source,
    ...(input.scanId ? { scanId: input.scanId } : {}),
    ...(input.patientId ? { patientId: input.patientId } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(typeof input.durationMs === 'number' ? { durationMs: input.durationMs } : {}),
    kept: input.facts !== null,
    ...paperFactsCounts(input.facts),
    ...(input.facts ? { leftOutByKind: JSON.stringify(input.facts.leftOut) } : {}),
  });
}

/**
 * The upload route's pages: split at form-feed characters and after each line
 * that is an Epic page footer ("Page 2 of 10"). With neither, one page. Empty
 * pages are left out.
 */
export function splitTextIntoPages(rawText: string): string[] {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) return [];
  const pages: string[] = [];
  for (const chunk of rawText.split('\f')) {
    let current: string[] = [];
    for (const line of chunk.split('\n')) {
      current.push(line);
      if (/^\s*Page \d+ of \d+\b/.test(line)) {
        pages.push(current.join('\n'));
        current = [];
      }
    }
    if (current.length > 0) pages.push(current.join('\n'));
  }
  return pages.filter((p) => p.trim().length > 0);
}

/**
 * After the chart write: the paper medicine names (never raw page lines) go to
 * the medicine database gather, fire-and-forget, and only for kept medicines
 * whose stored strength carries a unit word (a name that is not a medicine
 * never reaches the outside lookup). Nothing to gather, nothing loaded. Never
 * throws.
 */
export function gatherPaperFactsMedicines(
  parsed: Pick<DischargeSummaryParsed, 'paperFacts'> | null | undefined,
  patient: { edDiagnosis?: string | null; conditionRoute?: string | null } | null | undefined
): void {
  const names = (parsed?.paperFacts?.medications ?? []).filter((m) => hasUnitWord(m.strength)).map((m) => m.name);
  if (names.length === 0 || !patient) return;
  // Program decision W3-5: the gather runs for ED patients only (heart failure
  // keeps today's medicine database behavior); the lane is read from the row.
  void import('../medicine-reference')
    .then(({ gatherMedicineReferenceForNames, medicineLaneForPatient }) =>
      gatherMedicineReferenceForNames(names, { lane: medicineLaneForPatient(patient) })
    )
    .catch((error: unknown) => {
      logger.warn('paper facts medicine gather failed', {
        callflowEvent: 'paper_facts.gather_failed',
        errorName: errorNameOf(error),
      });
    });
}

/**
 * POST /api/patient-discharge-summary (PLAN section 3.3, item 2): with
 * PAPER_FACTS on, the patient's own number is dropped from every structured
 * follow-up phone (parse and suggestions), and when the upload has a text
 * layer the paper-facts pass runs on its pages (split by splitTextIntoPages)
 * and its page-checked result is set as `parsed.paperFacts`. Switch off: the
 * input comes back as is. Any failure: the input comes back as is, so the
 * upload behaves exactly as before. `deps.extract` is the pass (the route
 * passes extractPaperFacts with the real chat and the 60 s budget).
 */
export async function withUploadPaperFacts(
  input: {
    parsed: DischargeSummaryParsed;
    suggestions: DischargeAutofillSuggestions;
    patient: Record<string, unknown>;
  },
  deps: { extract: (pages: string[]) => Promise<{ raw: unknown; model: string } | null>; now?: () => Date }
): Promise<{ parsed: DischargeSummaryParsed; suggestions: DischargeAutofillSuggestions }> {
  if (!isPaperFactsEnabled()) return { parsed: input.parsed, suggestions: input.suggestions };
  const patientId = typeof input.patient.id === 'string' ? input.patient.id : undefined;
  try {
    const patientPhones = patientPhonesOf(input.patient);
    const cleaned = dropPatientPhonesFromFollowUps(input.parsed, input.suggestions, patientPhones);
    const parsed: DischargeSummaryParsed = { ...cleaned.parsed };
    delete parsed.paperFacts;
    const rawText = typeof parsed.rawText === 'string' ? parsed.rawText : '';
    if (rawText.trim().length === 0) return { parsed, suggestions: cleaned.suggestions };
    const pages = splitTextIntoPages(rawText);
    const started = Date.now();
    // The pass never sees a suspicious line (a second guard; the page check drops them too).
    const reply = await deps.extract(pages.map(stripSuspiciousLines));
    if (!reply) return { parsed, suggestions: cleaned.suggestions };
    const facts = verifyPaperFacts(reply.raw, pages, {
      readAt: (deps.now?.() ?? new Date()).toISOString(),
      source: 'upload',
      patientPhones,
    });
    logPaperFactsRead({ source: 'upload', patientId, facts, model: reply.model, durationMs: Date.now() - started });
    return { parsed: facts ? { ...parsed, paperFacts: facts } : parsed, suggestions: cleaned.suggestions };
  } catch (error) {
    logger.warn('paper facts upload step failed', {
      callflowEvent: 'paper_facts.upload_failed',
      ...(patientId ? { patientId } : {}),
      errorName: errorNameOf(error),
    });
    return { parsed: input.parsed, suggestions: input.suggestions };
  }
}
