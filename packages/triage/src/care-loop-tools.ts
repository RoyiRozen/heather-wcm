/**
 * Care loops in the conversation (close the loop, C6.2; FEATURE_CARE_LOOPS).
 *
 * Two tools and one context block, for care-loops LANE patients only
 * (isCareLoopsLanePatient: flag → enrolled → org enabled → has loops). A tool
 * schema is prompt surface, so these are never in getPatientFacingAITools():
 * each per-patient call site appends them explicitly when the lane is known,
 * the way the ED-only teach-back tool rides on ED calls. Every other patient's
 * tool list and prompt stay byte-identical.
 *
 *   get_discharge_plan_status → the agenda block (what is done, what we need)
 *   record_loop_update        → the patient's own report, as patient_report
 *                               evidence on the matching open loop. It marks the
 *                               open ask answered; the ladder decides whether the
 *                               report closes the loop (closed_reported), and
 *                               'doesnt_need' only records the choice (a person
 *                               decides whether to waive). Never throws.
 *
 * Repositories are imported lazily so this module loads without a DATABASE_URL.
 */
import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import { createLogger } from '../../common/src/logger';
import type { CareLoop, CareLoopKind } from '../../storage/src/schema';
import { buildLoopAgendaBlock, type AgendaLoop } from './care-loop-agenda';
import { PATIENT_LOOP_UPDATES, type PatientLoopUpdate } from './care-loop-details';
import type { CareLoopLanguage } from './care-loop-kinds';

const logger = createLogger('care-loop-tools');

export const DISCHARGE_PLAN_STATUS_TOOL_NAME = 'get_discharge_plan_status';
export const RECORD_LOOP_UPDATE_TOOL_NAME = 'record_loop_update';
export const CARE_LOOP_TOOL_NAMES: ReadonlySet<string> = new Set([DISCHARGE_PLAN_STATUS_TOOL_NAME, RECORD_LOOP_UPDATE_TOOL_NAME]);

/** Which loop kind each patient update speaks to ('doesnt_need' needs loopKind). */
export const UPDATE_KINDS: Record<Exclude<PatientLoopUpdate, 'doesnt_need'>, CareLoopKind> = {
  has_medicine: 'prescription_fill',
  picked_up: 'prescription_fill',
  nurse_came: 'home_health_start',
  equipment_arrived: 'dme_delivery',
  has_ride: 'transport',
  attended_visit: 'followup_visit',
};

const LOOP_KIND_ENUM: CareLoopKind[] = [
  'followup_visit',
  'prescription_fill',
  'prior_auth',
  'referral_received',
  'dme_delivery',
  'home_health_start',
  'pending_result',
  'records_to_pcp',
  'coverage_active',
  'transport',
];

export function getCareLoopChatTools(): ChatCompletionTool[] {
  return [
    {
      type: 'function',
      function: {
        name: DISCHARGE_PLAN_STATUS_TOOL_NAME,
        description:
          "Get what is already done for the patient's discharge plan and what, if anything, you still need from them. Use it when the patient asks where things stand.",
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: RECORD_LOOP_UPDATE_TOOL_NAME,
        description:
          "Record what the patient tells you about a discharge-plan item in their own words (they picked up the medicine, the nurse came, the equipment arrived, they have a ride, they went to the visit, or they do not need this help). Call once per item, then do not ask about it again.",
        parameters: {
          type: 'object',
          properties: {
            update: { type: 'string', enum: [...PATIENT_LOOP_UPDATES] },
            loopKind: { type: 'string', enum: LOOP_KIND_ENUM, description: "Which item, when update is 'doesnt_need'." },
            note: { type: 'string', description: 'A few words, no names or numbers.' },
          },
          required: ['update'],
          additionalProperties: false,
        },
      },
    },
  ];
}

/** Realtime (voice) shape of the same two tools. */
export function getCareLoopRealtimeTools(): Array<{ type: 'function'; name: string; description: string; parameters: Record<string, unknown> }> {
  return getCareLoopChatTools().map((tool) => ({
    type: 'function' as const,
    name: tool.function.name,
    description: tool.function.description ?? '',
    parameters: (tool.function.parameters ?? {}) as Record<string, unknown>,
  }));
}

const VOICE_LEAD =
  'Before goodbye, tell the patient what is done in one or two sentences, then ask the NEED questions one at a time. Do not list IN PROGRESS items unless asked. When the patient says they already did something, call record_loop_update and do not ask about it again. Never say an item is confirmed unless it is under DONE.';
const SMS_LEAD =
  'If it fits this conversation, tell the patient what is done in one sentence and ask at most one NEED question per text. Do not list IN PROGRESS items unless asked. When the patient says they already did something, call record_loop_update and do not ask about it again.';

export interface CareLoopConversationContext {
  /** The raw agenda (what get_discharge_plan_status returns). */
  agendaBlock: string;
  /** Wrapped for the prompt; '' when there is nothing to tell or ask. */
  promptBlock: string;
}

export interface CareLoopContextDeps {
  isOnLane(patientId: string): Promise<boolean>;
  listLoops(patientId: string): Promise<CareLoop[]>;
}

async function defaultContextDeps(): Promise<CareLoopContextDeps> {
  const [lane, { careLoopRepository }] = await Promise.all([
    import('../../storage/src/lib/care-loops-lane'),
    import('../../storage/src/repositories/care-loop-repository'),
  ]);
  return { isOnLane: (id) => lane.isCareLoopsLanePatient(id), listLoops: (id) => careLoopRepository.listByPatient(id) };
}

/** The last completed contact, as the post-contact pass recorded it on the loops. */
export function lastContactAt(loops: Pick<CareLoop, 'attempts'>[]): Date | null {
  let latest = 0;
  for (const loop of loops) {
    for (const attempt of loop.attempts ?? []) {
      if (attempt.rung !== 'post_contact') continue;
      const t = new Date(attempt.at).getTime();
      if (t > latest) latest = t;
    }
  }
  return latest ? new Date(latest) : null;
}

export function toAgendaLoop(loop: CareLoop): AgendaLoop {
  return {
    id: loop.id,
    kind: loop.kind,
    status: loop.status,
    closure: loop.closure ? { verifiedBy: loop.closure.verifiedBy, evidenceKey: loop.closure.evidenceKey } : null,
    closedAt: loop.closedAt,
    details: loop.details ?? {},
    titleParams: loop.titleParams ?? {},
  };
}

/**
 * The lane check + agenda for one conversation. Null when the patient is not on
 * the lane (flag off → no I/O at all). Never throws.
 */
export async function loadCareLoopConversationContext(
  patientId: string | null | undefined,
  options: { channel: 'voice' | 'sms'; language?: string | null; timeZone?: string; now?: Date },
  depsOverride: Partial<CareLoopContextDeps> = {}
): Promise<CareLoopConversationContext | null> {
  if (!patientId) return null;
  try {
    const { isCareLoopsFlagOn } = await import('../../storage/src/lib/care-loops-lane');
    if (!depsOverride.isOnLane && !isCareLoopsFlagOn()) return null;
    const deps = { ...(depsOverride.isOnLane && depsOverride.listLoops ? {} : await defaultContextDeps()), ...depsOverride } as CareLoopContextDeps;
    if (!(await deps.isOnLane(patientId))) return null;
    const loops = await deps.listLoops(patientId);
    const language: CareLoopLanguage = (options.language ?? 'en').toLowerCase().startsWith('es') ? 'es' : 'en';
    const agendaBlock = buildLoopAgendaBlock(
      loops.map(toAgendaLoop),
      { language, since: lastContactAt(loops), timeZone: options.timeZone },
      options.now ?? new Date()
    );
    const lead = options.channel === 'voice' ? VOICE_LEAD : SMS_LEAD;
    return { agendaBlock, promptBlock: agendaBlock ? `=== DISCHARGE PLAN ===\n${lead}\n${agendaBlock}` : '' };
  } catch (error) {
    logger.warn('Failed to load the care-loop conversation context', { patientId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

export async function handleGetDischargePlanStatus(
  input: { patientId: string; language?: string | null; timeZone?: string; now?: Date },
  depsOverride: Partial<CareLoopContextDeps> = {}
): Promise<{ status: string }> {
  const context = await loadCareLoopConversationContext(input.patientId, { channel: 'sms', language: input.language, timeZone: input.timeZone, now: input.now }, depsOverride);
  return { status: context?.agendaBlock || 'Nothing is open on the discharge plan right now.' };
}

export interface RecordLoopUpdateDeps extends CareLoopContextDeps {
  applyEvidence: typeof import('./care-loop-state').applyLoopEvidence;
}

export type RecordLoopUpdateResult = { recorded: true; loopKind: CareLoopKind; message: string } | { recorded: false; message: string };

/** Parse and validate the tool arguments. */
export function parseLoopUpdateArgs(raw: string | object): { update: PatientLoopUpdate; loopKind: CareLoopKind | null } | { error: string } {
  let args: Record<string, unknown>;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw ?? {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: 'arguments must be an object' };
    args = parsed as Record<string, unknown>;
  } catch {
    return { error: 'arguments must be valid JSON' };
  }
  if (!PATIENT_LOOP_UPDATES.includes(args.update as PatientLoopUpdate)) return { error: 'unknown update' };
  const update = args.update as PatientLoopUpdate;
  const loopKind = LOOP_KIND_ENUM.includes(args.loopKind as CareLoopKind) ? (args.loopKind as CareLoopKind) : null;
  if (update === 'doesnt_need' && !loopKind) return { error: "loopKind is required for 'doesnt_need'" };
  return { update, loopKind };
}

const WORKABLE = new Set(['open', 'working', 'waiting_external']);

/** Record the patient's own report on the matching open loop. Never throws. */
export async function handleRecordLoopUpdate(
  input: { patientId: string; args: string | object; channel: 'voice' | 'sms' | 'web'; now?: Date },
  depsOverride: Partial<RecordLoopUpdateDeps> = {}
): Promise<RecordLoopUpdateResult> {
  try {
    const parsed = parseLoopUpdateArgs(input.args);
    if ('error' in parsed) return { recorded: false, message: `Not recorded: ${parsed.error}.` };
    const deps = {
      ...(depsOverride.isOnLane && depsOverride.listLoops ? {} : await defaultContextDeps()),
      ...(depsOverride.applyEvidence ? {} : { applyEvidence: (await import('./care-loop-state')).applyLoopEvidence }),
      ...depsOverride,
    } as RecordLoopUpdateDeps;
    if (!(await deps.isOnLane(input.patientId))) return { recorded: false, message: 'Not recorded: no discharge plan is being tracked.' };

    const kind = parsed.update === 'doesnt_need' ? parsed.loopKind! : parsed.loopKind ?? UPDATE_KINDS[parsed.update];
    const candidates = (await deps.listLoops(input.patientId))
      .filter((l) => l.kind === kind && WORKABLE.has(l.status))
      // The loop with an open ask first, then the oldest.
      .sort((a, b) => Number(Boolean(b.details?.ask && !(b.details.ask as { answeredAt?: string }).answeredAt)) - Number(Boolean(a.details?.ask && !(a.details.ask as { answeredAt?: string }).answeredAt)) || a.createdAt.getTime() - b.createdAt.getTime());
    const loop = candidates[0];
    if (!loop) return { recorded: false, message: 'Not recorded: there is no open item like that. Thank the patient and move on.' };

    const result = await deps.applyEvidence({
      loopId: loop.id,
      evidence: { source: 'patient_report', key: `patient_said_${parsed.update}`, closes: false, update: parsed.update, channel: input.channel, at: input.now },
    });
    if (!result.ok) {
      logger.warn('record_loop_update not applied', { loopId: loop.id, reason: result.reason });
      return { recorded: false, message: 'Not recorded. Thank the patient and move on.' };
    }
    logger.info('Patient loop update recorded', { callflowEvent: 'care_loop.patient_update', loopId: loop.id, kind: loop.kind, update: parsed.update, channel: input.channel });
    return {
      recorded: true,
      loopKind: loop.kind,
      message:
        parsed.update === 'doesnt_need'
          ? 'Recorded that the patient does not need this help. Say you will let the care team know. Do not ask about it again.'
          : 'Recorded. Thank the patient in a few words. Do not ask about this item again, and do not call it confirmed.',
    };
  } catch (error) {
    logger.error('record_loop_update failed', error, { patientId: input.patientId });
    return { recorded: false, message: 'Not recorded. Thank the patient and move on.' };
  }
}
