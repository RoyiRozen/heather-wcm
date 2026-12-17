/**
 * Live call supervision over the dashboard WebSocket: authenticated, per-call
 * subscriptions. NOT the org-wide broadcast: transcript text only ever goes to
 * a socket that subscribed to that call AND passed the access check.
 *
 * Subscribe ({ type: 'call_supervision:subscribe', callId, afterCursor? }):
 *   - the socket must carry a token that still verifies (re-checked on every
 *     message and on the periodic recheck), whatever FEATURE_ORG_ISOLATION
 *     says. A socket without one is answered not_found and nothing is kept
 *     for it;
 *   - the user's CURRENT role and active memberships are read from the
 *     database (access.ts), plus the patient's organization;
 *   - a denial always reads as not_found (no existence leak), and a not_found
 *     always means the socket is NOT subscribed to that call: a refused
 *     re-subscribe drops the earlier subscription;
 *   - a subscribe that loses a race (the socket closed, the client
 *     unsubscribed, or subscribed again, while it was being authorized) never
 *     registers, and if it fails it undoes only what it registered itself;
 *   - at most MAX_SUBSCRIPTIONS_PER_CLIENT calls per socket, and at most
 *     MAX_IN_FLIGHT_PER_CLIENT subscribes or watches being authorized at once.
 * The subscriber is registered with the hub BEFORE the snapshot is read, so no
 * change can fall between the snapshot and the live stream (the client merges
 * by revision and detects gaps by cursor).
 *
 * Patient watch ({ type: 'call_supervision:watch_patient', patientId }): the
 * patient page learns, ids only, that a supervised call for THAT patient
 * started or changed, so a live call appears at once instead of at the next
 * poll. Same checks as a subscribe (token, role, membership, the patient's
 * organization), at most MAX_PATIENT_WATCHES_PER_CLIENT per socket, and each
 * notice is checked against the call too. It never carries transcript text,
 * names or the call's state; the page then reads the call over REST.
 *
 * State per socket is bounded: subscriptions and watches by their caps, and
 * the race-tracking intents exist only while an authorization is in flight.
 * Ids are validated (uuid) before anything is kept. A socket may send at most
 * MAX_MESSAGES_PER_WINDOW supervision messages per MESSAGE_WINDOW_MS (the rest
 * are ignored), and a socket over HARD_BUFFER_BYTES gets no snapshot.
 *
 * Backpressure: partials are skipped while the socket's bufferedAmount is over
 * SOFT_BUFFER_BYTES; over HARD_BUFFER_BYTES the subscription is dropped with a
 * resync event (the client refetches from its cursor over REST).
 * Nothing here logs transcript text or names.
 */
import type {
  SupervisionServerEvent,
  SupervisionTranscriptPage,
} from '../../../../../packages/common/src/call-supervision/types';
import type { CallSupervisionStore } from '../../../../../packages/triage/src/call-supervision/store';
import { canViewCall, type SupervisionActor } from './access';
import type { CallSupervisionHub } from './hub';
import { auditTranscriptView } from './service';
import { buildCallView, buildTranscriptPage, type ViewDeps } from './view';

export const MAX_SUBSCRIPTIONS_PER_CLIENT = 5;
export const MAX_PATIENT_WATCHES_PER_CLIENT = 3;
export const MAX_IN_FLIGHT_PER_CLIENT = 10;
/** Supervision messages one socket may send per window; the rest are ignored (no reply). */
export const MAX_MESSAGES_PER_WINDOW = 40;
export const MESSAGE_WINDOW_MS = 10_000;
export const SOFT_BUFFER_BYTES = 256 * 1024;
export const HARD_BUFFER_BYTES = 2 * 1024 * 1024;
export const RECHECK_INTERVAL_MS = 5 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SUPERVISION_MESSAGE_PREFIX = 'call_supervision:';

/** The socket surface the gateway needs (the dashboard server adapts its client). */
export interface SupervisionSocketClient {
  id: string;
  /** The verified user id from the socket's token, or null (token-less or invalid). */
  userId: string | null;
  /** The token still verifies right now (expiry included). */
  tokenValid(): boolean;
  isOpen(): boolean;
  bufferedAmount(): number;
  send(payload: Record<string, unknown>): void;
}

export interface GatewayDeps extends ViewDeps {
  store: CallSupervisionStore;
  hub: CallSupervisionHub;
  now(): Date;
  enabled(): boolean;
  /** Fresh actor (role and active memberships from the database), or null. */
  loadActor(userId: string): Promise<SupervisionActor | null>;
  /** The patient's own organization admits this actor (admins: always). */
  patientVisibleFor(actor: SupervisionActor, patientId: string): Promise<boolean>;
  log(event: string, data: Record<string, string | number | boolean | null>): void;
}

interface Subscription {
  callId: string;
  actor: SupervisionActor;
  unsubscribe: () => void;
  /** False until the snapshot was sent: call views wait (dirty) so none overtakes it. */
  ready: boolean;
  dirty: boolean;
}

interface ClientEntry {
  client: SupervisionSocketClient;
  subs: Map<string, Subscription>;
  /** patientId -> the actor that passed the watch check. */
  watches: Map<string, SupervisionActor>;
}

type DenyReason = 'not_found' | 'bad_request' | 'too_many' | 'disabled';
type IntentKind = 'call' | 'patient';

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export class SupervisionSocketGateway {
  private readonly byClient = new Map<string, ClientEntry>();
  /**
   * Per socket: `${kind}:${id}` -> the sequence number of the subscribe or
   * watch being authorized for it. Present only while one is in flight; an
   * unsubscribe or unwatch deletes it, and a newer attempt replaces it, so a
   * slower attempt registers only if its number is still the one stored.
   */
  private readonly intents = new Map<string, Map<string, number>>();
  private readonly inFlight = new Map<string, number>();
  /** Per socket: the current message window. */
  private readonly messageWindow = new Map<string, { start: number; count: number }>();
  /** Per call: a push is running, and whether another change arrived meanwhile. */
  private readonly pushing = new Map<string, { again: boolean }>();
  private seq = 0;
  private readonly stopListening: () => void;

  constructor(private readonly deps: GatewayDeps) {
    this.stopListening = deps.hub.onCallChanged((callId) => this.schedulePush(callId));
  }

  /**
   * Pushes for one call run one at a time, and changes that arrive during a
   * push are coalesced into one more push that reads the latest row, so an
   * older view can never be sent after a newer one.
   */
  private schedulePush(callId: string): void {
    const running = this.pushing.get(callId);
    if (running) {
      running.again = true;
      return;
    }
    const state = { again: false };
    this.pushing.set(callId, state);
    void (async () => {
      try {
        do {
          state.again = false;
          await this.pushCallChanged(callId);
        } while (state.again);
      } finally {
        this.pushing.delete(callId);
      }
    })();
  }

  /** Resolves once no push is running (test seam). */
  async idle(): Promise<void> {
    while (this.pushing.size > 0) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  dispose(): void {
    this.stopListening();
    for (const entry of this.byClient.values()) for (const sub of entry.subs.values()) sub.unsubscribe();
    this.byClient.clear();
    this.intents.clear();
    this.inFlight.clear();
    this.messageWindow.clear();
  }

  /** Counts this message against the socket's window; false when over MAX_MESSAGES_PER_WINDOW. */
  private withinRate(clientId: string): boolean {
    const now = this.deps.now().getTime();
    const window = this.messageWindow.get(clientId);
    if (!window || now - window.start >= MESSAGE_WINDOW_MS) {
      this.messageWindow.set(clientId, { start: now, count: 1 });
      return true;
    }
    window.count += 1;
    return window.count <= MAX_MESSAGES_PER_WINDOW;
  }


  /** True when the message was a supervision message (handled here). */
  isSupervisionMessage(message: unknown): boolean {
    const type = (message as { type?: unknown } | null)?.type;
    return typeof type === 'string' && type.startsWith(SUPERVISION_MESSAGE_PREFIX);
  }

  private deny(client: SupervisionSocketClient, ref: { callId?: unknown; patientId?: unknown }, reason: DenyReason): void {
    if (!client.isOpen()) return;
    const data: Record<string, unknown> = { callId: isUuid(ref.callId) ? ref.callId : null, reason };
    if (ref.patientId !== undefined) data.patientId = isUuid(ref.patientId) ? ref.patientId : null;
    client.send({ type: 'call_supervision:denied', data, timestamp: this.deps.now().toISOString() });
  }

  // ── race tracking (in flight only) ──

  private begin(clientId: string, kind: IntentKind, id: string): number {
    let mine = this.intents.get(clientId);
    if (!mine) {
      mine = new Map();
      this.intents.set(clientId, mine);
    }
    this.seq += 1;
    mine.set(`${kind}:${id}`, this.seq);
    return this.seq;
  }

  private stillWanted(clientId: string, kind: IntentKind, id: string, intent: number): boolean {
    return this.intents.get(clientId)?.get(`${kind}:${id}`) === intent;
  }

  /** The attempt finished: forget its key if it is still the newest one. */
  private settle(clientId: string, kind: IntentKind, id: string, intent: number): void {
    const mine = this.intents.get(clientId);
    if (!mine) return;
    if (mine.get(`${kind}:${id}`) === intent) mine.delete(`${kind}:${id}`);
    if (mine.size === 0) this.intents.delete(clientId);
  }

  /** An unsubscribe or unwatch: any attempt still in flight for the key loses. */
  private cancelIntent(clientId: string, kind: IntentKind, id: string): void {
    const mine = this.intents.get(clientId);
    if (!mine) return;
    mine.delete(`${kind}:${id}`);
    if (mine.size === 0) this.intents.delete(clientId);
  }

  private enterFlight(clientId: string): boolean {
    const now = this.inFlight.get(clientId) ?? 0;
    if (now >= MAX_IN_FLIGHT_PER_CLIENT) return false;
    this.inFlight.set(clientId, now + 1);
    return true;
  }

  private leaveFlight(clientId: string): void {
    const now = (this.inFlight.get(clientId) ?? 1) - 1;
    if (now <= 0) this.inFlight.delete(clientId);
    else this.inFlight.set(clientId, now);
  }

  private entryFor(client: SupervisionSocketClient): ClientEntry {
    let entry = this.byClient.get(client.id);
    if (!entry) {
      entry = { client, subs: new Map(), watches: new Map() };
      this.byClient.set(client.id, entry);
    } else {
      entry.client = client;
    }
    return entry;
  }

  private forgetIfEmpty(clientId: string): void {
    const entry = this.byClient.get(clientId);
    if (entry && entry.subs.size === 0 && entry.watches.size === 0) this.byClient.delete(clientId);
  }

  // ── messages ──

  async handleMessage(client: SupervisionSocketClient, message: Record<string, unknown>): Promise<void> {
    try {
      if (!this.deps.enabled()) return this.deny(client, { callId: message.callId }, 'disabled');
      // A socket flooding supervision messages is ignored for the rest of the window.
      if (!this.withinRate(client.id)) return;
      const type = message.type;
      // Nothing is kept for a socket that cannot be authorized: a token that no
      // longer verifies ends every subscription and watch it holds, so no
      // transcript or notice reaches it after this not_found.
      if (!client.userId || !client.tokenValid()) {
        this.onClientClosed(client.id);
        if (type === 'call_supervision:subscribe') this.deny(client, { callId: message.callId }, 'not_found');
        else if (type === 'call_supervision:watch_patient') this.deny(client, { patientId: message.patientId }, 'not_found');
        return;
      }
      const keys = Object.keys(message);
      switch (type) {
        case 'call_supervision:unsubscribe':
          if (isUuid(message.callId)) {
            this.cancelIntent(client.id, 'call', message.callId);
            this.drop(client.id, message.callId);
          }
          return;
        case 'call_supervision:subscribe': {
          if (keys.some((k) => k !== 'type' && k !== 'callId' && k !== 'afterCursor')) return this.deny(client, { callId: message.callId }, 'bad_request');
          const callId = message.callId;
          const after = message.afterCursor === undefined ? 0 : message.afterCursor;
          if (!isUuid(callId) || typeof after !== 'number' || !Number.isInteger(after) || after < 0) {
            return this.deny(client, { callId }, 'bad_request');
          }
          return await this.subscribe(client, callId, after);
        }
        case 'call_supervision:watch_patient': {
          const patientId = message.patientId;
          if (keys.some((k) => k !== 'type' && k !== 'patientId') || !isUuid(patientId)) {
            return this.deny(client, { patientId }, 'bad_request');
          }
          return await this.watchPatient(client, patientId);
        }
        case 'call_supervision:unwatch_patient':
          if (isUuid(message.patientId)) {
            this.cancelIntent(client.id, 'patient', message.patientId);
            this.unwatch(client.id, message.patientId);
          }
          return;
        default:
          return this.deny(client, { callId: message.callId }, 'bad_request');
      }
    } catch {
      // subscribe and watchPatient clean up after themselves; this is only a reply.
      this.deny(client, { callId: message?.callId }, 'not_found');
    }
  }

  private async loadAllowedActor(client: SupervisionSocketClient): Promise<SupervisionActor | null> {
    if (!client.userId || !client.tokenValid()) return null;
    const actor = await this.deps.loadActor(client.userId);
    if (!actor || !(actor.role === 'admin' || actor.role === 'case_manager')) return null;
    return actor;
  }

  private async authorize(client: SupervisionSocketClient, callId: string): Promise<{ actor: SupervisionActor; call: NonNullable<Awaited<ReturnType<CallSupervisionStore['findSupervisedCallById']>>> } | null> {
    const actor = await this.loadAllowedActor(client);
    if (!actor) return null;
    const call = await this.deps.store.findSupervisedCallById(callId);
    if (!call || !canViewCall(actor, call)) return null;
    if (!(await this.deps.patientVisibleFor(actor, call.patientId))) return null;
    return { actor, call };
  }

  private async subscribe(client: SupervisionSocketClient, callId: string, afterCursor: number): Promise<void> {
    // A socket that is not reading what it was sent gets no snapshot (it can refetch over REST).
    if (client.bufferedAmount() > HARD_BUFFER_BYTES) return;
    if (!this.enterFlight(client.id)) return this.deny(client, { callId }, 'too_many');
    const intent = this.begin(client.id, 'call', callId);
    let own: (() => void) | null = null;
    let subscription: Subscription | null = null;
    // This attempt's registration is still the one in force (no close, unsubscribe,
    // newer subscribe, recheck or token gate since): only then may it send.
    const stillOwn = () =>
      client.isOpen() && this.stillWanted(client.id, 'call', callId, intent) && this.byClient.get(client.id)?.subs.get(callId) === subscription;
    try {
      const authorized = await this.authorize(client, callId);
      if (!authorized) {
        // Only the newest attempt speaks for the socket: it leaves nothing streaming.
        if (this.stillWanted(client.id, 'call', callId, intent)) {
          this.drop(client.id, callId);
          this.deps.log('call_supervision.subscription_denied', { clientId: client.id, callId });
          this.deny(client, { callId }, 'not_found');
        }
        return;
      }
      // The socket closed, or the client unsubscribed or subscribed again, while
      // this was being authorized: the newer intent wins, nothing registers here.
      if (!client.isOpen() || !this.stillWanted(client.id, 'call', callId, intent)) return;
      const { actor } = authorized;
      const entry = this.entryFor(client);
      const existing = entry.subs.get(callId);
      if (existing) existing.unsubscribe();
      else if (entry.subs.size >= MAX_SUBSCRIPTIONS_PER_CLIENT) {
        this.forgetIfEmpty(client.id);
        return this.deny(client, { callId }, 'too_many');
      }

      const subscriberId = `${client.id}:${callId}`;
      const unsubscribe = this.deps.hub.subscribe(callId, {
        id: subscriberId,
        canTakePartial: () => client.isOpen() && client.bufferedAmount() < SOFT_BUFFER_BYTES,
        deliver: (event: SupervisionServerEvent) => {
          if (!client.isOpen()) return false;
          if (client.bufferedAmount() > HARD_BUFFER_BYTES) {
            this.resync(client, callId, 'backpressure');
            return false;
          }
          client.send({ type: 'call_supervision:event', data: event, timestamp: this.deps.now().toISOString() });
          return true;
        },
      });
      own = unsubscribe;
      subscription = { callId, actor, unsubscribe, ready: false, dirty: false };
      entry.subs.set(callId, subscription);

      // Read the row AFTER the registration, so no change can fall between the
      // snapshot and the live stream; call views wait until the snapshot is sent.
      const call = await this.deps.store.findSupervisedCallById(callId);
      if (!call || !canViewCall(actor, call)) {
        this.dropOwn(client.id, callId, own);
        if (this.stillWanted(client.id, 'call', callId, intent)) this.deny(client, { callId }, 'not_found');
        return;
      }
      const view = await buildCallView(call, actor, this.deps);
      const page: SupervisionTranscriptPage = view.permissions.viewTranscript
        ? await buildTranscriptPage(call.id, afterCursor, 200, this.deps)
        : { callId: call.id, afterCursor, lastCursor: view.lastCursor, turns: [], hasMore: false, partials: [] };
      if (!stillOwn()) {
        // Closed, left, re-checked or replaced while the snapshot was read: drop what this attempt registered.
        this.dropOwn(client.id, callId, own);
        return;
      }
      if (view.permissions.viewTranscript) await auditTranscriptView(call, actor, 'socket', this.deps);
      if (!stillOwn()) {
        this.dropOwn(client.id, callId, own);
        return;
      }
      if (client.bufferedAmount() > HARD_BUFFER_BYTES) {
        this.dropOwn(client.id, callId, own);
        this.resync(client, callId, 'backpressure');
        return;
      }
      client.send({ type: 'call_supervision:snapshot', data: { callId: call.id, call: view, page }, timestamp: this.deps.now().toISOString() });
      subscription.ready = true;
      if (subscription.dirty) {
        // A change arrived while the snapshot was built: send a fresh view after it.
        subscription.dirty = false;
        this.schedulePush(callId);
      }
      this.deps.log('call_supervision.subscribed', { clientId: client.id, callId: call.id, afterCursor });
    } catch {
      if (this.stillWanted(client.id, 'call', callId, intent)) {
        // The newest attempt failed: nothing may stream for this call.
        this.drop(client.id, callId);
        this.deny(client, { callId }, 'not_found');
      } else {
        // A newer attempt (or an unsubscribe) took over: undo only this one's registration.
        this.dropOwn(client.id, callId, own);
      }
    } finally {
      this.settle(client.id, 'call', callId, intent);
      this.leaveFlight(client.id);
    }
  }

  private async authorizeWatch(client: SupervisionSocketClient, patientId: string): Promise<SupervisionActor | null> {
    const actor = await this.loadAllowedActor(client);
    if (!actor) return null;
    return (await this.deps.patientVisibleFor(actor, patientId)) ? actor : null;
  }

  private async watchPatient(client: SupervisionSocketClient, patientId: string): Promise<void> {
    if (!this.enterFlight(client.id)) return this.deny(client, { patientId }, 'too_many');
    const intent = this.begin(client.id, 'patient', patientId);
    try {
      const actor = await this.authorizeWatch(client, patientId);
      if (!actor) {
        if (this.stillWanted(client.id, 'patient', patientId, intent)) {
          this.unwatch(client.id, patientId);
          this.deps.log('call_supervision.watch_denied', { clientId: client.id, patientId });
          this.deny(client, { patientId }, 'not_found');
        }
        return;
      }
      if (!client.isOpen() || !this.stillWanted(client.id, 'patient', patientId, intent)) return;
      const entry = this.entryFor(client);
      if (!entry.watches.has(patientId) && entry.watches.size >= MAX_PATIENT_WATCHES_PER_CLIENT) {
        this.forgetIfEmpty(client.id);
        return this.deny(client, { patientId }, 'too_many');
      }
      entry.watches.set(patientId, actor);
      this.deps.log('call_supervision.watching', { clientId: client.id, patientId });
    } catch {
      if (this.stillWanted(client.id, 'patient', patientId, intent)) {
        this.unwatch(client.id, patientId);
        this.deny(client, { patientId }, 'not_found');
      }
    } finally {
      this.settle(client.id, 'patient', patientId, intent);
      this.leaveFlight(client.id);
    }
  }

  private unwatch(clientId: string, patientId: string): void {
    const entry = this.byClient.get(clientId);
    if (!entry) return;
    entry.watches.delete(patientId);
    this.forgetIfEmpty(clientId);
  }

  private resync(client: SupervisionSocketClient, callId: string, reason: 'backpressure' | 'access_rechecked' | 'server'): void {
    const entry = this.byClient.get(client.id);
    entry?.subs.delete(callId);
    if (client.isOpen() && client.bufferedAmount() <= HARD_BUFFER_BYTES * 2) {
      client.send({ type: 'call_supervision:event', data: { kind: 'resync', callId, reason }, timestamp: this.deps.now().toISOString() });
    }
  }

  private drop(clientId: string, callId: string): void {
    const entry = this.byClient.get(clientId);
    const sub = entry?.subs.get(callId);
    if (!entry || !sub) return;
    sub.unsubscribe();
    entry.subs.delete(callId);
    this.forgetIfEmpty(clientId);
  }

  /** Drop the call's subscription only if it is the one this attempt registered. */
  private dropOwn(clientId: string, callId: string, own: (() => void) | null): void {
    if (!own) return;
    const entry = this.byClient.get(clientId);
    if (entry?.subs.get(callId)?.unsubscribe === own) this.drop(clientId, callId);
  }

  onClientClosed(clientId: string): void {
    this.intents.delete(clientId);
    this.inFlight.delete(clientId);
    this.messageWindow.delete(clientId);
    const entry = this.byClient.get(clientId);
    if (!entry) return;
    for (const sub of entry.subs.values()) sub.unsubscribe();
    this.byClient.delete(clientId);
  }

  private hasWatchers(): boolean {
    for (const entry of this.byClient.values()) if (entry.watches.size > 0) return true;
    return false;
  }

  /**
   * The call changed (status, questions, handoff): send each subscriber its
   * own view, and each watcher of the call's patient an ids-only notice. Each
   * send re-checks that the subscription is still the current one (a recheck,
   * an unsubscribe or a re-subscribe may have replaced it during the reads).
   */
  private async pushCallChanged(callId: string): Promise<void> {
    try {
      const targets: Array<{ entry: ClientEntry; sub: Subscription }> = [];
      for (const entry of this.byClient.values()) {
        const sub = entry.subs.get(callId);
        if (sub) targets.push({ entry, sub });
      }
      const watchedPatient = this.deps.hub.patientOf(callId);
      const anyWatcher = watchedPatient ? [...this.byClient.values()].some((e) => e.watches.has(watchedPatient)) : this.hasWatchers();
      if (targets.length === 0 && !anyWatcher) return;
      const call = await this.deps.store.findSupervisedCallById(callId);
      if (!call) return;
      for (const { entry, sub } of targets) {
        const client = entry.client;
        const current = () => this.byClient.get(client.id) === entry && entry.subs.get(callId) === sub;
        if (!current() || !client.isOpen()) continue;
        if (!sub.ready) {
          // Its snapshot is still being built: send a fresh view right after it.
          sub.dirty = true;
          continue;
        }
        if (client.bufferedAmount() > HARD_BUFFER_BYTES) {
          // Too far behind for another full view: drop it and let the client refetch.
          sub.unsubscribe();
          this.resync(client, callId, 'backpressure');
          this.forgetIfEmpty(client.id);
          continue;
        }
        const view = await buildCallView(call, sub.actor, this.deps);
        if (!current() || !client.isOpen()) continue;
        client.send({
          type: 'call_supervision:event',
          data: { kind: 'call', callId, organizationId: call.organizationId, patientId: call.patientId, call: view },
          timestamp: this.deps.now().toISOString(),
        });
      }
      for (const entry of this.byClient.values()) {
        const actor = entry.watches.get(call.patientId);
        const client = entry.client;
        if (!actor || !client.isOpen() || client.bufferedAmount() > HARD_BUFFER_BYTES || !canViewCall(actor, call)) continue;
        client.send({
          type: 'call_supervision:patient_calls_changed',
          data: { patientId: call.patientId, callId: call.id },
          timestamp: this.deps.now().toISOString(),
        });
      }
    } catch {
      // A failed push is recovered by the card's poll.
    }
  }

  /** Re-authorize every live subscription and watch (token expiry, role or membership change, closed sockets). */
  async recheckAll(): Promise<number> {
    let dropped = 0;
    for (const entry of [...this.byClient.values()]) {
      if (!entry.client.isOpen()) {
        dropped += entry.subs.size + entry.watches.size;
        this.onClientClosed(entry.client.id);
        continue;
      }
      for (const sub of [...entry.subs.values()]) {
        const authorized = await this.authorize(entry.client, sub.callId).catch(() => null);
        // Replaced meanwhile (unsubscribe or re-subscribe): that one decides.
        if (entry.subs.get(sub.callId) !== sub) continue;
        if (!authorized) {
          sub.unsubscribe();
          entry.subs.delete(sub.callId);
          this.deny(entry.client, { callId: sub.callId }, 'not_found');
          dropped += 1;
        } else {
          sub.actor = authorized.actor;
        }
      }
      for (const [patientId, previous] of [...entry.watches.entries()]) {
        const actor = await this.authorizeWatch(entry.client, patientId).catch(() => null);
        if (entry.watches.get(patientId) !== previous) continue;
        if (!actor) {
          entry.watches.delete(patientId);
          this.deny(entry.client, { patientId }, 'not_found');
          dropped += 1;
        } else {
          entry.watches.set(patientId, actor);
        }
      }
      if (this.byClient.get(entry.client.id) === entry) this.forgetIfEmpty(entry.client.id);
    }
    return dropped;
  }

  subscriptionCount(): number {
    let count = 0;
    for (const entry of this.byClient.values()) count += entry.subs.size;
    return count;
  }

  watchCount(): number {
    let count = 0;
    for (const entry of this.byClient.values()) count += entry.watches.size;
    return count;
  }

  /** Race-tracking keys held right now (test seam; only in-flight attempts hold one). */
  pendingIntentCount(): number {
    let count = 0;
    for (const mine of this.intents.values()) count += mine.size;
    return count;
  }
}
