/**
 * Live call supervision: the in-process live transcript hub (one per API
 * process, like the dashboard socket it feeds).
 *
 * The bridge session feeds it realtime events; the hub turns them into
 * SupervisionTurns keyed by the stable realtime item id, assigns conversation
 * order (position, at first sighting) and the call's durable change cursor
 * (at persistence), and fans changes out to the subscribers the dashboard
 * socket registered for THAT call only (access is checked before a subscriber
 * is added; the hub never broadcasts).
 *
 * Rules:
 *   - Text is always the full text so far; deltas are accumulated here, never
 *     forwarded, so a subscriber can never see repeated text.
 *   - Partials are coalesced: at most one partial event per turn per
 *     PARTIAL_INTERVAL_MS, and a subscriber under backpressure is skipped for
 *     partials (it gets the final).
 *   - Finals are persisted through the one writer (state.persistTurn), in
 *     order, one call at a time; the event carries the new cursor and the
 *     previous one (gap detection) and says exactly what was written at that
 *     cursor (never a newer revision still queued). A final that cannot be
 *     saved is still shown live (persisted: false) and the transcript is
 *     marked incomplete. An empty final replaces an unsaved partial so
 *     viewers drop it.
 *   - Every turn event is bound to its call, work item, organization, patient
 *     and the kind of outside party, so a client can refuse a stray event.
 *   - Buffers are bounded (MAX_TURNS per call, MAX_TURN_TEXT per turn); a
 *     closed call is evicted after EVICT_AFTER_MS.
 * Nothing here logs transcript text.
 */
import { boundTurnText, MAX_TURNS } from '../../../../../packages/common/src/call-supervision/transcript';
import type {
  SpeakerKind,
  SupervisionServerEvent,
  SupervisionTurn,
} from '../../../../../packages/common/src/call-supervision/types';
import { markTranscriptIncomplete, persistTurn } from '../../../../../packages/triage/src/call-supervision/state';
import type { CallSupervisionStore } from '../../../../../packages/triage/src/call-supervision/store';

export const PARTIAL_INTERVAL_MS = 150;
export const EVICT_AFTER_MS = 60_000;
export const PERSIST_RETRY_MS = 500;

export interface HubSubscriber {
  id: string;
  /** Deliver one event. Return false when the subscriber is overwhelmed (it is dropped). */
  deliver(event: SupervisionServerEvent): boolean;
  /** Whether a partial may be sent now (false under backpressure). */
  canTakePartial(): boolean;
}

export interface HubDeps {
  store: CallSupervisionStore;
  now(): Date;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

interface TurnState extends SupervisionTurn {
  emitTimer: unknown | null;
  /** The outcome of the newest write queued for this turn (what was saved, or null). Never sent. */
  latestSave: Promise<SupervisionTurn | null> | null;
}

/** A queued write that a newer revision of the same turn replaced before it ran. */
const SUPERSEDED = Symbol('superseded');

interface LiveCall {
  callId: string;
  organizationId: string;
  patientId: string;
  /** The care task and the kind of outside party the call serves (bound into every turn event). */
  workItem: { type: string; id: string } | null;
  counterpartyKind: string | null;
  turns: Map<string, TurnState>;
  nextPosition: number;
  lastCursor: number;
  chain: Promise<void>;
  closed: boolean;
  evictTimer: unknown | null;
}

type CallChangedListener = (callId: string) => void;

export class CallSupervisionHub {
  private readonly calls = new Map<string, LiveCall>();
  private readonly subscribers = new Map<string, Map<string, HubSubscriber>>();
  private readonly listeners = new Set<CallChangedListener>();

  constructor(private readonly deps: HubDeps) {}

  // ── lifecycle of a live call in this process ──

  openCall(input: {
    callId: string;
    organizationId: string;
    patientId: string;
    lastCursor: number;
    lastPosition?: number;
    workItem?: { type: string; id: string } | null;
    counterpartyKind?: string | null;
  }): void {
    const existing = this.calls.get(input.callId);
    if (existing && !existing.closed) return;
    if (existing?.evictTimer) this.deps.clearTimer(existing.evictTimer);
    this.calls.set(input.callId, {
      callId: input.callId,
      organizationId: input.organizationId,
      patientId: input.patientId,
      workItem: input.workItem ? { type: input.workItem.type, id: input.workItem.id } : null,
      counterpartyKind: input.counterpartyKind ?? null,
      turns: new Map(),
      // A re-attached stream continues after the saved turns, never interleaves with them.
      nextPosition: Math.max(0, input.lastPosition ?? 0) + 1,
      lastCursor: Math.max(0, input.lastCursor),
      chain: Promise.resolve(),
      closed: false,
      evictTimer: null,
    });
  }

  isLive(callId: string): boolean {
    const call = this.calls.get(callId);
    return Boolean(call && !call.closed);
  }

  /** Flush pending partial timers; evict the call's memory after a grace period. */
  closeCall(callId: string): void {
    const call = this.calls.get(callId);
    if (!call || call.closed) return;
    call.closed = true;
    for (const turn of call.turns.values()) {
      if (turn.emitTimer) {
        this.deps.clearTimer(turn.emitTimer);
        turn.emitTimer = null;
      }
    }
    call.evictTimer = this.deps.setTimer(() => {
      const current = this.calls.get(callId);
      if (current === call) this.calls.delete(callId);
    }, EVICT_AFTER_MS);
  }

  /** Resolves once every queued persistence for the call has settled (tests, shutdown). */
  async drain(callId: string): Promise<void> {
    const call = this.calls.get(callId);
    if (call) await call.chain;
  }

  lastCursor(callId: string): number | null {
    return this.calls.get(callId)?.lastCursor ?? null;
  }

  /**
   * The highest transcript position handed out so far (the latest line seen,
   * saved or not), or null when the call is not open here. Positions never
   * change, so evidence can point at them.
   */
  lastPosition(callId: string): number | null {
    const call = this.calls.get(callId);
    return call ? call.nextPosition - 1 : null;
  }

  // ── transcript inputs ──

  private ensureTurn(call: LiveCall, turnKey: string, speaker: SpeakerKind, at: Date): TurnState {
    let turn = call.turns.get(turnKey);
    if (!turn) {
      turn = {
        turnKey,
        speaker,
        text: '',
        revision: 0,
        final: false,
        position: call.nextPosition,
        cursor: null,
        interrupted: false,
        startedAt: at.toISOString(),
        finalizedAt: null,
        persisted: false,
        emitTimer: null,
        latestSave: null,
      };
      call.nextPosition += 1;
      call.turns.set(turnKey, turn);
      this.bound(call);
    }
    return turn;
  }

  private bound(call: LiveCall): void {
    if (call.turns.size <= MAX_TURNS) return;
    // Drop the earliest persisted finals from memory (they are in the database).
    const finals = [...call.turns.values()].filter((t) => t.final && t.persisted).sort((a, b) => a.position - b.position);
    for (const turn of finals) {
      if (call.turns.size <= MAX_TURNS) break;
      call.turns.delete(turn.turnKey);
    }
  }

  /** First sighting of an item (speech started, committed, output item added): fixes its position. */
  observe(callId: string, input: { turnKey: string; speaker: SpeakerKind; at: Date }): void {
    const call = this.calls.get(callId);
    if (!call || call.closed) return;
    this.ensureTurn(call, input.turnKey, input.speaker, input.at);
  }

  /** A transcript delta: accumulated into the turn's full text and emitted as a coalesced partial. */
  delta(callId: string, input: { turnKey: string; speaker: SpeakerKind; delta: string; at: Date }): void {
    const call = this.calls.get(callId);
    if (!call || call.closed || typeof input.delta !== 'string' || input.delta.length === 0) return;
    const turn = this.ensureTurn(call, input.turnKey, input.speaker, input.at);
    if (turn.final) return;
    turn.text = boundTurnText(turn.text + input.delta);
    turn.revision += 1;
    if (!turn.emitTimer) {
      turn.emitTimer = this.deps.setTimer(() => {
        turn.emitTimer = null;
        if (!call.closed && !turn.final) this.emitTurn(call, turn, null, true);
      }, PARTIAL_INTERVAL_MS);
    }
  }

  /** Mark Heather's turn interrupted (barge-in). A persisted final is revised (new cursor). */
  markInterrupted(callId: string, turnKey: string): void {
    const call = this.calls.get(callId);
    const turn = call?.turns.get(turnKey);
    if (!call || !turn || turn.interrupted) return;
    turn.interrupted = true;
    if (turn.final) {
      turn.revision += 1;
      this.enqueuePersist(call, turn);
    }
  }

  /**
   * A final turn. Duplicates (same text and flags) are dropped. Resolves with
   * the turn as emitted (cursor set when it was saved), or null when dropped.
   */
  final(callId: string, input: { turnKey: string; speaker: SpeakerKind; text: string; at: Date; interrupted?: boolean }): Promise<SupervisionTurn | null> {
    const call = this.calls.get(callId);
    if (!call) return Promise.resolve(null);
    const turn = this.ensureTurn(call, input.turnKey, input.speaker, input.at);
    const text = boundTurnText((input.text ?? '').trim());
    const interrupted = turn.interrupted || Boolean(input.interrupted);
    if (turn.final && turn.text === text && turn.interrupted === interrupted) return Promise.resolve(null);
    if (text.length === 0) {
      // Nothing was said after all. A saved line keeps its saved words. A turn
      // that showed partial words is replaced by an empty final so viewers drop
      // them; one that never showed any stays invisible (an empty turn is never
      // rendered or stored).
      if (turn.persisted) return Promise.resolve(null);
      const shownWords = turn.text.length > 0;
      if (turn.emitTimer) {
        this.deps.clearTimer(turn.emitTimer);
        turn.emitTimer = null;
      }
      turn.text = '';
      turn.final = true;
      turn.revision += 1;
      turn.finalizedAt = input.at.toISOString();
      return Promise.resolve(shownWords ? this.emitTurn(call, turn, null, false) : null);
    }
    if (turn.emitTimer) {
      this.deps.clearTimer(turn.emitTimer);
      turn.emitTimer = null;
    }
    turn.text = text;
    turn.interrupted = interrupted;
    turn.final = true;
    turn.revision += 1;
    turn.finalizedAt = input.at.toISOString();
    return this.enqueuePersist(call, turn);
  }

  /**
   * Queue one write of the turn's current revision. Resolves with what was
   * saved for this turn: this revision's snapshot, or, when a newer revision
   * replaced it before it ran (a barge-in marking the line interrupted), what
   * that newer write saved; null when nothing was saved.
   */
  private enqueuePersist(call: LiveCall, turn: TurnState): Promise<SupervisionTurn | null> {
    const revision = turn.revision;
    const run = async (): Promise<SupervisionTurn | null | typeof SUPERSEDED> => {
      if (turn.revision !== revision) return SUPERSEDED; // a newer revision is queued and will save
      if (turn.text.length === 0) return null;
      const cursor = call.lastCursor + 1;
      const write = {
        callId: call.callId,
        organizationId: call.organizationId,
        patientId: call.patientId,
        turnKey: turn.turnKey,
        cursor,
        position: turn.position,
        speaker: turn.speaker,
        text: turn.text,
        revision,
        interrupted: turn.interrupted,
        startedAt: turn.startedAt ? new Date(turn.startedAt) : null,
        finalizedAt: turn.finalizedAt ? new Date(turn.finalizedAt) : this.deps.now(),
      };
      let result = await persistTurn(this.deps.store, write);
      let retried = false;
      if (!result.ok && result.code === 'STORE_ERROR') {
        await new Promise<void>((resolve) => this.deps.setTimer(resolve, PERSIST_RETRY_MS));
        if (turn.revision !== revision) {
          // The failed attempt may have committed anyway: catch the cursor up
          // before the next write, so it never collides with a saved line.
          await this.resyncCursor(call);
          return SUPERSEDED;
        }
        retried = true;
        result = await persistTurn(this.deps.store, write);
      }
      if (result.ok && result.value) {
        const prev = call.lastCursor;
        call.lastCursor = cursor;
        // The live turn may already hold a newer revision (a barge-in or a
        // corrected final arrived while this write was in flight). Only the
        // current revision counts as saved; the event says exactly what was
        // written at this cursor, never the newer, unsaved words.
        if (turn.revision === revision) {
          turn.cursor = cursor;
          turn.persisted = true;
        }
        const saved: SupervisionTurn = {
          ...this.snapshotOf(turn),
          text: write.text,
          revision,
          interrupted: write.interrupted,
          final: true,
          finalizedAt: write.finalizedAt.toISOString(),
          cursor,
          persisted: true,
        };
        return this.emitSnapshot(call, saved, prev, false);
      }
      if (result.ok) {
        // The store already holds this revision. After a retry that means the
        // first attempt committed although it reported an error, so the line IS
        // saved, at this cursor. Either way, catch the cursor up with the store
        // so the next line never collides with a saved one.
        const prev = call.lastCursor;
        // After a retry the first attempt committed at this cursor: never write it again,
        // even when the catch-up read below fails.
        if (retried) call.lastCursor = Math.max(call.lastCursor, cursor);
        await this.resyncCursor(call);
        if (!retried) return null;
        if (turn.revision === revision) {
          turn.cursor = cursor;
          turn.persisted = true;
        }
        return this.emitSnapshot(
          call,
          {
            ...this.snapshotOf(turn),
            text: write.text,
            revision,
            interrupted: write.interrupted,
            final: true,
            finalizedAt: write.finalizedAt.toISOString(),
            cursor,
            persisted: true,
          },
          prev,
          false
        );
      }
      // Not saved as far as we know. An attempt that reported an error may have
      // committed anyway: catch the cursor up, so later lines are not lost to it.
      await this.resyncCursor(call);
      // A newer revision is queued: its own write decides what is saved and shown.
      if (turn.revision !== revision) return SUPERSEDED;
      turn.persisted = false;
      turn.cursor = null;
      const call_ = await this.deps.store.findSupervisedCallById(call.callId).catch(() => null);
      if (call_) await markTranscriptIncomplete(this.deps.store, call_, this.deps.now());
      this.emitChanged(call.callId);
      return this.emitTurn(call, turn, null, false);
    };
    const next = call.chain.then(run, run);
    call.chain = next.then(
      () => undefined,
      () => undefined
    );
    // Mapped OUTSIDE the chain (a write never waits on a later one inside it):
    // a superseded write resolves with the newest write's outcome.
    const outcome: Promise<SupervisionTurn | null> = next
      .catch(() => null)
      .then((result) => {
        if (result !== SUPERSEDED) return result;
        const newer = turn.latestSave;
        return newer && newer !== outcome ? newer : null;
      });
    turn.latestSave = outcome;
    return outcome;
  }

  /** Move lastCursor up to the store's highest saved cursor (never down; a failed read changes nothing). */
  private async resyncCursor(call: LiveCall): Promise<void> {
    const stored = await this.deps.store.maxSupervisionTurnCursor(call.callId).catch(() => null);
    if (typeof stored === 'number' && stored > call.lastCursor) call.lastCursor = stored;
  }

  private snapshotOf(turn: TurnState): SupervisionTurn {
    const { emitTimer: _timer, latestSave: _save, ...rest } = turn;
    return { ...rest };
  }

  private emitTurn(call: LiveCall, turn: TurnState, prevCursor: number | null, partial: boolean): SupervisionTurn {
    return this.emitSnapshot(call, this.snapshotOf(turn), prevCursor, partial);
  }

  /** Send one turn snapshot to this call's subscribers, bound to the call, its work item and organization. */
  private emitSnapshot(call: LiveCall, snapshot: SupervisionTurn, prevCursor: number | null, partial: boolean): SupervisionTurn {
    const subs = this.subscribers.get(call.callId);
    if (subs) {
      const event: SupervisionServerEvent = {
        kind: 'turn',
        callId: call.callId,
        organizationId: call.organizationId,
        patientId: call.patientId,
        workItem: call.workItem,
        counterpartyKind: call.counterpartyKind,
        turn: snapshot,
        prevCursor,
      };
      for (const [id, sub] of subs) {
        if (partial && !sub.canTakePartial()) continue;
        let accepted = false;
        try {
          accepted = sub.deliver(event);
        } catch {
          accepted = false;
        }
        if (!accepted) subs.delete(id);
      }
    }
    return snapshot;
  }

  // ── snapshots for a new subscriber ──

  /** In-flight partials and finals not yet saved, for this process's live call (else empty). */
  liveExtras(callId: string): SupervisionTurn[] {
    const call = this.calls.get(callId);
    if (!call) return [];
    return [...call.turns.values()].filter((t) => t.text.length > 0 && (!t.final || !t.persisted)).map((t) => this.snapshotOf(t));
  }

  // ── subscribers (added only after the socket layer authorized them) ──

  subscribe(callId: string, subscriber: HubSubscriber): () => void {
    let subs = this.subscribers.get(callId);
    if (!subs) {
      subs = new Map();
      this.subscribers.set(callId, subs);
    }
    subs.set(subscriber.id, subscriber);
    return () => this.unsubscribe(callId, subscriber.id);
  }

  unsubscribe(callId: string, subscriberId: string): void {
    const subs = this.subscribers.get(callId);
    if (!subs) return;
    subs.delete(subscriberId);
    if (subs.size === 0) this.subscribers.delete(callId);
  }

  subscriberCount(callId: string): number {
    return this.subscribers.get(callId)?.size ?? 0;
  }

  // ── non-transcript changes (status, questions, handoff) ──

  /** The patient a call open in this process belongs to (lets the socket skip a read), or null. */
  patientOf(callId: string): string | null {
    return this.calls.get(callId)?.patientId ?? null;
  }

  onCallChanged(listener: CallChangedListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emitChanged(callId: string): void {
    for (const listener of this.listeners) {
      try {
        listener(callId);
      } catch {
        // A listener must never break the bridge.
      }
    }
  }
}

let defaultHub: CallSupervisionHub | null = null;

/** The process's hub, created on first use with the real store. */
export function getCallSupervisionHub(): CallSupervisionHub {
  if (!defaultHub) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { callSupervisionStore } = require('../../../../../packages/triage/src/call-supervision/db-ports') as typeof import('../../../../../packages/triage/src/call-supervision/db-ports');
    defaultHub = new CallSupervisionHub({
      store: callSupervisionStore,
      now: () => new Date(),
      setTimer: (fn, ms) => {
        const handle = setTimeout(fn, ms);
        (handle as { unref?: () => void }).unref?.();
        return handle;
      },
      clearTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
    });
  }
  return defaultHub;
}

/** Test seam: replace the process hub. */
export function setCallSupervisionHub(hub: CallSupervisionHub | null): void {
  defaultHub = hub;
}
