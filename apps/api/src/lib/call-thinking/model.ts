/**
 * What steered Heather on a call (FEATURE_CALL_THINKING): the pure part.
 *
 * The voice model does not expose its reasoning, so "what she had in mind"
 * before a line is what actually steered it, as recorded:
 *   - the prompt she was working from, and what changed in it (stage moves,
 *     identity confirmed, a safety directive added, a check's next question),
 *   - each tool she ran and the answer it gave her,
 *   - each nudge the system gave her (stalled reply, dead air, a reconnect).
 * Nothing here is written by a model. Every item maps to a stored row.
 *
 * This file turns stored rows into the view the transcript shows: items
 * grouped before the Heather line they led to, with each prompt change as a
 * line diff against the prompt before it.
 */

import { createHash } from 'crypto';

export type CallThinkingKind = 'prompt' | 'tool' | 'nudge' | 'event' | 'said';

/** A stored row, as the view needs it (a subset of CallThinkingEventRow). */
export interface CallThinkingRowLike {
  seq: number;
  at: Date | string;
  kind: string;
  trigger: string | null;
  promptSha: string | null;
  body: string | null;
  detail: unknown;
}

export interface TranscriptTurnLike {
  role: string;
  content: string;
}

export interface ThinkingPrompt {
  index: number;
  sha: string;
  trigger: string;
  label: string;
  at: string;
  text: string;
  lines: number;
}

export type ThinkingItem =
  | {
      kind: 'prompt';
      at: string;
      trigger: string;
      label: string;
      promptIndex: number;
      first: boolean;
      added: string[];
      removed: string[];
      addedCount: number;
      removedCount: number;
    }
  | { kind: 'tool'; at: string; tool: string; label: string; ok: boolean; args: string | null; answer: string | null }
  | { kind: 'nudge'; at: string; trigger: string; label: string; text: string | null }
  | { kind: 'event'; at: string; trigger: string; label: string };

export interface CallThinkingView {
  prompts: ThinkingPrompt[];
  /** Keyed by the index of the Heather line in the transcript's non-system turns. */
  beforeLine: Record<number, ThinkingItem[]>;
  /** Moments after her last line (wrap-up, the call ending). */
  afterLastLine: ThinkingItem[];
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const PROMPT_TRIGGER_LABELS: Record<string, string> = {
  opening: 'Starting prompt: the call opened',
  session_enrichment: 'Full prompt loaded: chart, protocol and today’s plan',
  identity_verified: 'Identity confirmed: the full chart is unlocked',
  identity_failed: 'Identity not confirmed',
  in_call_text: 'Texting the patient became available',
  voice_noise_guard: 'Noise guard switched on',
  triage_in_ed_rule: 'In-ED triage rule added',
  triage_decision_live: 'Triage decision rules added',
  symptom_check_started: 'Symptom check started',
  symptom_check_nudge: 'Symptom check: next question',
  listener_escalation_detected: 'Safety listener heard a warning sign',
  late_listener_resolution: 'Safety listener finished checking',
  listener_state_changed: 'Safety listener updated',
  caller_first_no_input_fallback: 'Patient was silent at the start, so she speaks first',
  ed_disposition_lock: 'Where-to-go answer locked in',
  escalation_tool_complete: 'Alert raised',
  escalation_acknowledged: 'Alert acknowledged to the patient',
  emergency_instruction_settled: 'Emergency instruction settled',
  tool_follow_up_spoken: 'Follow-up said; that instruction removed',
  ed_opening_redelivery: 'Told to repeat the opening',
  ed_stalled_turn_nudge: 'Conversation stalled: told to move on',
  stalled_response_retry: 'Reply stalled: told to try again',
  assistant_tool_call: 'Updated after a tool answer',
  dev_mode_toggle: 'Developer mode changed',
};

const NUDGE_LABELS: Record<string, string> = {
  initial_greeting: 'Asked to greet the patient',
  call_length_cap_goodbye: 'Call is near its time limit: say goodbye',
  carrier_screening_announce: 'Call screening answered: say who is calling',
  stream_resume: 'Phone line came back: pick up where you left off',
  openai_reconnect_resume: 'Voice connection came back: pick up where you left off',
  openai_reconnected_resume: 'Voice connection came back: carry on',
  discharge_photo_notice: 'Patient’s discharge photos were read: tell them',
  ed_stalled_turn_nudge: 'Conversation stalled: move on',
  function_result_speech_retry: 'A tool answer was not spoken: say it',
};

const EVENT_LABELS: Record<string, string> = {
  identity_verified: 'Patient confirmed their identity',
  identity_failed: 'Identity check failed',
  emergency_instruction_settled: 'Patient answered the emergency instruction',
  conversation_ended: 'Heather ended the call',
};

const TOOL_LABELS: Record<string, string> = {
  verify_patient_identity: 'Checked identity',
  assess_ed_symptom: 'Checked a symptom',
  check_symptom: 'Checked a symptom',
  create_escalation: 'Raised an alert',
  triage_escalation: 'Checked whether to raise an alert',
  record_symptom: 'Logged a symptom',
  log_daily_weight: 'Logged a weight',
  lookup_medicine: 'Looked up a medicine',
  query_patient_education: 'Looked up teaching material',
  record_teach_back: 'Scored a teach-back answer',
  set_next_call_time: 'Set the next call time',
  end_conversation: 'Asked to end the call',
  send_text_message: 'Texted the patient',
  record_followup_appointment_status: 'Recorded a follow-up appointment',
  record_contact_preferences: 'Recorded contact preferences',
};

/** Tools whose arguments are never stored (their text goes to the patient or is private). */
export const UNSTORED_ARGUMENT_TOOLS: ReadonlySet<string> = new Set(['send_text_message']);

function humanize(code: string): string {
  const words = code.replace(/[_:.-]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Update';
}

export function promptTriggerLabel(trigger: string): string {
  if (PROMPT_TRIGGER_LABELS[trigger]) return PROMPT_TRIGGER_LABELS[trigger];
  if (trigger.startsWith('discharge_photo')) return 'Discharge photos update';
  return humanize(trigger);
}

export function nudgeLabel(reason: string): string {
  if (NUDGE_LABELS[reason]) return NUDGE_LABELS[reason];
  if (reason.startsWith('post_tool_dead_air')) return 'Silence after a tool answer: say something';
  if (reason.startsWith('retry_after_empty_transcript')) return 'Patient’s words were not caught: ask again';
  return humanize(reason);
}

export function eventLabel(trigger: string): string {
  return EVENT_LABELS[trigger] ?? humanize(trigger);
}

export function toolLabel(tool: string): string {
  return TOOL_LABELS[tool] ?? humanize(tool);
}

/** Should a response request be recorded as a nudge? Tool answers are shown as tools already. */
export function isRecordedNudgeReason(reason: string): boolean {
  return !/^function_result:/.test(reason) && !/^server_vad_auto/.test(reason);
}

export function capText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** A compact, capped JSON string for a tool's arguments or answer. */
export function compactJson(value: unknown, max = 600): string | null {
  if (value === undefined || value === null) return null;
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text ? capText(text, max) : null;
  } catch {
    return null;
  }
}

const MAX_DIFF_LINES = 3000;
const MAX_SHOWN_LINES = 60;

/**
 * Lines added and removed between two prompts (longest common subsequence on
 * lines; blank lines ignored). Very long prompts fall back to a set difference.
 */
export function diffPromptLines(previous: string, next: string): { added: string[]; removed: string[] } {
  const a = previous.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim());
  const b = next.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim());
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) {
    const inA = new Set(a);
    const inB = new Set(b);
    return { added: b.filter((l) => !inA.has(l)), removed: a.filter((l) => !inB.has(l)) };
  }
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const table = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        a[i] === b[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const added: string[] = [];
  const removed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      removed.push(a[i]);
      i += 1;
    } else {
      added.push(b[j]);
      j += 1;
    }
  }
  while (i < n) removed.push(a[i++]);
  while (j < m) added.push(b[j++]);
  return { added, removed };
}

function iso(at: Date | string): string {
  const d = at instanceof Date ? at : new Date(at);
  return Number.isNaN(d.getTime()) ? String(at) : d.toISOString();
}

function detailOf(row: CallThinkingRowLike): Record<string, unknown> {
  return row.detail && typeof row.detail === 'object' ? (row.detail as Record<string, unknown>) : {};
}

/**
 * Build the transcript view. `turns` must be the transcript's non-system turns,
 * in the order the transcript shows them; `beforeLine` keys index into it.
 * Each "said" marker (sha256 of a Heather line) is matched to the next Heather
 * turn with the same text; if none matches, to the next Heather turn in order.
 */
export function buildCallThinkingView(
  rows: readonly CallThinkingRowLike[],
  turns: readonly TranscriptTurnLike[]
): CallThinkingView {
  const ordered = [...rows].sort((x, y) => x.seq - y.seq);
  const textBySha = new Map<string, string>();
  for (const row of ordered) {
    if (row.kind === 'prompt' && row.promptSha && row.body && !textBySha.has(row.promptSha)) {
      textBySha.set(row.promptSha, row.body);
    }
  }

  const heatherTurns: { index: number; sha: string }[] = [];
  turns.forEach((turn, index) => {
    if (turn.role === 'assistant') heatherTurns.push({ index, sha: sha256((turn.content ?? '').trim()) });
  });

  const prompts: ThinkingPrompt[] = [];
  const beforeLine: Record<number, ThinkingItem[]> = {};
  let pending: ThinkingItem[] = [];
  let cursor = 0;
  let currentSha: string | null = null;
  let currentText: string | null = null;

  for (const row of ordered) {
    const at = iso(row.at);
    const trigger = row.trigger ?? '';
    const detail = detailOf(row);
    if (row.kind === 'prompt') {
      if (!row.promptSha || row.promptSha === currentSha) continue;
      const text = textBySha.get(row.promptSha);
      if (text === undefined) continue;
      const index = prompts.length;
      prompts.push({
        index,
        sha: row.promptSha,
        trigger,
        label: promptTriggerLabel(trigger),
        at,
        text,
        lines: text.split('\n').length,
      });
      const diff = currentText === null ? { added: [], removed: [] } : diffPromptLines(currentText, text);
      pending.push({
        kind: 'prompt',
        at,
        trigger,
        label: promptTriggerLabel(trigger),
        promptIndex: index,
        first: currentText === null,
        added: diff.added.slice(0, MAX_SHOWN_LINES),
        removed: diff.removed.slice(0, MAX_SHOWN_LINES),
        addedCount: diff.added.length,
        removedCount: diff.removed.length,
      });
      currentSha = row.promptSha;
      currentText = text;
    } else if (row.kind === 'tool') {
      const tool = typeof detail.tool === 'string' ? detail.tool : trigger;
      pending.push({
        kind: 'tool',
        at,
        tool,
        label: toolLabel(tool),
        ok: detail.ok !== false,
        args: typeof detail.args === 'string' ? detail.args : null,
        answer: typeof detail.answer === 'string' ? detail.answer : null,
      });
    } else if (row.kind === 'nudge') {
      pending.push({ kind: 'nudge', at, trigger, label: nudgeLabel(trigger), text: row.body });
    } else if (row.kind === 'event') {
      pending.push({ kind: 'event', at, trigger, label: eventLabel(trigger) });
    } else if (row.kind === 'said') {
      const sha = typeof detail.sha === 'string' ? detail.sha : null;
      let match = sha ? heatherTurns.findIndex((t, k) => k >= cursor && t.sha === sha) : -1;
      if (match === -1 && cursor < heatherTurns.length) match = cursor;
      if (match === -1) continue;
      const lineIndex = heatherTurns[match].index;
      if (pending.length) beforeLine[lineIndex] = [...(beforeLine[lineIndex] ?? []), ...pending];
      pending = [];
      cursor = match + 1;
    }
  }

  return { prompts, beforeLine, afterLastLine: pending };
}
