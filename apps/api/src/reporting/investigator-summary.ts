/**
 * Two-sentence clinical summaries for the weekly investigator report
 * (FEATURE_WEEKLY_INVESTIGATOR_REPORT, Wave 3).
 *
 * One model call per listed patient (LLM feature `weekly_investigator_summary`,
 * role care_team_docs, same effort as care_note), written from that week's
 * care notes, call notes and escalation reasons; the patient's own texts are
 * used only when there is no care note. Before anything is sent the input is
 * redacted (name tokens, phone, dates); after the model answers, a rules check
 * rejects anything that is not exactly two short sentences or that names the
 * patient or carries a phone/date. One retry, then a fixed template built from
 * structured data. A failed summary never fails the build, and the summary
 * never decides the tag (the tag comes from escalation rows in the builder).
 *
 * Never logs input text, model output or the summary.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { findActionPhiViolation, usableNameTokens } from '../../../../packages/triage/src/heather-actions';
import { createOpenAIClient } from '../../../../packages/models/src/openai-client';
import { resolveLlmModel } from '../../../../packages/models/src/model-roles';
import type { InvestigatorReport, SummaryInput, SummarySource } from './investigator-report';

const logger = createLogger('investigator-summary');

export const INVESTIGATOR_SUMMARY_FEATURE = 'weekly_investigator_summary' as const;

export const INVESTIGATOR_SUMMARY_SYSTEM_PROMPT =
  "You write for a clinical research team. Write exactly two sentences about this patient's week. " +
  'Sentence 1: how the patient is doing (symptoms, medicines, main concern). ' +
  "Sentence 2: what happened as a result (escalation, care-team follow-up, open item), or 'No issues needed follow-up.' " +
  'Use only facts in the notes. No names, dates, phone numbers or places. No new diagnoses and no advice. ' +
  'Plain clinical English, past tense, at most 30 words per sentence. ' +
  'Return JSON: {"sentence_1": "...", "sentence_2": "..."}';

export const MAX_WORDS_PER_SENTENCE = 30;
export const SUMMARY_CONCURRENCY = 4;
export const SUMMARY_TIMEOUT_MS = 20_000;
const SUMMARY_MAX_TOKENS = 600;

/** The model seam: returns the assistant text (JSON). Injected in tests and the sim. */
export type SummaryChat = (request: {
  feature: typeof INVESTIGATOR_SUMMARY_FEATURE;
  system: string;
  user: string;
  patientId: string;
}) => Promise<string | null>;

export interface SummaryResult {
  summary: string;
  source: Exclude<SummarySource, 'none'>;
}

/* --------------------------------------------------------------------------
 * Input redaction (what leaves the server)
 * ----------------------------------------------------------------------- */

const PHONE_RE = /\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/g;
const ISO_DATE_RE = /\b(19|20)\d{2}-\d{2}-\d{2}(T[\d:.]+Z?)?\b/g;
const SLASH_DATE_RE = /\b\d{1,2}\/\d{1,2}\/(19|20)?\d{2}\b/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replace the patient's name tokens, any phone number and dates before text goes to the model. */
export function redactForModel(text: string, nameTokens: readonly string[], phone: string | null): string {
  let out = text;
  if (phone) {
    const digits = phone.replace(/\D/g, '');
    const last10 = digits.slice(-10);
    if (last10.length === 10) {
      const loose = last10.split('').map(escapeRegExp).join('[\\s().-]*');
      out = out.replace(new RegExp(`(?:\\+?1[\\s().-]*)?\\(?${loose}`, 'g'), '[phone]');
    }
  }
  out = out.replace(PHONE_RE, '[phone]').replace(ISO_DATE_RE, '[date]').replace(SLASH_DATE_RE, '[date]');
  for (const name of usableNameTokens(nameTokens)) {
    out = out.replace(new RegExp(`\\b${escapeRegExp(name)}\\b`, 'gi'), 'the patient');
  }
  // "Jordan Rivera" -> "the patient the patient" -> "the patient".
  return out.replace(/\bthe patient(?:\s+the patient)+\b/gi, 'the patient');
}

/** The user message for one patient. Redacted; never carries a name or phone. */
export function buildSummaryUserMessage(input: SummaryInput): string {
  const r = (t: string) => redactForModel(t, input.nameTokens, input.phone);
  const lines: string[] = [];
  if (input.careNotes.length) {
    lines.push("Care notes from this week (oldest first):");
    input.careNotes.forEach((n, i) => lines.push(`${i + 1}. ${r(n)}`));
  }
  if (input.callSummaries.length) {
    lines.push('', 'Call notes from this week (oldest first):');
    input.callSummaries.forEach((n, i) => lines.push(`${i + 1}. ${r(n)}`));
  }
  lines.push('', 'Escalations this week:');
  if (input.escalations.length) {
    for (const e of input.escalations) lines.push(`- ${e.level}: ${r(e.reason)}`);
  } else {
    lines.push('- none');
  }
  if (!input.careNotes.length && input.patientTexts.length) {
    lines.push('', "The patient's own text messages this week:");
    input.patientTexts.forEach((t) => lines.push(`- ${r(t)}`));
  }
  return lines.join('\n').trim();
}

/* --------------------------------------------------------------------------
 * Validation (what is allowed back)
 * ----------------------------------------------------------------------- */

const HONORIFIC_RE = /\b(?:Mr|Mrs|Ms|Dr)\.?\s+[A-Z][a-z]/;
/** A sentence boundary inside a sentence: terminal punctuation, space, capital letter. */
const INNER_BOUNDARY_RE = /[.!?]["')\]]?\s+["'(]?[A-Z0-9]/;

function cleanDashes(text: string): string {
  return text
    .replace(/\s*\u2014\s*/g, ', ')
    .replace(/\s+\u2013\s+/g, ', ')
    .replace(/,\s*,/g, ',')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function checkSentence(raw: unknown, label: string): { ok: true; text: string } | { ok: false; reason: string } {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, reason: `${label} missing` };
  let text = cleanDashes(raw);
  if (!/[.!?]["')\]]?$/.test(text)) text = `${text}.`;
  if (INNER_BOUNDARY_RE.test(text.slice(0, -1))) return { ok: false, reason: `${label} is more than one sentence` };
  if (wordCount(text) > MAX_WORDS_PER_SENTENCE) return { ok: false, reason: `${label} is over ${MAX_WORDS_PER_SENTENCE} words` };
  return { ok: true, text };
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const stripped = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
  try {
    const parsed = JSON.parse(stripped);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Rules check on the model's answer. Returns the two sentences joined, or why
 * it was refused. The reason is a fixed phrase (safe to log), never the text.
 */
export function validateSummary(
  raw: string | null | undefined,
  nameTokens: readonly string[]
): { ok: true; text: string } | { ok: false; reason: string } {
  if (!raw || !raw.trim()) return { ok: false, reason: 'empty response' };
  const parsed = parseJsonObject(raw);
  if (!parsed) return { ok: false, reason: 'not JSON' };
  const extra = Object.keys(parsed).filter((k) => k !== 'sentence_1' && k !== 'sentence_2');
  if (extra.length) return { ok: false, reason: 'unexpected fields' };
  // Before the one-sentence rule: "Dr. Patel" would otherwise read as a sentence break.
  if ([parsed.sentence_1, parsed.sentence_2].some((v) => typeof v === 'string' && HONORIFIC_RE.test(v))) {
    return { ok: false, reason: 'names a person' };
  }
  const s1 = checkSentence(parsed.sentence_1, 'sentence 1');
  if (!s1.ok) return s1;
  const s2 = checkSentence(parsed.sentence_2, 'sentence 2');
  if (!s2.ok) return s2;
  const text = `${s1.text} ${s2.text}`;
  if (/[\u2014]/.test(text)) return { ok: false, reason: 'em dash' };
  if (HONORIFIC_RE.test(text)) return { ok: false, reason: 'names a person' };
  const phi = findActionPhiViolation({ summary: text }, nameTokens);
  if (phi) return { ok: false, reason: phi.reason };
  return { ok: true, text };
}

/* --------------------------------------------------------------------------
 * Template fallback (structured data only)
 * ----------------------------------------------------------------------- */

const SMALL = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];

function countWord(n: number, capital = true): string {
  const w = n >= 0 && n < SMALL.length ? SMALL[n] : String(n);
  return capital ? w : w.toLowerCase();
}

function plural(n: number, one: string, many = `${one}s`): string {
  return n === 1 ? one : many;
}

function topicOf(promptType: string): string {
  const t = promptType.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  return t || 'a concern';
}

/** "Had 2 calls this week, 14 minutes in total. One urgent escalation for weight gain; the care team was notified." */
export function templateSummary(input: SummaryInput): string {
  const minutes = Math.round(input.talkSeconds / 60);
  let first: string;
  if (input.calls > 0) {
    const textPart =
      input.texts > 0 ? ` and ${input.texts} text ${plural(input.texts, 'conversation')}` : '';
    first = `Had ${input.calls} ${plural(input.calls, 'call')}${textPart} this week, ${minutes} ${plural(minutes, 'minute')} in total.`;
  } else if (input.texts > 0) {
    first = `Had ${input.texts} text ${plural(input.texts, 'conversation')} this week.`;
  } else {
    first = 'No conversations this week.';
  }

  const esc = input.escalations;
  let second: string;
  if (esc.length === 0) {
    second = 'No escalations.';
  } else {
    const landed = esc.every((e) => e.page === 'landed');
    const anyNotLanded = esc.some((e) => e.page === 'not_landed');
    // ED pilot program: nobody paged on purpose (after hours or no ED roster).
    const anyNotPaged = esc.some((e) => e.page === 'not_paged');
    const pageClause = landed
      ? esc.length === 1
        ? 'the care team was notified'
        : 'the care team was notified each time'
      : anyNotLanded
        ? esc.length === 1
          ? 'the care-team page did not land'
          : 'at least one care-team page did not land'
        : anyNotPaged
          ? esc.length === 1
            ? 'it was kept on the dashboard without a page'
            : 'at least one was kept on the dashboard without a page'
        : esc.length === 1
          ? 'the care-team page was still pending'
          : 'at least one care-team page was still pending';
    if (esc.length === 1) {
      second = `${countWord(1)} ${esc[0].level} escalation for ${topicOf(esc[0].promptType)}; ${pageClause}.`;
    } else {
      const byLevel = (['emergency', 'urgent', 'moderate'] as const)
        .map((level) => ({ level, n: esc.filter((e) => e.level === level).length }))
        .filter((x) => x.n > 0)
        .map((x) => `${countWord(x.n, false)} ${x.level}`);
      const topics = Array.from(new Set(esc.map((e) => topicOf(e.promptType)))).slice(0, 3);
      second = `${countWord(esc.length)} escalations (${byLevel.join(', ')}) for ${topics.join(', ')}; ${pageClause}.`;
    }
  }
  return `${first} ${second}`;
}

/* --------------------------------------------------------------------------
 * Running it
 * ----------------------------------------------------------------------- */

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('summary timed out')), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

function hasAnythingToSummarize(input: SummaryInput): boolean {
  return input.careNotes.length > 0 || input.callSummaries.length > 0 || input.patientTexts.length > 0;
}

/** One patient: model, one retry, then the template. Never throws. */
export async function summarizePatient(
  input: SummaryInput,
  deps: { chat?: SummaryChat | null; timeoutMs?: number } = {}
): Promise<SummaryResult> {
  if (!deps.chat || !hasAnythingToSummarize(input)) {
    return { summary: templateSummary(input), source: 'template' };
  }
  const user = buildSummaryUserMessage(input);
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const raw = await withTimeout(
        deps.chat({
          feature: INVESTIGATOR_SUMMARY_FEATURE,
          system: INVESTIGATOR_SUMMARY_SYSTEM_PROMPT,
          user,
          patientId: input.patientId,
        }),
        deps.timeoutMs ?? SUMMARY_TIMEOUT_MS
      );
      const checked = validateSummary(raw, input.nameTokens);
      if (checked.ok) return { summary: checked.text, source: 'ai' };
      logger.warn('Investigator summary refused by rules', { patientId: input.patientId, attempt, reason: checked.reason });
    } catch (error) {
      logger.warn('Investigator summary call failed', {
        patientId: input.patientId,
        attempt,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  return { summary: templateSummary(input), source: 'template' };
}

/**
 * Every patient, at most `concurrency` model calls at a time. `cache` is
 * shared across the groups of one pass so a patient in both the All and the ED
 * report is summarized once.
 */
export async function summarizePatients(
  inputs: SummaryInput[],
  deps: {
    chat?: SummaryChat | null;
    concurrency?: number;
    timeoutMs?: number;
    cache?: Map<string, Promise<SummaryResult>>;
  } = {}
): Promise<Map<string, SummaryResult>> {
  const cache = deps.cache ?? new Map<string, Promise<SummaryResult>>();
  const limit = Math.max(1, deps.concurrency ?? SUMMARY_CONCURRENCY);
  const queue = [...inputs];
  const out = new Map<string, SummaryResult>();
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const input = next;
      let pending = cache.get(input.patientId);
      if (!pending) {
        pending = summarizePatient(input, deps);
        cache.set(input.patientId, pending);
      }
      out.set(input.patientId, await pending);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, queue.length || 1) }, worker));
  return out;
}

/** Put summaries on the report rows. Only `summary` and `summarySource` change; the tag never does. */
export function applySummaries(report: InvestigatorReport, summaries: Map<string, SummaryResult>): InvestigatorReport {
  return {
    ...report,
    patients: report.patients.map((row) => {
      const s = summaries.get(row.patientId);
      return s ? { ...row, summary: s.summary, summarySource: s.source } : row;
    }),
  };
}

/** The default model seam: the back-office OpenAI client, JSON response format. */
export function createSummaryChat(): SummaryChat | null {
  if (!process.env.OPENAI_API_KEY) return null;
  let client: ReturnType<typeof createOpenAIClient>;
  try {
    client = createOpenAIClient(INVESTIGATOR_SUMMARY_FEATURE);
  } catch {
    return null;
  }
  const effort = resolveLlmModel(INVESTIGATOR_SUMMARY_FEATURE).reasoningEffort;
  return async ({ system, user, patientId }) => {
    const result = await client.chat({
      feature: INVESTIGATOR_SUMMARY_FEATURE,
      usageContext: { patientId },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      response_format: { type: 'json_object' },
      maxTokens: SUMMARY_MAX_TOKENS,
      ...(effort ? { reasoningEffort: effort } : {}),
    });
    return result.message.content;
  };
}
