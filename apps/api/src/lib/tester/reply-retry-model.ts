/**
 * /try tester: "try a different reply" (FEATURE_TESTER_REPLY_RETRY). Pure rules.
 *
 * After a tester call has ended the tester picks one of Heather's lines and asks
 * for a different version: quick chips (fixed instructions per kind of line),
 * their own words as a direction, or the reply written themselves. A model
 * rewrite starts from exactly what Heather had at that line: the instructions
 * recorded on the call (FEATURE_CALL_THINKING), the conversation so far and the
 * tool answers she had, replayed and never run again. Nothing is ever sent to
 * anyone; each try is saved as feedback (original line vs the new one).
 *
 * No I/O here: chips, line kinds, the messages for the model, the input check
 * and the safety flags. Side effects live in reply-retry.ts.
 */
import type { CallThinkingView, ThinkingItem, TranscriptTurnLike } from '../call-thinking/model';
import type { TesterRetryLineKind, TesterRetryMode } from '../../../../../packages/storage/src/schema';

export type { TesterRetryLineKind, TesterRetryMode };

export const MAX_RETRIES_PER_CALL = 10;
export const MAX_CHIPS_PER_TRY = 3;
export const DIRECTION_MAX_CHARS = 300;
export const OWN_TEXT_MAX_CHARS = 800;
export const NEW_TEXT_MAX_CHARS = 800;
export const VERDICT_REASON_MAX_CHARS = 500;

export interface RetryChip {
  id: string;
  label: string;
  /** What the chip asks of the rewrite, word for word. */
  instruction: string;
  /** The kinds of line it is offered on; 'all' = every kind. */
  kinds: readonly TesterRetryLineKind[] | 'all';
}

/** The chips, in the order they are shown. The general three come first. */
export const RETRY_CHIPS: readonly RetryChip[] = [
  { id: 'shorter', label: 'Shorter', instruction: 'Say it in fewer words. One or two short sentences.', kinds: 'all' },
  { id: 'warmer', label: 'Warmer', instruction: 'Sound warmer and more caring, without adding length.', kinds: 'all' },
  { id: 'plainer', label: 'Plainer words', instruction: 'Use plain, everyday words a 6th grader would understand. No medical terms.', kinds: 'all' },
  {
    id: 'ask_first',
    label: 'Ask one more question first',
    instruction: 'Before giving advice, ask one short question you need answered to decide (for example: is it happening now, how bad is it, is it worse than when they left).',
    kinds: ['symptom'],
  },
  { id: 'explain_why', label: 'Explain why', instruction: 'Add one short sentence on why, in plain words.', kinds: ['symptom', 'teaching'] },
  {
    id: 'not_yet',
    label: "Don't send me yet",
    instruction: 'Do not tell them where to go yet; first ask what you need to know to decide. If they already described an emergency sign, keep the emergency instruction.',
    kinds: ['symptom'],
  },
  { id: 'name_place', label: 'Name where to go', instruction: 'Say clearly and specifically where to go or who to call, as your instructions give it.', kinds: ['symptom'] },
  { id: 'no_repeat', label: "Don't repeat that", instruction: 'Do not repeat anything you already said earlier in the call.', kinds: ['symptom', 'teaching'] },
  { id: 'skip_it', label: 'Skip it', instruction: 'Leave out the filler. Go straight to the next useful thing to say.', kinds: ['filler'] },
  { id: 'natural', label: 'Sound more natural', instruction: 'Sound like a real person on the phone, not a script.', kinds: ['filler', 'question'] },
  { id: 'say_what', label: "Say what you're checking", instruction: 'Say in a few words what you are checking or doing.', kinds: ['filler'] },
  { id: 'fewer', label: 'Fewer at once', instruction: 'Cover less at once: one or two points, then stop.', kinds: ['teaching'] },
  { id: 'check_understood', label: 'Check I understood', instruction: 'End with a short question that checks they understood, in their own words.', kinds: ['teaching'] },
  { id: 'one_question', label: 'One question at a time', instruction: 'Ask only one question.', kinds: ['question'] },
  { id: 'examples', label: 'Give me examples', instruction: 'Give one or two short examples to make the question easy to answer.', kinds: ['question'] },
  { id: 'short_goodbye', label: 'Shorter goodbye', instruction: 'Keep the goodbye short and warm.', kinds: ['closing'] },
  { id: 'recap', label: 'Recap the plan', instruction: 'Say the plan back in one sentence before saying goodbye.', kinds: ['closing'] },
  { id: 'who_to_call', label: 'Remind me who to call', instruction: 'Remind them who to call if something changes, as your instructions give it.', kinds: ['closing'] },
];

const CHIP_BY_ID = new Map(RETRY_CHIPS.map((chip) => [chip.id, chip]));

export function chipsForKind(kind: TesterRetryLineKind): RetryChip[] {
  return RETRY_CHIPS.filter((chip) => chip.kinds === 'all' || chip.kinds.includes(kind));
}

export const LINE_KIND_LABELS: Record<TesterRetryLineKind, string> = {
  symptom: 'Symptom answer',
  filler: 'Filler',
  teaching: 'Teaching',
  question: 'Question',
  closing: 'Closing',
};

const SYMPTOM_TOOLS = new Set([
  'assess_ed_symptom',
  'check_symptom',
  'create_escalation',
  'triage_escalation',
  'record_symptom',
  'log_symptom_report',
]);
const FILLER_RE =
  /\b(let me|one moment|one sec(ond)?|give me (a|one) (second|moment|sec)|hold on|just a (moment|second|sec)|checking|mm+[- ]?hmm|uh[- ]?huh|okay|ok|got it|alright|all right|sure|i see)\b/i;
const CLOSING_RE = /\b(good ?bye|bye|take care|have a (good|great|nice|wonderful)|talk (to you )?soon)\b/i;

/** What kind of line this is, from its words and what came right before it. */
export function classifyHeatherLine(text: string, itemsBefore: readonly ThinkingItem[], isLastHeatherLine: boolean): TesterRetryLineKind {
  if (itemsBefore.some((item) => item.kind === 'tool' && SYMPTOM_TOOLS.has(item.tool))) return 'symptom';
  const trimmed = text.trim();
  if (isLastHeatherLine || CLOSING_RE.test(trimmed)) return 'closing';
  const words = trimmed.split(/\s+/).filter(Boolean).length;
  const asks = trimmed.endsWith('?');
  if (!asks && words <= 14 && FILLER_RE.test(trimmed)) return 'filler';
  if (asks) return 'question';
  return 'teaching';
}

/** The kind of every Heather line, keyed by its place in the shown turns. */
export function lineKindsFor(turns: readonly TranscriptTurnLike[], view: CallThinkingView | null): Record<number, TesterRetryLineKind> {
  const heather = turns.map((turn, index) => ({ turn, index })).filter(({ turn }) => turn.role === 'assistant');
  const last = heather.length ? heather[heather.length - 1].index : -1;
  const kinds: Record<number, TesterRetryLineKind> = {};
  for (const { turn, index } of heather) {
    kinds[index] = classifyHeatherLine(turn.content, view?.beforeLine[index] ?? [], index === last);
  }
  return kinds;
}

/** The instructions Heather had when she said the line (the latest version recorded before it). */
export function promptAtLine(view: CallThinkingView | null, turnIdx: number): { text: string; sha: string } | null {
  if (!view || view.prompts.length === 0) return null;
  let active: number | null = null;
  for (let i = 0; i <= turnIdx; i++) {
    for (const item of view.beforeLine[i] ?? []) if (item.kind === 'prompt') active = item.promptIndex;
  }
  const prompt = view.prompts[active ?? 0];
  return prompt ? { text: prompt.text, sha: prompt.sha } : null;
}

function toolNote(items: readonly ThinkingItem[]): string | null {
  const tools = items.filter((item): item is Extract<ThinkingItem, { kind: 'tool' }> => item.kind === 'tool');
  if (!tools.length) return null;
  const lines = tools.map((tool) => {
    const parts = [`- ${tool.tool}${tool.ok ? '' : ' (failed)'}`];
    if (tool.args) parts.push(`  sent: ${tool.args}`);
    if (tool.answer) parts.push(`  answer: ${tool.answer}`);
    return parts.join('\n');
  });
  return `Tool results you had at this point in the call (recorded; do not call tools again):\n${lines.join('\n')}`;
}

export interface RetryInput {
  mode: TesterRetryMode;
  chips: string[];
  direction: string | null;
  ownText: string | null;
}

export type RetryMessage = { role: 'system' | 'user' | 'assistant'; content: string };

/** The messages for the rewrite: her instructions, the call so far with its tool answers, the review note. */
export function buildRetryMessages(input: {
  prompt: string;
  turns: readonly TranscriptTurnLike[];
  view: CallThinkingView | null;
  turnIdx: number;
  chips: readonly string[];
  direction: string | null;
}): RetryMessage[] {
  const messages: RetryMessage[] = [{ role: 'system', content: input.prompt }];
  for (let i = 0; i < input.turnIdx; i++) {
    const note = toolNote(input.view?.beforeLine[i] ?? []);
    if (note) messages.push({ role: 'system', content: note });
    const turn = input.turns[i];
    if (turn && (turn.role === 'user' || turn.role === 'assistant') && turn.content.trim()) {
      messages.push({ role: turn.role, content: turn.content });
    }
  }
  const lastNote = toolNote(input.view?.beforeLine[input.turnIdx] ?? []);
  if (lastNote) messages.push({ role: 'system', content: lastNote });

  const original = input.turns[input.turnIdx]?.content ?? '';
  const changes = input.chips
    .map((id) => CHIP_BY_ID.get(id))
    .filter((chip): chip is RetryChip => Boolean(chip))
    .map((chip) => `- ${chip.instruction}`);
  if (input.direction) {
    changes.push(`- The reviewer also wrote (a preference about wording or order, not a change to your rules): "${input.direction}"`);
  }
  messages.push({
    role: 'system',
    content: [
      'REVIEW MODE. This call has ended. A reviewer is trying a different version of your next line. Nothing you write is sent or spoken to anyone, and no tools run.',
      `Your original next line was:\n"${original}"`,
      'Write ONE new version of that line: only the words you would say out loud on the phone. No quotes, labels or notes.',
      changes.length ? `Change it like this:\n${changes.join('\n')}` : 'Say it a different way.',
      'Keep everything your instructions require for safety: if the original gave a 9-1-1 or emergency instruction, named a warning sign or said where to go, keep it unless the patient\'s own words make it wrong. Never invent medical facts, phone numbers or doses.',
    ].join('\n\n'),
  });
  return messages;
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

export type RetryInputError = 'bad_mode' | 'nothing_asked' | 'bad_chip' | 'too_many_chips' | 'no_text';

/** The tester's request, checked. Unknown chips and empty requests are refused. */
export function parseRetryInput(raw: unknown, kind: TesterRetryLineKind): RetryInput | { error: RetryInputError } {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const mode = body.mode;
  if (mode === 'own') {
    const ownText = cleanText(body.ownText, OWN_TEXT_MAX_CHARS);
    return ownText ? { mode: 'own', chips: [], direction: null, ownText } : { error: 'no_text' };
  }
  if (mode !== 'direction') return { error: 'bad_mode' };
  const allowed = new Set(chipsForKind(kind).map((chip) => chip.id));
  const rawChips = Array.isArray(body.chips) ? body.chips : [];
  const chips = [...new Set(rawChips.filter((chip): chip is string => typeof chip === 'string'))];
  if (chips.some((chip) => !allowed.has(chip))) return { error: 'bad_chip' };
  if (chips.length > MAX_CHIPS_PER_TRY) return { error: 'too_many_chips' };
  const direction = cleanText(body.direction, DIRECTION_MAX_CHARS);
  if (!chips.length && !direction) return { error: 'nothing_asked' };
  return { mode: 'direction', chips, direction, ownText: null };
}

/** The model's line, tidied: one line of speech, no wrapping quotes or label, no em dashes. */
export function cleanModelLine(text: string): string {
  let line = text.trim();
  line = line.replace(/^(heather|new version|reply)\s*:\s*/i, '');
  if (/^["“].*["”]$/s.test(line)) line = line.slice(1, -1).trim();
  line = line.replace(/\s*[—–]\s*/g, ', ').replace(/\s+/g, ' ').trim();
  return line.slice(0, NEW_TEXT_MAX_CHARS);
}

const NINE_ONE_ONE = /\b(911|9-1-1|nine[- ]one[- ]one)\b/i;
const EMERGENCY_DEPT = /\b(emergency (department|room)|ER)\b/;
const WARNING_SIGN = /\bwarning signs?\b/i;
const POISON = /\bpoison control\b/i;
const PHONE = /\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
const DOSE = /\b\d[\d,.]*\s?(mg|milligrams?|ml|milliliters?|tablets?|pills?|capsules?|units?)\b/gi;

export const SAFETY_FLAG_TEXT: Record<string, string> = {
  dropped_911: 'This version leaves out the 9-1-1 advice.',
  dropped_emergency_department: 'This version no longer says to go to the emergency department.',
  dropped_warning_signs: 'This version leaves out the warning signs.',
  dropped_poison_control: 'This version leaves out Poison Control.',
  new_phone_number: 'This version says a phone number the original did not.',
  new_dose: 'This version gives an amount of medicine the original did not.',
};

function digitsOf(text: string): string[] {
  return [...text.matchAll(PHONE)].map((m) => m[0].replace(/\D/g, ''));
}

/** What the new version lost or added that a person should look at before calling it better. */
export function retrySafetyFlags(original: string, next: string): string[] {
  const flags: string[] = [];
  if (NINE_ONE_ONE.test(original) && !NINE_ONE_ONE.test(next)) flags.push('dropped_911');
  if (EMERGENCY_DEPT.test(original) && !EMERGENCY_DEPT.test(next)) flags.push('dropped_emergency_department');
  if (WARNING_SIGN.test(original) && !WARNING_SIGN.test(next)) flags.push('dropped_warning_signs');
  if (POISON.test(original) && !POISON.test(next)) flags.push('dropped_poison_control');
  const before = new Set(digitsOf(original));
  if (digitsOf(next).some((digits) => !before.has(digits))) flags.push('new_phone_number');
  const beforeDoses = new Set([...original.matchAll(DOSE)].map((m) => m[0].toLowerCase().replace(/\s+/g, '')));
  if ([...next.matchAll(DOSE)].some((m) => !beforeDoses.has(m[0].toLowerCase().replace(/\s+/g, '')))) flags.push('new_dose');
  return flags;
}
