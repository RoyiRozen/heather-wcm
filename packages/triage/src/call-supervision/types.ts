/**
 * Live call supervision: domain types and the edge matrices the one writer
 * (state.ts) enforces. Pure. Shared view shapes live in
 * packages/common/src/call-supervision/types.ts (the dashboard imports them).
 */
import type { CallLifecycle } from '../../../common/src/call-supervision/types';

export type {
  CallLifecycle,
  EvidenceRef,
  HandoffResolution,
  HandoffState,
  MediaState,
  ObservedOutcome,
  QuestionCancelReason,
  QuestionState,
  SpeakerKind,
  UnresolvedItem,
} from '../../../common/src/call-supervision/types';
export { CALL_LIFECYCLES, TERMINAL_LIFECYCLES, isTerminalLifecycle } from '../../../common/src/call-supervision/types';

// ── Work items ──────────────────────────────────────────────────────────────

/**
 * The care task a call serves. Only two kinds exist: the existing coordinator
 * request rows, and the clearly labelled synthetic demo session. This is a
 * binding, not a workflow engine: nothing here schedules or chains work.
 */
export const WORK_ITEM_TYPES = ['coordinator_request', 'synthetic'] as const;
export type WorkItemType = (typeof WORK_ITEM_TYPES)[number];

// ── Workflow definitions (data, reviewed before a real one is enabled) ──────

export type CoveragePolicy = 'named_owner_or_org_case_managers' | 'named_owner_only';

export interface QuestionOptionDefinition {
  key: string;
  /** Short label the care manager picks. */
  label: string;
  /** The exact sentence Heather may say to the other party for this answer. */
  relay: string;
}

export interface QuestionDefinition {
  type: string;
  /** Short staff-facing label ("Callback window"). */
  label: string;
  /** Fixed wording shown to the care manager. */
  promptForCareManager: string;
  /** Fixed wording for Heather's instructions: when this question applies. */
  whenToAsk: string;
  options: readonly QuestionOptionDefinition[];
}

/**
 * What must be written down (and, for a real workflow, reviewed) before a
 * workflow may run. validateWorkflowForEnablement refuses any gap.
 */
export interface WorkflowDocumentation {
  trigger: string;
  requiredData: readonly string[];
  permittedActions: readonly string[];
  permittedDisclosures: readonly string[];
  responsibleOwner: string;
  coverage: string;
  urgencyPolicy: { level: 'routine'; reviewedBy: string | null; reviewedAt: string | null };
  completionEvidence: readonly string[];
  acknowledgement: string;
  failureHandling: readonly string[];
}

export interface SupervisedWorkflowDefinition {
  key: string;
  version: string;
  label: string;
  synthetic: boolean;
  /** Which persona voices the call: 'booking' or a third-party kind ('records', ...). */
  callKind: string;
  documentation: WorkflowDocumentation;
  questions: readonly QuestionDefinition[];
  wait: {
    /** hold_with_explanation: Heather says the hold line and waits; no_hold: she says the fallback at once. */
    policy: 'hold_with_explanation' | 'no_hold';
    defaultWaitSeconds: number;
    maxQuestionsPerCall: number;
  };
  lines: {
    /** Said when Heather starts waiting (transparent: she is checking with a person). */
    hold: string;
    /** Said if the other party asks while she waits. */
    stillChecking: string;
    /** Said when no answer arrives in time, or questions are unavailable. Promises nothing. */
    fallback: string;
  };
  coverage: { policy: CoveragePolicy; hours: 'coverage_hours' | 'always' };
  recording: 'not_recorded' | 'synthetic_no_audio';
}

// ── Edge matrices ───────────────────────────────────────────────────────────

/**
 * Phone lifecycle edges. Self-edges on non-terminal states let a write patch
 * fields (a stream sid) without a change; terminal states never move, only
 * their non-lifecycle fields are patched (observed outcome, purge).
 * uncertain → in_progress is only for media that is demonstrably flowing again.
 */
export const LIFECYCLE_EDGES: Readonly<Record<CallLifecycle, readonly CallLifecycle[]>> = {
  requested: ['requested', 'dialing', 'failed', 'canceled', 'uncertain'],
  dialing: ['dialing', 'ringing', 'in_progress', 'ending', 'completed', 'no_answer', 'busy', 'failed', 'canceled', 'uncertain'],
  ringing: ['ringing', 'in_progress', 'ending', 'completed', 'no_answer', 'busy', 'failed', 'canceled', 'uncertain'],
  in_progress: ['in_progress', 'ending', 'completed', 'failed', 'uncertain'],
  ending: ['ending', 'completed', 'canceled', 'failed', 'no_answer', 'busy', 'uncertain'],
  uncertain: ['uncertain', 'in_progress', 'ending', 'completed', 'no_answer', 'busy', 'failed', 'canceled'],
  completed: [],
  no_answer: [],
  busy: [],
  failed: [],
  canceled: [],
};

export function canTransitionLifecycle(from: string, to: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(LIFECYCLE_EDGES, from)) return false;
  return (LIFECYCLE_EDGES[from as CallLifecycle] as readonly string[]).includes(to);
}

export const QUESTION_STATES = ['pending', 'answered', 'expired', 'cancelled'] as const;
export const QUESTION_EDGES: Readonly<Record<(typeof QUESTION_STATES)[number], readonly (typeof QUESTION_STATES)[number][]>> = {
  pending: ['answered', 'expired', 'cancelled'],
  answered: [],
  expired: [],
  cancelled: [],
};

export const HANDOFF_STATES = ['awaiting_acknowledgement', 'acknowledged', 'closed'] as const;
export const HANDOFF_EDGES: Readonly<Record<(typeof HANDOFF_STATES)[number], readonly (typeof HANDOFF_STATES)[number][]>> = {
  awaiting_acknowledgement: ['acknowledged'],
  acknowledged: ['closed'],
  closed: [],
};

/** Twilio CallStatus values (status callback) and the lifecycle each means. */
export const TWILIO_STATUS_LIFECYCLE: Readonly<Record<string, CallLifecycle>> = {
  queued: 'dialing',
  initiated: 'dialing',
  ringing: 'ringing',
  'in-progress': 'in_progress',
  answered: 'in_progress',
  completed: 'completed',
  busy: 'busy',
  'no-answer': 'no_answer',
  failed: 'failed',
  canceled: 'canceled',
};

/** The lifecycle a Twilio CallStatus means, or null (own keys only: 'constructor' is not a status). */
export function lifecycleForTwilioStatus(status: unknown): CallLifecycle | null {
  if (typeof status !== 'string' || !Object.prototype.hasOwnProperty.call(TWILIO_STATUS_LIFECYCLE, status)) return null;
  return TWILIO_STATUS_LIFECYCLE[status];
}

/** Why our media link to the call closed (bridge close reasons, plus care-team End Call). */
export const EXPECTED_MEDIA_END_REASONS = ['goodbye_played', 'end_call_fallback', 'care_team_end', 'twilio_stop', 'max_call_duration'] as const;

// ── State results ───────────────────────────────────────────────────────────

export type StateCode =
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'BAD_EDGE'
  | 'NOT_LIVE'
  | 'FROZEN'
  | 'PENDING_EXISTS'
  | 'LIMIT_REACHED'
  | 'UNKNOWN_TYPE'
  | 'NO_OWNER'
  | 'NOT_PENDING'
  | 'EXPIRED'
  | 'NOT_DUE'
  | 'INVALID_ANSWER'
  | 'ALREADY_CLAIMED'
  | 'NOT_ACKNOWLEDGED'
  | 'ALREADY_ENDED'
  | 'ALREADY_ASKED'
  | 'STORE_ERROR'
  | 'INVALID';

export type StateResult<T, C = unknown> =
  | { ok: true; value: T; idempotent?: boolean }
  | { ok: false; code: StateCode; current?: C | null };
