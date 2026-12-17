/**
 * Post-contact bookkeeping for care loops (close the loop, C5.5).
 *
 * runCareLoopsPostContact runs after EVERY reached voice call and SMS
 * conversation (fire-and-forget at the post-call call sites, like the ED
 * transitions pass). It never re-reads the transcript with a model: what the
 * patient said already reached the loops through the record_loop_update tool
 * (C6.2), which applies patient-report evidence and marks the open ask answered.
 *
 * Here, for each workable loop with an ask:
 *   - answered during this contact → the loop is due now, so the ladder moves on
 *     (the ask stays on the loop, marked answered, so it is never asked twice)
 *   - still open → it stays on the agenda; next check per the loop's policy
 * Then any registered post-contact hook runs (C7.3 registers the EHR write-back).
 * No-op unless FEATURE_CARE_LOOPS and the patient is on the care-loops lane.
 * Never throws.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import type { CareLoop } from '../../../../../packages/storage/src/schema';

const logger = createLogger('care-loops-post-contact');

export interface PostContactArgs {
  patientId: string;
  transcriptId?: string | null;
  channel: 'voice' | 'sms' | 'web';
  now?: Date;
}

export type PostContactHook = (args: Required<Pick<PostContactArgs, 'patientId' | 'channel'>> & { transcriptId: string | null; now: Date }) => Promise<void>;

const hooks: PostContactHook[] = [];

/** C7.3 registers the EHR write-back here. */
export function registerCareLoopPostContactHook(hook: PostContactHook): void {
  if (!hooks.includes(hook)) hooks.push(hook);
}

/** Test seam. */
export function clearCareLoopPostContactHooksForTests(): void {
  hooks.length = 0;
}

export interface PostContactDeps {
  isFlagOn(): boolean;
  isOnLane(patientId: string): Promise<boolean>;
  listLoops(patientId: string): Promise<CareLoop[]>;
  recheckHours(loop: CareLoop): Promise<number>;
  recordAttempt: typeof import('../../../../../packages/triage/src/care-loop-state').recordLoopAttempt;
}

export async function runCareLoopsPostContact(args: PostContactArgs, depsOverride: Partial<PostContactDeps> = {}): Promise<{ ran: boolean; answered: number; open: number }> {
  const result = { ran: false, answered: 0, open: 0 };
  try {
    const deps = { ...(await defaultPostContactDeps()), ...depsOverride } as PostContactDeps;
    if (!deps.isFlagOn() || !args.patientId) return result;
    if (!(await deps.isOnLane(args.patientId))) return result;
    result.ran = true;
    const now = args.now ?? new Date();
    for (const loop of await deps.listLoops(args.patientId)) {
      if (!['open', 'working', 'waiting_external'].includes(loop.status)) continue;
      const ask = loop.details?.ask as { key?: string; answeredAt?: string } | null | undefined;
      if (!ask?.key) continue;
      if (ask.answeredAt) {
        result.answered += 1;
        await deps.recordAttempt({ loopId: loop.id, rung: 'post_contact', outcome: 'ask_answered', note: ask.key, nextCheckAt: now, at: now });
      } else {
        result.open += 1;
        const hours = await deps.recheckHours(loop);
        await deps.recordAttempt({ loopId: loop.id, rung: 'post_contact', outcome: 'ask_open', note: ask.key, nextCheckAt: new Date(now.getTime() + hours * 3_600_000), at: now });
      }
    }
    for (const hook of hooks) {
      void hook({ patientId: args.patientId, channel: args.channel, transcriptId: args.transcriptId ?? null, now }).catch((error) =>
        logger.error('Care-loop post-contact hook failed', error, { patientId: args.patientId })
      );
    }
  } catch (error) {
    logger.error('Care-loop post-contact pass failed', error, { patientId: args.patientId });
  }
  return result;
}

async function defaultPostContactDeps(): Promise<PostContactDeps> {
  const [lane, { careLoopRepository }, policies, state] = await Promise.all([
    import('../../../../../packages/storage/src/lib/care-loops-lane'),
    import('../../../../../packages/storage/src/repositories/care-loop-repository'),
    import('../../../../../packages/triage/src/care-loop-policies'),
    import('../../../../../packages/triage/src/care-loop-state'),
  ]);
  return {
    isFlagOn: () => lane.isCareLoopsFlagOn(),
    isOnLane: (id) => lane.isCareLoopsLanePatient(id),
    listLoops: (id) => careLoopRepository.listByPatient(id),
    recheckHours: async (loop) => {
      try {
        return policies.policyFor(await policies.policiesForOrg(loop.organizationId), loop.kind).recheckEveryHours;
      } catch {
        return 24;
      }
    },
    recordAttempt: state.recordLoopAttempt,
  };
}
