/**
 * Patient summary: the model's JSON → ModelSummary. Tolerant of a code fence
 * and of missing arrays; strict about types (a wrong field drops that item,
 * never the summary). Over-long sections are kept as returned: verify.ts
 * flags `structure`, so a reviewer sees what the model did. Pure.
 */
import { z } from 'zod';
import { TODO_KINDS, type ModelSummary, type TodoKind } from './types';

const Turns = z.array(z.number().int()).catch([]);
const Refs = z.array(z.string()).catch([]);

const Talked = z.object({ text: z.string(), turns: Turns }).passthrough();
const Todo = z.object({ text: z.string(), kind: z.string().catch('other'), turns: Turns, refs: Refs }).passthrough();
const Watch = z.object({ text: z.string(), turns: Turns, refs: Refs }).passthrough();

function items<T>(schema: z.ZodType<T>, raw: unknown): T[] {
  if (!Array.isArray(raw)) return [];
  const out: T[] = [];
  for (const entry of raw) {
    const parsed = schema.safeParse(entry);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

function stripFence(text: string): string {
  const trimmed = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fence ? fence[1] : trimmed;
}

/** null = not JSON, or no usable item in any section. */
export function parseModelSummary(content: string | null | undefined): ModelSummary | null {
  if (!content || !content.trim()) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(stripFence(content));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const talkedAbout = items(Talked, obj.talkedAbout).map((i) => ({ text: i.text.trim(), turns: uniq(i.turns) }));
  const toDo = items(Todo, obj.toDo).map((i) => ({
    text: i.text.trim(),
    kind: ((TODO_KINDS as readonly string[]).includes(i.kind) ? i.kind : 'other') as TodoKind,
    turns: uniq(i.turns),
    refs: uniq(i.refs.map((r) => r.trim())),
  }));
  const watchFor = items(Watch, obj.watchFor).map((i) => ({ text: i.text.trim(), turns: uniq(i.turns), refs: uniq(i.refs.map((r) => r.trim())) }));
  const summary = {
    talkedAbout: talkedAbout.filter((i) => i.text),
    toDo: toDo.filter((i) => i.text),
    watchFor: watchFor.filter((i) => i.text),
  };
  if (summary.talkedAbout.length + summary.toDo.length + summary.watchFor.length === 0) return null;
  return summary;
}

function uniq<T>(values: T[]): T[] {
  return [...new Set(values)];
}
