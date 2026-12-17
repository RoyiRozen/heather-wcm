/**
 * Live call supervision (FEATURE_LIVE_CALL_SUPERVISION, default OFF): the
 * shared, browser-safe shapes. The API builds these views; the clinician
 * dashboard (apps/dashboard/frontend) imports this file directly, so it must
 * stay dependency-free: `import type` only, no enums, no Node APIs.
 *
 * Vocabulary kept deliberately separate (the product rule "a connected or
 * completed call does not prove the care task is resolved"):
 *   - lifecycle      what the telephone call is doing (authoritative sources only)
 *   - mediaState     whether OUR audio link to the call is up (transport)
 *   - observedOutcome what we can say happened on the call, from evidence
 *   - handoff        who owns the next step, acknowledgement, and human closure
 */

/** The phone call itself. Terminal values come only from Twilio status or a reconciled sweep. */
export const CALL_LIFECYCLES = [
  'requested',
  'dialing',
  'ringing',
  'in_progress',
  'ending',
  'uncertain',
  'completed',
  'no_answer',
  'busy',
  'failed',
  'canceled',
] as const;
export type CallLifecycle = (typeof CALL_LIFECYCLES)[number];

export const TERMINAL_LIFECYCLES: readonly CallLifecycle[] = ['completed', 'no_answer', 'busy', 'failed', 'canceled'];

export function isTerminalLifecycle(value: string | null | undefined): boolean {
  return typeof value === 'string' && (TERMINAL_LIFECYCLES as readonly string[]).includes(value);
}

/** Our media (audio) link to the call. Never used on its own to claim the call ended. */
export const MEDIA_STATES = ['not_connected', 'connected', 'disconnected'] as const;
export type MediaState = (typeof MEDIA_STATES)[number];

export type SpeakerKind = 'heather' | 'other_party';

/**
 * Speaker labels shown to staff. "Other party" on purpose: a third-party line
 * may be a receptionist, an automated menu or a voicemail greeting, and the
 * brief's office name does not prove who is talking.
 */
export const SPEAKER_LABELS: Readonly<Record<SpeakerKind, string>> = {
  heather: 'Heather (AI)',
  other_party: 'Other party',
};

/**
 * One transcript turn. `text` is always the FULL text so far (never a delta),
 * so a replayed or duplicated event can only replace, never repeat, text.
 * `revision` strictly increases per `turnKey`. `cursor` is the durable change
 * sequence of the call (set only once the turn is persisted); `position` is
 * conversation order (when the turn was first heard).
 */
export interface SupervisionTurn {
  turnKey: string;
  speaker: SpeakerKind;
  text: string;
  revision: number;
  final: boolean;
  position: number;
  cursor: number | null;
  /** Heather was interrupted (barge-in): some of this text may never have been heard. */
  interrupted: boolean;
  startedAt: string | null;
  finalizedAt: string | null;
  /** False when a final could not be saved (shown live only; the transcript is marked incomplete). */
  persisted: boolean;
}

export type QuestionState = 'pending' | 'answered' | 'expired' | 'cancelled';
export type QuestionCancelReason = 'call_ended' | 'call_ending' | 'link_lost' | 'outside_coverage' | 'recovery_unavailable' | 'limit_reached';

export interface QuestionOption {
  key: string;
  label: string;
}

export interface SupervisionQuestionView {
  id: string;
  sequence: number;
  questionType: string;
  /** Fixed wording for the care manager (from the reviewed catalog, never model text). */
  prompt: string;
  options: QuestionOption[];
  state: QuestionState;
  deadlineAt: string;
  askedAt: string;
  ownerUserId: string;
  ownerName: string | null;
  answer: { choice: string; label: string } | null;
  answeredByUserId: string | null;
  answeredByName: string | null;
  answeredAt: string | null;
  expiredAt: string | null;
  cancelledAt: string | null;
  cancelReason: QuestionCancelReason | null;
  /** When the answer (or the safe fallback) was handed to the live call. */
  deliveredAt: string | null;
  deliveryKind: 'answer' | 'fallback' | null;
  /**
   * The transcript line (position) where Heather said the answer to the other
   * party, when the saved transcript shows it (a word match against the
   * reviewed relay sentence); null when it does not.
   */
  relayPosition: number | null;
  routedPendingItemId: string | null;
  version: number;
  /** Computed per viewer on the server; the server enforces it again on submit. */
  canAnswer: boolean;
}

export type ObservedOutcome =
  | 'completed'
  | 'ended_by_care_team'
  | 'dropped'
  | 'no_answer'
  | 'busy'
  | 'failed'
  | 'canceled'
  | 'uncertain';

export type UnresolvedCode =
  | 'question_unanswered'
  | 'answer_not_relayed'
  | 'outcome_not_reported'
  | 'call_outcome_uncertain'
  | 'call_not_connected'
  | 'ended_by_care_team';

export interface UnresolvedItem {
  code: UnresolvedCode;
  questionId?: string;
  questionType?: string;
  pendingItemId?: string | null;
}

/**
 * Evidence is a reference into the transcript, never a copy of its text. It
 * names transcript positions (the order a line first appeared in; fixed for
 * the life of the call), not change cursors, which move when a line is revised.
 */
export interface EvidenceRef {
  kind: 'reported_outcome' | 'answer_relayed';
  questionId?: string;
  /** Inclusive range of transcript positions. reported_outcome: the lines up to Heather's report. */
  fromPosition: number | null;
  toPosition: number | null;
}

export type HandoffState = 'awaiting_acknowledgement' | 'acknowledged' | 'closed';
export type HandoffResolution = 'unresolved' | 'resolved' | 'no_further_action' | 'handled_elsewhere';
export const HANDOFF_CLOSE_RESOLUTIONS = ['resolved', 'no_further_action', 'handled_elsewhere'] as const;

export interface SupervisionHandoffView {
  id: string;
  state: HandoffState;
  resolution: HandoffResolution;
  nextOwnerUserId: string | null;
  nextOwnerName: string | null;
  unresolved: UnresolvedItem[];
  followUpPendingItemId: string | null;
  acknowledgedAt: string | null;
  acknowledgedByName: string | null;
  closedAt: string | null;
  closedByName: string | null;
  closureNote: string | null;
  version: number;
  canAcknowledge: boolean;
  canClose: boolean;
}

export type RecordingStatus = 'not_recorded' | 'synthetic_no_audio' | 'processing' | 'unavailable' | 'available';
export type TranscriptState = 'live' | 'complete' | 'incomplete' | 'purged';

/** What Heather reported with report_call_outcome (validated), labelled as hers, not as proof. */
export interface ReportedOutcomeView {
  reached: string;
  summary: string;
  nextStep: string;
  reportedAt: string | null;
}

export interface SupervisionPermissions {
  viewTranscript: boolean;
  endCall: boolean;
  answer: boolean;
  acknowledge: boolean;
  close: boolean;
  purge: boolean;
}

export interface SupervisedCallView {
  id: string;
  patientId: string;
  organizationId: string;
  workItem: { type: string; id: string };
  workflowKey: string;
  workflowLabel: string;
  synthetic: boolean;
  attemptNumber: number;
  counterpartyLabel: string;
  counterpartyKind: string;
  lifecycle: CallLifecycle;
  lifecycleSource: string | null;
  mediaState: MediaState;
  mediaLastSeenAt: string | null;
  createdAt: string;
  startedAt: string | null;
  answeredAt: string | null;
  endedAt: string | null;
  endRequest: { requestedAt: string; requestedByName: string | null; reason: string | null } | null;
  endLastError: string | null;
  /** A failed hang-up can still be retried from the card (attempts left, a call SID, not ended). */
  endRetryAvailable: boolean;
  mediaEndReason: string | null;
  observedOutcome: ObservedOutcome | null;
  /** Present only for viewers allowed to read the transcript. */
  reportedOutcome: ReportedOutcomeView | null;
  evidence: EvidenceRef[];
  transcriptState: TranscriptState;
  lastCursor: number;
  recording: { status: RecordingStatus; label: string };
  questions: SupervisionQuestionView[];
  handoff: SupervisionHandoffView | null;
  permissions: SupervisionPermissions;
  version: number;
  /**
   * Grows with every change to the call, its questions or its handoff (the sum
   * of their versions): a client keeps the higher one, so an older read never
   * replaces a newer view.
   */
  viewRevision: number;
}

/** Socket protocol (dashboard WebSocket). Client to server. */
export type SupervisionClientMessage =
  | { type: 'call_supervision:subscribe'; callId: string; afterCursor?: number }
  | { type: 'call_supervision:unsubscribe'; callId: string }
  /** Tell this socket (ids only) when a supervised call for the patient starts or changes. */
  | { type: 'call_supervision:watch_patient'; patientId: string }
  | { type: 'call_supervision:unwatch_patient'; patientId: string };

/** Server to client, for a patient watch: ids only, never transcript or names. */
export interface SupervisionPatientCallsChanged {
  patientId: string;
  callId: string;
}

/** A transcript change pushed to an authorized subscriber. */
export interface SupervisionTurnEvent {
  kind: 'turn';
  callId: string;
  organizationId: string;
  patientId: string;
  /** The care task the call serves (null only when the hub was opened without it). */
  workItem: { type: string; id: string } | null;
  /** The kind of outside party on the call ('records', 'booking', ...). */
  counterpartyKind: string | null;
  turn: SupervisionTurn;
  /** For persisted changes: the call's previous change cursor (gap detection). */
  prevCursor: number | null;
}

/** The call (status, questions, handoff) changed; carries the viewer-specific view. */
export interface SupervisionCallEvent {
  kind: 'call';
  callId: string;
  organizationId: string;
  patientId: string;
  call: SupervisedCallView;
}

/** The server could not keep this subscriber current (backpressure): refetch from the cursor. */
export interface SupervisionResyncEvent {
  kind: 'resync';
  callId: string;
  reason: 'backpressure' | 'access_rechecked' | 'server';
}

export type SupervisionServerEvent = SupervisionTurnEvent | SupervisionCallEvent | SupervisionResyncEvent;

/** Snapshot sent on subscribe and returned by the REST transcript route. */
export interface SupervisionTranscriptPage {
  callId: string;
  /** Exclusive lower bound the page starts after. */
  afterCursor: number;
  /** The call's latest persisted change cursor at read time. */
  lastCursor: number;
  turns: SupervisionTurn[];
  /** More persisted changes exist after this page: fetch again from the page's highest cursor. */
  hasMore: boolean;
  /** In-flight partial turns, only when this server process holds the live call. */
  partials: SupervisionTurn[];
}
