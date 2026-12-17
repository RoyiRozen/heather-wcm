/**
 * Live call hints, the pure rules (FEATURE_LIVE_CALL_HINTS, off by default).
 *
 * While Heather is on a call, the Patient summary card shows two things:
 *
 *   - hints: short, fixed-wording facts taken from what the call already
 *     records (identity confirmed, a topic covered, an alert raised, the call
 *     ending). No model is involved; the words come from the tables below.
 *   - gist: a one-line "right now" note plus up to three things the patient
 *     reported, written by a small model from the latest turns (runner.ts).
 *
 * Nothing here is stored. The hints live in memory for the length of the call
 * and the post-call summary takes over when it ends.
 */

export type CallHintChannel = 'voice' | 'web';

export type CallHintKind = 'identity' | 'topic' | 'alert' | 'status';

export interface CallHint {
  /** Stable per call, so a repeated fact updates its row instead of adding one. */
  key: string;
  kind: CallHintKind;
  text: string;
  at: string;
}

export interface CallGist {
  now: string;
  points: string[];
  updatedAt: string;
}

export interface LiveCallHintsView {
  patientId: string;
  sessionId: string;
  channel: CallHintChannel;
  startedAt: string;
  updatedAt: string;
  live: boolean;
  identityVerified: boolean;
  gist: CallGist | null;
  hints: CallHint[];
}

/** Oldest hints drop off past this; the card is a glance, not a log. */
export const MAX_HINTS = 12;
export const GIST_NOW_MAX_CHARS = 160;
export const GIST_POINT_MAX_CHARS = 110;
export const GIST_MAX_POINTS = 3;

const TOPIC_LABEL: Record<string, string> = {
  symptoms: 'Symptoms',
  weight: 'Weight',
  meds: 'Medications',
  appointments: 'Appointments',
  fluids_salt: 'Fluids and salt',
  education: 'Education',
};

/**
 * Tools that cover an agenda topic when they succeed. Mirrors
 * `applyToolCallTopicUpdate` in voice-stage-context.ts (kept separate so this
 * file stays free of repository imports).
 */
const TOOL_TOPIC: Record<string, string> = {
  log_symptom_report: 'symptoms',
  log_daily_weight: 'weight',
  log_weight: 'weight',
  log_medication_adherence: 'meds',
  record_followup_appointment_status: 'appointments',
  record_appointment_availability: 'appointments',
  create_scheduled_appointment: 'appointments',
  update_appointment: 'appointments',
};

const LEVEL_LABEL: Record<string, string> = {
  emergency: 'emergency',
  urgent: 'urgent',
  moderate: 'moderate',
};

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Not JSON: treated as empty.
    }
  }
  return {};
}

/** A tool result the handler itself marks as not having gone through. */
function resultFailed(result: Record<string, unknown>): boolean {
  return (
    Boolean(result.error) ||
    result.status === 'error' ||
    result.recorded === false ||
    result.needsConfirmation === true
  );
}

/**
 * The hint (if any) a finished tool call produces. `promptName` turns an
 * escalation prompt id into its display name.
 */
export function hintForToolComplete(
  functionName: string | undefined,
  rawArgs: unknown,
  rawResult: unknown,
  at: string,
  promptName: (promptType: string) => string | null = () => null
): CallHint | null {
  if (!functionName) return null;
  const args = asRecord(rawArgs);
  const result = asRecord(rawResult);
  if (resultFailed(result)) return null;

  if (functionName === 'mark_checklist_topic') {
    const topic = typeof args.topic === 'string' ? args.topic : '';
    const label = TOPIC_LABEL[topic];
    if (!label) return null;
    const status = typeof args.status === 'string' ? args.status : 'covered';
    if (status === 'patient_stable') {
      return { key: 'topic:symptoms', kind: 'topic', text: 'Patient reports no new symptoms', at };
    }
    if (status === 'skipped') return { key: `topic:${topic}`, kind: 'topic', text: `${label} skipped`, at };
    if (status === 'not_applicable') return null;
    return { key: `topic:${topic}`, kind: 'topic', text: `${label} covered`, at };
  }

  if (functionName === 'create_escalation') {
    const promptType = typeof args.promptType === 'string' ? args.promptType : '';
    const name = (promptType && promptName(promptType)) || 'care team';
    const level = typeof args.level === 'string' ? LEVEL_LABEL[args.level] : undefined;
    return {
      key: `alert:${promptType || 'general'}`,
      kind: 'alert',
      text: level ? `Alert raised: ${name} (${level})` : `Alert raised: ${name}`,
      at,
    };
  }

  const topic = TOOL_TOPIC[functionName];
  if (topic) return { key: `topic:${topic}`, kind: 'topic', text: `${TOPIC_LABEL[topic]} covered`, at };
  return null;
}

/** Add or replace a hint by key, newest last, capped at MAX_HINTS. */
export function upsertHint(hints: CallHint[], hint: CallHint): CallHint[] {
  const next = hints.filter((h) => h.key !== hint.key);
  next.push(hint);
  return next.length > MAX_HINTS ? next.slice(next.length - MAX_HINTS) : next;
}

/** UI copy rule: no em dashes. Also collapses whitespace and caps length. */
function cleanLine(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const text = value
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[,.;:\s]+$/, '')}…`;
}

/** Parse the model's JSON into a gist, or null when there is nothing usable. */
export function parseGist(raw: string | null | undefined, at: string): CallGist | null {
  if (!raw) return null;
  let payload: Record<string, unknown>;
  try {
    const match = raw.match(/\{[\s\S]*\}/);
    payload = asRecord(JSON.parse(match ? match[0] : raw));
  } catch {
    return null;
  }
  const now = cleanLine(payload.now, GIST_NOW_MAX_CHARS);
  const points = (Array.isArray(payload.points) ? payload.points : [])
    .map((p) => cleanLine(p, GIST_POINT_MAX_CHARS))
    .filter(Boolean)
    .slice(0, GIST_MAX_POINTS);
  if (!now && points.length === 0) return null;
  return { now, points, updatedAt: at };
}

export interface GistTurn {
  role: 'patient' | 'heather';
  text: string;
}

export const GIST_SYSTEM_PROMPT = `You write live notes for a nurse who is watching a check-in call between Heather (an AI care assistant) and a patient.
Return JSON only: {"now": string, "points": string[]}.
- "now": one short sentence, at most 20 words, on what is happening in the call right now (for example "Heather is going over the evening medicines.").
- "points": at most 3 things the patient has said on this call that a nurse should notice, newest first, each at most 14 words. Keep a point from the previous note unless the patient has since corrected it. Return [] when nothing notable has been said.
- Use only what was said. Never add advice, diagnoses, or numbers nobody said.
- If identityVerified is false, call the speaker "the person on the phone", not "the patient".
- Plain words. No em dashes.`;

/** The user message for the gist model. Pure so tests can pin it. */
export function buildGistInput(params: {
  turns: GistTurn[];
  previous: CallGist | null;
  identityVerified: boolean;
  hints: CallHint[];
}): string {
  return JSON.stringify({
    identityVerified: params.identityVerified,
    previousNote: params.previous ? { now: params.previous.now, points: params.previous.points } : null,
    recordedSoFar: params.hints.map((h) => h.text),
    latestTurns: params.turns.map((t) => ({
      speaker: t.role,
      text: t.text.length > 400 ? `${t.text.slice(0, 397)}...` : t.text,
    })),
  });
}
