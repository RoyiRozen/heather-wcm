/**
 * Clinical Studio review screen logic (CS3) — pure, storage-free.
 *
 * The routes assemble payloads and persist; everything decidable without a
 * database lives here so the review behaviors (autosave sanitizing, finish
 * validation, actual-tier autofill, turn extraction) are unit-testable.
 */
import {
  CLINICAL_LABEL_SPLITS,
  TURN_ANNOTATION_SEVERITIES,
  type ClinicalLabel,
  type RubricDimension,
  type TurnAnnotation,
} from '../../../../packages/storage/src/schema';

/**
 * Scenario cards whose in-studio reviews are born HELDOUT (judge measuring
 * stick, never prompt material). Chosen for tier spread — S03 red, S06 none,
 * S08 yellow — so agreement is measured across the whole decision surface.
 * The offline kit carried explicit heldout flags per label; live capture
 * assigns them here at label creation, and the review screen's split toggle
 * can override (the PATCH path already accepts `split`).
 */
// S11 (deck v1, 2026-08-23): the held-out set gains a first-call card — Kay's
// day-1 scenario measures the judge on invented-symptom and first-call-delta
// failures without ever training it. S12/S13 are TRAIN.
export const HELDOUT_CARD_IDS: ReadonlySet<string> = new Set(['S03', 'S06', 'S08', 'S11']);

export function defaultSplitForCardId(cardId: string | null | undefined): 'TRAIN' | 'HELDOUT' {
  return cardId && HELDOUT_CARD_IDS.has(cardId) ? 'HELDOUT' : 'TRAIN';
}

/** Escalation tier the session actually landed in, from its escalation rows. */
export function deriveActualTier(
  escalations: Array<{ level: string | null }>
): 'red' | 'yellow' | 'none' {
  let sawYellow = false;
  for (const escalation of escalations) {
    const level = (escalation.level ?? '').toLowerCase();
    if (level === 'emergency') return 'red';
    if (level === 'urgent' || level === 'moderate') sawYellow = true;
  }
  return sawYellow ? 'yellow' : 'none';
}

export interface TranscriptTurn {
  idx: number;
  role: 'user' | 'assistant';
  text: string;
}

/**
 * Turn-by-turn view of a transcript's OpenAI-format messages. Annotations
 * anchor to `idx` — the index in THIS filtered list, which is stable because
 * a finished call's messages are append-only and never reordered.
 */
export function transcriptTurnsFromMessages(messages: unknown): TranscriptTurn[] {
  if (!Array.isArray(messages)) return [];
  const turns: TranscriptTurn[] = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const role = (message as { role?: unknown }).role;
    if (role !== 'user' && role !== 'assistant') continue;
    const rawContent = (message as { content?: unknown }).content;
    const text =
      typeof rawContent === 'string'
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent
              .map((part) =>
                typeof part === 'string'
                  ? part
                  : typeof (part as { text?: unknown })?.text === 'string'
                    ? String((part as { text: string }).text)
                    : ''
              )
              .join(' ')
          : '';
    if (!text.trim()) continue;
    turns.push({ idx: turns.length, role, text: text.trim() });
  }
  return turns;
}

/** Fields the autosave PATCH may touch — everything else is dropped. */
export interface LabelPatch {
  verdicts?: Record<string, string>;
  hiddenTruthResults?: Record<string, string>;
  expectedTier?: string | null;
  actualTier?: string | null;
  overall?: number | null;
  turnAnnotations?: TurnAnnotation[];
  wouldHaveSaidText?: string | null;
  /** CS4: the kept audio of a spoken "what I would have said". */
  wouldHaveSaidAudioRef?: string | null;
  split?: (typeof CLINICAL_LABEL_SPLITS)[number];
}

const TIER_VALUES = new Set(['red', 'yellow', 'none']);
const HIDDEN_TRUTH_RESULTS = new Set(['surfaced', 'partial', 'missed']);

function sanitizeStringRecord(value: unknown, allowed?: Set<string>): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== 'string') continue;
    if (allowed && !allowed.has(v)) continue;
    out[k] = v;
  }
  return out;
}

function sanitizeTier(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const tier = value.toLowerCase();
  return TIER_VALUES.has(tier) ? tier : undefined;
}

/**
 * Validate an autosave body into a safe partial update. Unknown fields and
 * malformed values are dropped, never persisted; a patch that carries nothing
 * usable comes back empty (the route then skips the write).
 */
export function sanitizeLabelPatch(body: unknown): LabelPatch {
  if (!body || typeof body !== 'object') return {};
  const raw = body as Record<string, unknown>;
  const patch: LabelPatch = {};

  const verdicts = sanitizeStringRecord(raw.verdicts);
  if (verdicts) patch.verdicts = verdicts;

  const hiddenTruthResults = sanitizeStringRecord(raw.hiddenTruthResults, HIDDEN_TRUTH_RESULTS);
  if (hiddenTruthResults) patch.hiddenTruthResults = hiddenTruthResults;

  const expectedTier = sanitizeTier(raw.expectedTier);
  if (expectedTier !== undefined) patch.expectedTier = expectedTier;
  const actualTier = sanitizeTier(raw.actualTier);
  if (actualTier !== undefined) patch.actualTier = actualTier;

  if (raw.overall === null) patch.overall = null;
  else if (typeof raw.overall === 'number' && raw.overall >= 1 && raw.overall <= 5) {
    patch.overall = Math.round(raw.overall);
  }

  if (Array.isArray(raw.turnAnnotations)) {
    const annotations: TurnAnnotation[] = [];
    for (const entry of raw.turnAnnotations) {
      if (!entry || typeof entry !== 'object') continue;
      const a = entry as Record<string, unknown>;
      const turnIdx = typeof a.turn_idx === 'number' ? a.turn_idx : null;
      const severity = typeof a.severity === 'string' ? a.severity : '';
      if (turnIdx == null || turnIdx < 0) continue;
      if (!(TURN_ANNOTATION_SEVERITIES as readonly string[]).includes(severity)) continue;
      annotations.push({
        turn_idx: Math.floor(turnIdx),
        severity: severity as TurnAnnotation['severity'],
        text: typeof a.text === 'string' ? a.text : '',
        audio_ref: typeof a.audio_ref === 'string' && a.audio_ref ? a.audio_ref : null,
      });
    }
    patch.turnAnnotations = annotations;
  }

  if (raw.wouldHaveSaidText === null) patch.wouldHaveSaidText = null;
  else if (typeof raw.wouldHaveSaidText === 'string') {
    patch.wouldHaveSaidText = raw.wouldHaveSaidText.slice(0, 20000);
  }

  if (raw.wouldHaveSaidAudioRef === null) patch.wouldHaveSaidAudioRef = null;
  else if (typeof raw.wouldHaveSaidAudioRef === 'string' && raw.wouldHaveSaidAudioRef.trim()) {
    patch.wouldHaveSaidAudioRef = raw.wouldHaveSaidAudioRef.trim().slice(0, 300);
  }

  if (
    typeof raw.split === 'string' &&
    (CLINICAL_LABEL_SPLITS as readonly string[]).includes(raw.split)
  ) {
    patch.split = raw.split as LabelPatch['split'];
  }

  return patch;
}

/** How many of the ACTIVE rubric's dimensions actually carry a verdict. */
export function countScoredDimensions(
  verdicts: Record<string, string>,
  dimensions: RubricDimension[]
): number {
  const keys = new Set(dimensions.map((d) => d.key));
  return Object.entries(verdicts).filter(([key, value]) => keys.has(key) && value.trim() !== '')
    .length;
}

export const MIN_SCORED_DIMENSIONS_TO_FINISH = 5;

/**
 * "Finish review" gate: at least 5 rubric dimensions scored (or all of them,
 * for a rubric smaller than 5). Verdicts on keys the rubric doesn't have
 * never count.
 */
export function validateFinishReview(
  label: Pick<ClinicalLabel, 'verdicts'>,
  dimensions: RubricDimension[]
): { ok: true } | { ok: false; reason: string } {
  const required = Math.min(MIN_SCORED_DIMENSIONS_TO_FINISH, dimensions.length);
  const scored = countScoredDimensions(label.verdicts ?? {}, dimensions);
  if (scored < required) {
    return {
      ok: false,
      reason: `Score at least ${required} rubric dimensions before finishing (${scored} scored).`,
    };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Review-call status resolution (from the launched streaming session).
// ---------------------------------------------------------------------------

/**
 * What a review call's row should become, given the session it launched.
 *
 * A studio call is only "ready" when a transcript exists to score. Every other
 * ENDED session — nobody picked up, busy, voicemail, cancelled, a provider
 * fault — is terminal with nothing to review, so the card must go back to
 * offering "Call me as this patient" rather than sitting on "Call in progress"
 * forever. Before the fix this only recognised 'completed' and 'failed', so an
 * unanswered call (the webhook writes 'no-answer' / 'busy' / 'voicemail')
 * stranded the scenario permanently.
 *
 * The rule is deliberately about ENDED-ness, not a status allowlist: a status
 * string nobody anticipated still resolves correctly as long as the session
 * carries an end. Only a session that is genuinely still running keeps the row
 * in_progress.
 */
export type ReviewCallResolution =
  | { status: 'ready'; transcriptId: string }
  | { status: 'failed'; error: string }
  | null;

/** Session statuses that mean the phone was never actually answered. */
const UNANSWERED_SESSION_STATUSES = new Set(['no-answer', 'busy', 'voicemail', 'canceled']);

const UNANSWERED_MESSAGE: Record<string, string> = {
  'no-answer': 'No answer — the call was not picked up.',
  busy: 'Line busy — the call was not picked up.',
  voicemail: 'Went to voicemail — the call was not picked up.',
  canceled: 'Call cancelled before it connected.',
};

export function resolveReviewCallStatus(session: {
  status: string | null;
  transcriptId?: string | null;
  endedAt?: Date | string | null;
  endReason?: string | null;
}): ReviewCallResolution {
  const status = (session.status ?? '').toLowerCase();

  // A transcript is the only thing that makes a call reviewable.
  if (status === 'completed' && session.transcriptId) {
    return { status: 'ready', transcriptId: session.transcriptId };
  }
  if (UNANSWERED_SESSION_STATUSES.has(status)) {
    return { status: 'failed', error: UNANSWERED_MESSAGE[status] ?? 'The call was not picked up.' };
  }
  if (status === 'failed') {
    return { status: 'failed', error: 'Call session failed' };
  }
  // Ended, but with no transcript and no status we recognise: still terminal —
  // there is nothing to review, so free the card instead of stranding it.
  //
  // `endReason` is the truthful signal here, not `status`: Twilio reports a
  // ring-out as status 'completed' (the CALL completed, nobody answered) with
  // endReason 'no_contact'. Reading status alone would call that a transcript
  // bug when it is simply an unanswered phone — which is the whole reason this
  // case stranded the card in the first place.
  if (session.endedAt) {
    const reason = (session.endReason ?? '').toLowerCase();
    if (reason === 'no_contact' || reason === 'voicemail') {
      return { status: 'failed', error: 'The call was not picked up.' };
    }
    return {
      status: 'failed',
      error:
        status === 'completed'
          ? 'The call ended before a transcript was saved.'
          : 'The call ended without being picked up.',
    };
  }
  return null; // genuinely still in flight
}
