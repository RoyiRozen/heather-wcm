/**
 * Patient summary: one draft from one conversation (pure apart from the
 * injected model call). Model → parse → render → verify; when a check the
 * model can fix fails (or the grade is above target), ONE retry with fixed
 * feedback, and the better of the two is kept. Nothing free-form is ever made
 * up when the model fails: the result is `failed`, and nothing is sent.
 */
import { parseModelSummary } from './parse';
import { retryUserMessage, summarySystemPrompt, summaryUserPrompt } from './prompt';
import { renderSummary, type RenderedSummary } from './render';
import { verifySummary } from './verify';
import {
  RETRY_CODES,
  SUMMARY_LIMITS,
  type CheckCode,
  type ModelSummary,
  type SummaryInputs,
  type SummaryMode,
  type TodoTrackerItem,
  type VerifyResult,
} from './types';

export interface SummaryChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** The model port: messages in, JSON text out. Throws on a model failure or timeout. */
export type SummaryChat = (messages: SummaryChatMessage[]) => Promise<{ content: string | null; model: string }>;

export type DraftOutcome =
  | {
      kind: 'drafted';
      summary: ModelSummary;
      rendered: RenderedSummary;
      verify: VerifyResult;
      model: string | null;
      modelCalls: number;
    }
  | { kind: 'failed'; code: 'model' | 'parse'; modelCalls: number };

interface Attempt {
  content: string;
  summary: ModelSummary;
  rendered: RenderedSummary;
  verify: VerifyResult;
}

function evaluate(content: string | null, inputs: SummaryInputs): Attempt | null {
  const summary = parseModelSummary(content);
  if (!summary) return null;
  const rendered = renderSummary(summary, inputs);
  const verify = verifySummary(summary, inputs, rendered);
  return { content: content ?? '', summary, rendered, verify };
}

function needsRetry(v: VerifyResult): boolean {
  if (v.codes.some((c) => RETRY_CODES.includes(c))) return true;
  return v.readingGrade !== null && v.readingGrade > SUMMARY_LIMITS.gradeTarget;
}

/** Codes that count against an attempt (red_flag_present is a fact about the call, not the draft). */
function badness(v: VerifyResult): number {
  return v.codes.filter((c) => c !== 'red_flag_present').length;
}

export async function draftPatientSummary(inputs: SummaryInputs, chat: SummaryChat): Promise<DraftOutcome> {
  const messages: SummaryChatMessage[] = [
    { role: 'system', content: summarySystemPrompt() },
    { role: 'user', content: summaryUserPrompt(inputs) },
  ];
  let modelCalls = 0;
  let model: string | null = null;

  const call = async (msgs: SummaryChatMessage[]): Promise<string | null | undefined> => {
    modelCalls += 1;
    try {
      const res = await chat(msgs);
      model = res.model;
      return res.content;
    } catch {
      return undefined; // a model failure (not a bad reply)
    }
  };

  const firstContent = await call(messages);
  if (firstContent === undefined) return { kind: 'failed', code: 'model', modelCalls };
  let first = evaluate(firstContent, inputs);

  if (!first) {
    // One retry for an unusable reply.
    const again = await call([
      ...messages,
      { role: 'assistant', content: firstContent ?? '' },
      { role: 'user', content: 'That was not valid JSON in the shape asked for. Return the JSON only.' },
    ]);
    if (again === undefined) return { kind: 'failed', code: 'model', modelCalls };
    first = evaluate(again, inputs);
    if (!first) return { kind: 'failed', code: 'parse', modelCalls };
    return { kind: 'drafted', summary: first.summary, rendered: first.rendered, verify: first.verify, model, modelCalls };
  }

  let best = first;
  if (needsRetry(first.verify)) {
    const retryContent = await call([
      ...messages,
      { role: 'assistant', content: first.content },
      { role: 'user', content: retryUserMessage(first.verify.codes, first.verify.readingGrade) },
    ]);
    const second = retryContent === undefined ? null : evaluate(retryContent, inputs);
    if (second && badness(second.verify) <= badness(first.verify)) best = second;
  }
  return { kind: 'drafted', summary: best.summary, rendered: best.rendered, verify: best.verify, model, modelCalls };
}

/** Auto mode sends only a draft with no check code at all; everything else is reviewed. */
export function draftStatusFor(mode: SummaryMode, codes: readonly CheckCode[]): 'needs_review' | 'ready' {
  return mode === 'auto' && codes.length === 0 ? 'ready' : 'needs_review';
}

/** The turns and facts the items cite (stored with the draft for the reviewer). */
export function citedEvidence(summary: ModelSummary, inputs: SummaryInputs): {
  turns: Array<{ n: number; role: 'patient' | 'heather'; text: string }>;
  facts: Array<{ id: string; text: string }>;
  medicineNames: string[];
} {
  const items = [...summary.talkedAbout.map((i) => ({ turns: i.turns, refs: [] as string[] })), ...summary.toDo, ...summary.watchFor];
  const turnNs = new Set(items.flatMap((i) => i.turns));
  const refIds = new Set(items.flatMap((i) => i.refs));
  for (const f of inputs.facts) if (f.kind === 'escalation' || f.kind === 'check') refIds.add(f.id);
  return {
    turns: inputs.turns.filter((t) => turnNs.has(t.n)).map((t) => ({ n: t.n, role: t.role, text: t.text })),
    facts: inputs.facts.filter((f) => refIds.has(f.id)).map((f) => ({ id: f.id, text: f.text })),
    medicineNames: [...inputs.medicineNames],
  };
}

/** The to-dos with the fact ids they point at, for the follow-through report. */
export function todoTrackerItems(summary: ModelSummary, inputs: SummaryInputs): TodoTrackerItem[] {
  const ids = new Set(inputs.facts.map((f) => f.id));
  return summary.toDo.map((t) => ({ kind: t.kind, refs: t.refs.filter((r) => ids.has(r) && /^(fu|med):/.test(r)) }));
}
