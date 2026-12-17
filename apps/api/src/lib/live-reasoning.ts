/**
 * Live reasoning pane publisher (ADD-G G4, FEATURE_ED_TRANSITIONS, off by
 * default).
 *
 * During a live ED call the patient page can show, beside the transcript, what
 * Heather NOTICED, what TIER she put it in, and what she will do NEXT. This
 * module is the only thing that turns those moments into
 * `reasoning:event` dashboard messages.
 *
 * Three rules make the pane trustworthy rather than decorative:
 *
 *   1. NO EXTRA MODEL CALL. Every line comes from something that already
 *      happened — a `heather_actions` row, an escalation, a tool turn. The
 *      pane narrates nothing; it renders the record as it is written.
 *   2. THE TEXT IS THE STORED TEXT. Where a `heather_actions` row exists, the
 *      line's `text` is that row's `summary`, byte for byte. That is why the
 *      action-derived path hangs off `setHeatherActionListener` at the WRITER
 *      rather than off the many call sites that record actions: the pane and
 *      the record cannot disagree, whichever site wrote the row. Lines with no
 *      action row (a teach-back partial, the "no escalation criteria met"
 *      tier) are built here, from the tool's own arguments, and never from an
 *      inference about the patient.
 *   3. IT CAN NEVER COST A CALL. Every publish is fire-and-forget behind a
 *      try/catch, gated on the flag, and the emitter is a plain in-process
 *      EventEmitter the dashboard WebSocket already listens on. A pane is a
 *      view.
 *
 * PHI: `findActionPhiViolation` — the same rule the action writer enforces —
 * runs on every line before it leaves this module, including the ones built
 * here from tool arguments. A pane is a renderer, and de-identification that
 * only holds at the writer is one new renderer away from failing.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import { findActionPhiViolation } from '../../../../packages/triage/src/heather-actions';
import type { HeatherAction, HeatherActionKind } from '../../../../packages/storage/src/schema';
import { isFeatureEnabled } from './feature-flags';

const logger = createLogger('live-reasoning');

/** The three stacked lists of the pane, in the order they are shown. */
export type ReasoningKind = 'noticed' | 'tier' | 'next';

export interface ReasoningEvent {
  patientId: string;
  transcriptId: string | null;
  /** ISO timestamp of the moment, not of the publish. */
  at: string;
  kind: ReasoningKind;
  text: string;
  /** Org isolation: the dashboard WS filters each connection on this. */
  organizationId?: string | null;
}

/**
 * Which action kinds land in which list.
 *
 * `found` is the finding itself — what Heather noticed. Everything she then
 * DID (`routed`, `texted`, `booked`, `explained`, …) and every exception she
 * handed to a human is a NEXT: the pane's third column answers "what happens
 * now", and a handoff is the most consequential answer it can carry.
 *
 * `paged` is a NEXT too, and deliberately so. It looks like a tier moment —
 * its summary names the level — but the Tier column already has an owner: the
 * `escalation:created` seam publishes `escalationTierText(level, reason)` for
 * the very same escalation, from the same moment. Mapping `paged` to `tier`
 * put two near-identical tier lines in the pane for one escalation. Paging the
 * care team is an ACTION Heather took, so it belongs in Next; the Tier column
 * keeps exactly one line per escalation, written by the escalation seam.
 */
const KIND_BY_ACTION: Readonly<Record<HeatherActionKind, ReasoningKind>> = {
  found: 'noticed',
  explained: 'next',
  confirmed: 'next',
  routed: 'next',
  texted: 'next',
  booked: 'next',
  rescheduled: 'next',
  verified: 'next',
  paged: 'next',
  handoff: 'next',
  closed: 'next',
};

/** The line an escalation contributes: its tier, in the pane's words. */
export function escalationTierText(level: string | null | undefined, reason?: string | null): string {
  const normalized = String(level ?? '').trim().toLowerCase();
  const label =
    normalized === 'emergency'
      ? 'Emergency tier'
      : normalized === 'urgent'
        ? 'Urgent tier'
        : normalized === 'routine'
          ? 'Routine tier'
          : normalized
            ? `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)} tier`
            : 'Escalation raised';
  const detail = typeof reason === 'string' ? reason.trim() : '';
  return detail ? `${label}: ${detail}` : label;
}

/**
 * The tier line for a symptom that did NOT escalate.
 *
 * Saying nothing here would be the misleading choice: an empty Tier column
 * during a call where a symptom was just recorded reads as "the system has not
 * decided yet", when in fact it has.
 */
export const NO_ESCALATION_TIER_TEXT = 'No escalation criteria met';

/**
 * The noticed line for a teach-back item the patient could not say back.
 * `correct` produces nothing — the pane is for what needs attention.
 */
export function teachBackNoticedText(
  itemKey: string,
  outcome: string,
  reTaught?: boolean
): string | null {
  if (outcome !== 'partial' && outcome !== 'incorrect') return null;
  const item = String(itemKey ?? '')
    .replace(/_/g, ' ')
    .trim();
  if (!item) return null;
  const state = outcome === 'partial' ? 'only partly said back' : 'could not be said back';
  return `Teach-back: ${item} ${state}${reTaught ? ' after a re-teach' : ''}`;
}

/**
 * Turn a persisted `heather_actions` row into a pane line, or null when the
 * row is not one the pane shows. The text is the row's stored `summary`,
 * never a rewrite of it.
 */
export function reasoningEventFromAction(action: HeatherAction): ReasoningEvent | null {
  const kind = KIND_BY_ACTION[action.kind];
  if (!kind) return null;
  const text = String(action.summary ?? '').trim();
  if (!text) return null;
  return {
    patientId: action.patientId,
    transcriptId: action.transcriptId ?? null,
    at: (action.at instanceof Date ? action.at : new Date(action.at ?? Date.now())).toISOString(),
    kind,
    text,
  };
}

/* ------------------------------------------------------------------ */
/* Emitter plumbing                                                     */
/* ------------------------------------------------------------------ */

type Emitter = { emit: (event: string, payload: unknown) => void };

let dashboardEmitter: Emitter | null = null;

/** Called once from server.ts with the dashboard WebSocket's event emitter. */
export function setLiveReasoningEmitter(emitter: Emitter | null): void {
  dashboardEmitter = emitter;
}

/**
 * Resolve the patient's organization for WS scoping. Best effort: a lookup
 * failure publishes with a null org, which an isolated client simply does not
 * receive — the conservative direction.
 */
async function resolveOrganizationId(patientId: string): Promise<string | null> {
  try {
    const { patientRepository } = await import(
      '../../../../packages/storage/src/repositories/patient-repository'
    );
    const patient = await patientRepository.findById(patientId);
    return patient?.organizationId ?? null;
  } catch {
    return null;
  }
}

/**
 * Publish ONE pane line. Flag-gated, PHI-guarded, fire-and-forget: this
 * function resolves rather than rejecting, so `void publishReasoningEvent(...)`
 * is safe at every call site.
 */
export async function publishReasoningEvent(event: ReasoningEvent): Promise<boolean> {
  try {
    if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) return false;
    if (!dashboardEmitter || !event.patientId || !event.text) return false;

    // The writer's own rule, applied again at the renderer.
    const violation = findActionPhiViolation({ summary: event.text });
    if (violation) {
      logger.error('Refused a reasoning line whose text carried PHI', {
        patientId: event.patientId,
        kind: event.kind,
        reason: violation.reason,
      });
      return false;
    }

    const organizationId =
      event.organizationId !== undefined
        ? event.organizationId
        : await resolveOrganizationId(event.patientId);

    dashboardEmitter.emit('reasoning:event', { ...event, organizationId });
    return true;
  } catch (error) {
    logger.warn('Failed to publish a live reasoning event (non-blocking)', {
      patientId: event.patientId,
      kind: event.kind,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Convenience: build the line from its parts and publish it. */
export function publishReasoningLine(input: {
  patientId: string;
  transcriptId?: string | null;
  kind: ReasoningKind;
  text: string;
  at?: Date;
  organizationId?: string | null;
}): void {
  void publishReasoningEvent({
    patientId: input.patientId,
    transcriptId: input.transcriptId ?? null,
    at: (input.at ?? new Date()).toISOString(),
    kind: input.kind,
    text: input.text,
    ...(input.organizationId !== undefined ? { organizationId: input.organizationId } : {}),
  });
}

/**
 * G2 — one teach-back item was scored during a live call.
 *
 * Publishes two things from one moment, both fire-and-forget and both
 * flag-gated:
 *   - `teach_back:result` so `ComprehensionCard` can update that item's row in
 *     place instead of waiting for the call to end;
 *   - a `noticed` reasoning line, but only for `partial` / `incorrect` — the
 *     pane is for what needs attention, and announcing every correct item
 *     would bury the one that matters.
 *
 * This is called from `startVoiceAsyncTeachBackResult` AFTER the repository
 * write resolves. It is synchronous and never throws, so the persistence
 * promise's shape is unchanged and the tool result never waits on it.
 */
export function emitTeachBackResult(input: {
  patientId: string;
  transcriptId: string | null;
  itemKey: string;
  outcome: string;
  attempts: number;
  reTaught: boolean;
}): void {
  try {
    if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) return;
    if (!dashboardEmitter || !input.patientId) return;

    void (async () => {
      try {
        const organizationId = await resolveOrganizationId(input.patientId);
        dashboardEmitter?.emit('teach_back:result', {
          patientId: input.patientId,
          transcriptId: input.transcriptId,
          itemKey: input.itemKey,
          outcome: input.outcome,
          attempts: input.attempts,
          reTaught: input.reTaught,
          at: new Date().toISOString(),
          organizationId,
        });

        const noticed = teachBackNoticedText(input.itemKey, input.outcome, input.reTaught);
        if (noticed) {
          publishReasoningLine({
            patientId: input.patientId,
            transcriptId: input.transcriptId,
            kind: 'noticed',
            text: noticed,
            organizationId,
          });
        }
      } catch (error) {
        logger.warn('Failed to emit a teach-back result (non-blocking)', {
          patientId: input.patientId,
          itemKey: input.itemKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
  } catch (error) {
    logger.warn('Failed to schedule a teach-back emit (non-blocking)', {
      patientId: input.patientId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The noticed line for a symptom recorded on a call. */
export function symptomNoticedText(symptom: string, trajectory?: string | null): string | null {
  const name = String(symptom ?? '').trim();
  if (!name) return null;
  const arc = String(trajectory ?? '').trim();
  return arc ? `Patient reported ${name} (${arc})` : `Patient reported ${name}`;
}

/**
 * G4 — a symptom was recorded on a call and NOTHING escalated.
 *
 * `log_symptom_report` refuses any severity above `watch`, so reaching it is
 * itself the tier decision: the pane says so in as many words rather than
 * leaving the Tier column empty, which would read as undecided.
 *
 * Synchronous, never throws; called after the observation write resolves.
 */
export function emitSymptomRecorded(input: {
  patientId: string;
  transcriptId: string | null;
  symptom: string;
  trajectory?: string | null;
}): void {
  try {
    if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) return;
    if (!dashboardEmitter || !input.patientId) return;

    void (async () => {
      try {
        const organizationId = await resolveOrganizationId(input.patientId);
        const noticed = symptomNoticedText(input.symptom, input.trajectory);
        if (noticed) {
          publishReasoningLine({
            patientId: input.patientId,
            transcriptId: input.transcriptId,
            kind: 'noticed',
            text: noticed,
            organizationId,
          });
        }
        publishReasoningLine({
          patientId: input.patientId,
          transcriptId: input.transcriptId,
          kind: 'tier',
          text: NO_ESCALATION_TIER_TEXT,
          organizationId,
        });
      } catch (error) {
        logger.warn('Failed to emit a symptom reasoning line (non-blocking)', {
          patientId: input.patientId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
  } catch (error) {
    logger.warn('Failed to schedule a symptom reasoning emit (non-blocking)', {
      patientId: input.patientId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/* ------------------------------------------------------------------ */
/* Registration                                                         */
/* ------------------------------------------------------------------ */

/**
 * Wire the pane to its three sources, once, at server start:
 *
 *   - every `heather_actions` row, through the writer's listener seam, so a
 *     line's text is the row's stored summary no matter which call site wrote
 *     it (and no matter which call sites are added later);
 *   - `escalation:created`, read-only, for the tier line;
 *   - the tool paths that have no action row, which call
 *     `publishReasoningLine` directly.
 *
 * Safe to call more than once: the action listener is last-writer-wins and
 * the escalation subscription is attached at most once.
 */
let escalationSubscribed = false;

export async function registerLiveReasoningPublisher(emitter: Emitter & {
  on?: (event: string, handler: (payload: unknown) => void) => void;
}): Promise<void> {
  setLiveReasoningEmitter(emitter);

  const { setHeatherActionListener } = await import(
    '../../../../packages/triage/src/heather-actions'
  );
  setHeatherActionListener((action) => {
    const event = reasoningEventFromAction(action);
    if (event) void publishReasoningEvent(event);
  });

  // Read-only reuse of the existing dashboard escalation seam: the tier line
  // is published from where `escalation:created` is already emitted, so
  // nothing in the escalation path itself changes.
  if (!escalationSubscribed && typeof emitter.on === 'function') {
    escalationSubscribed = true;
    emitter.on('escalation:created', (payload: unknown) => {
      try {
        const data = (payload ?? {}) as {
          patientId?: string;
          transcriptId?: string | null;
          level?: string | null;
          reason?: string | null;
          createdAt?: string | Date;
          organizationId?: string | null;
        };
        if (!data.patientId) return;
        // `reason` is model-written free text; the PHI guard in
        // publishReasoningEvent is what keeps it renderable.
        publishReasoningLine({
          patientId: data.patientId,
          transcriptId: data.transcriptId ?? null,
          kind: 'tier',
          text: escalationTierText(data.level, data.reason),
          at: data.createdAt ? new Date(data.createdAt) : new Date(),
          organizationId: data.organizationId ?? null,
        });
      } catch {
        // A view must never break the escalation broadcast it rides on.
      }
    });
  }

  logger.info('Live reasoning publisher registered (FEATURE_ED_TRANSITIONS gates every emit)');
}
