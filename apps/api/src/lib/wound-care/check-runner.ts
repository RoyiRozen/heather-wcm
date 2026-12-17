/**
 * record_wound_check → decision → page and schedule (FEATURE_WOUND_CARE_PROTOCOL).
 *
 * THE ONLY SIDE EFFECTS of the wound check. The decision itself is pure
 * (`decideWoundCheck`); this runner:
 *   - pages a positive outcome ONLY through processEscalationToolCall
 *     (promptType from the decision, level 'urgent', a reason starting
 *     "[wound-check]" and the tree's careTeam line). Dedup does the rest.
 *   - adds the next call ONLY through patientProtocolRepository
 *     .addTouchpointToProtocol (daily cap, calling-window clamp), 10:00 AM
 *     patient-local, callVariant 'wound_care', and tags its definitionSnapshot
 *     with `woundCheck` so the next call (and any retry clone) knows the tree
 *     state. Skipped for an opted-out patient. A second complete record on the
 *     same call reuses the call it already scheduled.
 *   - at the call cap, opens ONE follow_up_call pending item instead.
 *   - returns what Heather says, filled from the tree and the paperwork.
 *
 * `incomplete` writes nothing and returns the tree's next question. Never
 * throws: a failure returns { error } and is logged.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { patientRepository } from '../../../../../packages/storage/src/repositories/patient-repository';
import { pendingItemRepository } from '../../../../../packages/storage/src/repositories/pending-item-repository';
import {
  DailyCallLimitError,
  patientProtocolRepository,
} from '../../../../../packages/storage/src/repositories/patient-protocol-repository';
import { WOUND_CARE_VARIANT } from '../../../../../packages/storage/src/lib/call-zero-touchpoint';
import {
  addLocalDaysAtHour,
  clampToCallWindow,
  DEFAULT_CALL_WINDOW,
  DEFAULT_PATIENT_TIMEZONE,
} from '../../../../../packages/storage/src/lib/local-time';
import { processEscalationToolCall } from '../../../../../packages/triage/src/escalation-detector';
import {
  decideWoundCheck,
  type WoundCheckAnswers,
  type WoundCheckDecision,
  type WoundCallPurpose,
  type YesNoUnsure,
} from '../../../../../packages/triage/src/wound-check-decision';
import { woundTreeQuestionText, type WoundTree } from '../../../../../packages/triage/src/wound-first-contact-tree';
import { isFeatureEnabled } from '../feature-flags';
import type { WoundCareCallInputs, WoundCareFacts } from '../wound-pathway-types';
import {
  readRunningWoundTouchpoint,
  readWoundCheckTag,
  resolveWoundCareInputs,
  WOUND_CHECK_SNAPSHOT_TAG,
  type RunningWoundTouchpoint,
  type WoundCheckSnapshotTag,
} from './context';
import { formatWoundCallDay } from './format';

const logger = createLogger('wound-care-check-runner');

export const WOUND_CHECK_REASON_PREFIX = '[wound-check]';
export const WOUND_FOLLOWUP_HANDOFF_PREFIX = '[Wound follow-up]';
export const WOUND_FOLLOWUP_HANDOFF_TEXT =
  'Wound follow-up has reached the call limit; a person should take it from here';
const NEXT_CALL_HOUR_LOCAL = 10;
const VISIT_WINDOW_HOURS = 72;

export type WoundCheckToolResult =
  | { outcome: 'incomplete'; askNext: string }
  | { outcome: 'emergency_911'; say: string }
  | {
      outcome: 'see_physician_48_72h' | 'unresolved_after_48h' | 'continue_and_call_in_7_days';
      say: string;
      findings: string[];
      nextCallDay: string | null;
      escalated: boolean;
      medsGap: 'none' | 'missed_doses' | 'antibiotic_not_started';
    }
  | { error: string };

/** Topics the router marks covered after a recorded check. */
export function woundCheckTopicsCovered(result: WoundCheckToolResult, args: Record<string, unknown>): Array<'symptoms' | 'meds'> {
  if (!('outcome' in result) || result.outcome === 'incomplete') return [];
  const topics: Array<'symptoms' | 'meds'> = ['symptoms'];
  if (typeof args.medsTaken === 'string') topics.push('meds');
  return topics;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

const YNU = new Set(['yes', 'no', 'unsure']);

export function parseWoundCheckArgs(
  args: Record<string, unknown>
): { ok: true; answers: WoundCheckAnswers; patientWords: string } | { ok: false; error: string } {
  const medsTaken = args.medsTaken;
  if (medsTaken !== 'yes' && medsTaken !== 'some' && medsTaken !== 'no') {
    return { ok: false, error: 'medsTaken must be yes, some or no' };
  }
  for (const key of ['newOrWorseRedness', 'newOrWorseSwelling', 'newOrWorsePain'] as const) {
    if (typeof args[key] !== 'string' || !YNU.has(args[key] as string)) {
      return { ok: false, error: `${key} must be yes, no or unsure` };
    }
  }
  for (const key of ['fever', 'pusOrBadSmell'] as const) {
    if (args[key] !== undefined && args[key] !== null && (typeof args[key] !== 'string' || !YNU.has(args[key] as string))) {
      return { ok: false, error: `${key} must be yes, no or unsure` };
    }
  }
  const temperature =
    typeof args.temperatureF === 'number' ? args.temperatureF : typeof args.temperatureF === 'string' ? Number(args.temperatureF) : undefined;
  const answers: WoundCheckAnswers = {
    medsTaken,
    newOrWorseRedness: args.newOrWorseRedness as YesNoUnsure,
    newOrWorseSwelling: args.newOrWorseSwelling as YesNoUnsure,
    newOrWorsePain: args.newOrWorsePain as YesNoUnsure,
    ...(typeof args.antibioticStarted === 'boolean' ? { antibioticStarted: args.antibioticStarted } : {}),
    ...(typeof args.fever === 'string' ? { fever: args.fever as YesNoUnsure } : {}),
    ...(temperature !== undefined && Number.isFinite(temperature) && temperature > 80 && temperature < 115
      ? { temperatureF: temperature }
      : {}),
    ...(typeof args.pusOrBadSmell === 'string' ? { pusOrBadSmell: args.pusOrBadSmell as YesNoUnsure } : {}),
  };
  const patientWords = typeof args.patientWords === 'string' ? args.patientWords.trim().slice(0, 500) : '';
  return { ok: true, answers, patientWords };
}

// ---------------------------------------------------------------------------
// Wording (pure)
// ---------------------------------------------------------------------------

function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? values[key] : whole));
}

function joinFindings(findings: string[]): string {
  if (findings.length <= 1) return findings[0] ?? '';
  return `${findings.slice(0, -1).join(', ')} and ${findings[findings.length - 1]}`;
}

/** A booked wound-center visit inside the next 72 hours, if any. */
export function bookedWoundVisitInWindow(facts: WoundCareFacts, now: Date): { when: string } | null {
  for (const followUp of facts.followUps) {
    if (!followUp.isWoundCenter || !followUp.booked || !followUp.at) continue;
    const at = Date.parse(followUp.at);
    if (at >= now.getTime() && at - now.getTime() <= VISIT_WINDOW_HOURS * 3_600_000) {
      return { when: followUp.when ?? formatWoundCallDay(new Date(at)) };
    }
  }
  return null;
}

/** Drop the sentence that promises a next call, for when there is none. */
function withoutNextCallSentence(text: string): string {
  return text
    .split(/(?<=\.)\s+/)
    .filter((sentence) => !sentence.includes('{nextCallDay}'))
    .join(' ');
}

export function buildWoundCheckWording(
  tree: WoundTree,
  decision: Extract<WoundCheckDecision, { findings: string[] }>,
  facts: WoundCareFacts,
  opts: { now: Date; nextCallDay: string | null; purpose: WoundCallPurpose }
): { say: string; careTeam: string | null } {
  const physicianForPatient = facts.woundPhysician?.name ?? 'the wound doctor on your paperwork';
  const physicianForTeam = facts.woundPhysician?.name ?? 'the wound doctor named on the discharge paperwork';
  const findings = joinFindings(decision.findings);
  const pusLine = decision.pus ? tree.lines.pusLine : '';
  const visit = bookedWoundVisitInWindow(facts, opts.now);
  const visitLine = visit ? fill(tree.lines.visitLineInWindow, { visitWhen: visit.when }) : tree.lines.visitLineNone;
  const handoffLine = decision.handoff ? ' A person from your care team will follow up with you.' : '';

  const sayTemplate = (template: string) =>
    opts.nextCallDay ? template : `${withoutNextCallSentence(template)}${handoffLine}`;

  switch (decision.outcome) {
    case 'see_physician_48_72h': {
      const outcome = tree.outcomes.see_physician_48_72h;
      return {
        say: fill(sayTemplate(outcome.say), {
          findings,
          physician: physicianForPatient,
          visitLine,
          nextCallDay: opts.nextCallDay ?? '',
        }).replace(/\s{2,}/g, ' ').trim(),
        careTeam: fill(outcome.careTeam, { findings, physician: physicianForTeam, pusLine }),
      };
    }
    case 'unresolved_after_48h': {
      const outcome = tree.outcomes.unresolved_after_48h;
      return {
        say: fill(sayTemplate(outcome.say), { nextCallDay: opts.nextCallDay ?? '' }).trim(),
        careTeam: fill(outcome.careTeam, {
          findings,
          pusLine,
          hoursSinceFirstPositive: String(decision.hoursSinceFirstPositive ?? tree.rules.unresolvedAfterHours),
        }),
      };
    }
    case 'continue_and_call_in_7_days': {
      const outcome = tree.outcomes.continue_and_call_in_7_days;
      const lastCall = !decision.nextCall && !decision.handoff;
      // The tree's all-clear line says "in about a week". When the next call is
      // sooner (the antibiotic was not started: a 2-day re-check), say only the
      // date, never "about a week". Owed: a tree line of its own (Part E).
      const template =
        decision.nextCall && decision.nextCall.afterDays !== tree.rules.negativeNextCallDays
          ? outcome.say.replace(' in about a week, on ', ' on ')
          : outcome.say;
      return {
        say: lastCall
          ? outcome.sayWhenLastCall
          : fill(sayTemplate(template), { nextCallDay: opts.nextCallDay ?? '' }).trim(),
        careTeam: null,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Side effects
// ---------------------------------------------------------------------------

export interface WoundCheckRunnerDeps {
  now?: () => Date;
  loadInputs?: (patientId: string) => Promise<WoundCareCallInputs | undefined>;
  readRunning?: (patientId: string) => Promise<RunningWoundTouchpoint | null>;
  isOptedOut?: (patientId: string) => Promise<boolean>;
  page?: (args: { promptType: string; level: 'urgent'; reason: string; patientMessage: string }) => Promise<unknown>;
  findProtocolId?: (patientId: string) => Promise<string | null>;
  timeZoneFor?: (patientProtocolId: string) => Promise<string>;
  findScheduled?: (patientProtocolId: string) => Promise<Array<{ id: string; status: string; scheduledAt: Date | string; definitionSnapshot: unknown }>>;
  addCall?: (patientProtocolId: string, data: { scheduledAt: Date; purpose: WoundCallPurpose }) => Promise<{ id: string }>;
  tagCall?: (scheduledTouchpointId: string, tag: WoundCheckSnapshotTag) => Promise<unknown>;
  openHandoff?: (patientId: string) => Promise<boolean>;
}

async function defaultLoadInputs(patientId: string): Promise<WoundCareCallInputs | undefined> {
  const patient = await patientRepository.findById(patientId);
  if (!patient) return undefined;
  return resolveWoundCareInputs(patient);
}

async function defaultOpenHandoff(patientId: string): Promise<boolean> {
  const open = await pendingItemRepository.findByPatientIdAndStatus(patientId, 'pending');
  if (open.some((item) => item.description.startsWith(WOUND_FOLLOWUP_HANDOFF_PREFIX))) return false;
  await pendingItemRepository.create({
    patientId,
    itemType: 'follow_up_call',
    description: `${WOUND_FOLLOWUP_HANDOFF_PREFIX} ${WOUND_FOLLOWUP_HANDOFF_TEXT}.`,
    resolutionOwner: 'care_team',
    requiresPatientAction: false,
    source: 'call',
  });
  return true;
}

/**
 * Schedule the tree's next call; returns its instant, or null when it could
 * not be scheduled (opted out, no protocol, cap reached twice).
 */
async function scheduleNextCall(
  patientId: string,
  running: RunningWoundTouchpoint | null,
  nextCall: { purpose: WoundCallPurpose; afterDays: number },
  tag: WoundCheckSnapshotTag,
  now: Date,
  deps: WoundCheckRunnerDeps
): Promise<{ at: Date; timeZone: string } | null> {
  const optedOut = deps.isOptedOut
    ? await deps.isOptedOut(patientId)
    : Boolean((await patientRepository.findById(patientId))?.optOutAt);
  if (optedOut) {
    logger.info('Wound follow-up call not scheduled: patient opted out', { patientId });
    return null;
  }
  const protocolId =
    running?.patientProtocolId ||
    (deps.findProtocolId
      ? await deps.findProtocolId(patientId)
      : ((await patientProtocolRepository.findActiveByPatientId(patientId))[0]?.id ?? null));
  if (!protocolId) {
    logger.warn('Wound follow-up call not scheduled: no active protocol', { patientId });
    return null;
  }
  const timeZone = deps.timeZoneFor
    ? await deps.timeZoneFor(protocolId)
    : await patientProtocolRepository.resolveSchedulingTimeZone(protocolId).catch(() => DEFAULT_PATIENT_TIMEZONE);

  // Idempotent per call: a second complete record on the same transcript
  // reuses the call the first one scheduled.
  if (tag.fromTranscriptId) {
    const scheduled = deps.findScheduled
      ? await deps.findScheduled(protocolId)
      : await patientProtocolRepository.findScheduledTouchpoints(protocolId);
    const existing = scheduled.find(
      (row) => row.status === 'pending' && readWoundCheckTag(row.definitionSnapshot).fromTranscriptId === tag.fromTranscriptId
    );
    if (existing) return { at: new Date(existing.scheduledAt), timeZone };
  }

  const window = { ...DEFAULT_CALL_WINDOW, timeZone };
  let target = clampToCallWindow(addLocalDaysAtHour(now, nextCall.afterDays, NEXT_CALL_HOUR_LOCAL, 0, timeZone), window).target;
  const addCall =
    deps.addCall ??
    ((id: string, data: { scheduledAt: Date; purpose: WoundCallPurpose }) =>
      patientProtocolRepository.addTouchpointToProtocol(id, {
        channel: 'call',
        scheduledAt: data.scheduledAt,
        purpose: data.purpose,
        callVariant: WOUND_CARE_VARIANT,
      }));
  const tagCall =
    deps.tagCall ??
    ((id: string, value: WoundCheckSnapshotTag) =>
      patientProtocolRepository.tagTouchpointSnapshot(id, { [WOUND_CHECK_SNAPSHOT_TAG]: value }));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const created = await addCall(protocolId, { scheduledAt: target, purpose: nextCall.purpose });
      await tagCall(created.id, tag);
      logger.info('Wound follow-up call scheduled', {
        patientId,
        scheduledTouchpointId: created.id,
        purpose: nextCall.purpose,
        scheduledAt: target.toISOString(),
      });
      return { at: target, timeZone };
    } catch (error) {
      if (error instanceof DailyCallLimitError && attempt === 0) {
        target = clampToCallWindow(addLocalDaysAtHour(target, 1, NEXT_CALL_HOUR_LOCAL, 0, timeZone), window).target;
        continue;
      }
      logger.warn('Wound follow-up call not scheduled', {
        patientId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
  return null;
}

export async function handleRecordWoundCheck(
  args: Record<string, unknown>,
  ctx: { patientId: string | null; transcriptId?: string | null },
  deps: WoundCheckRunnerDeps = {}
): Promise<WoundCheckToolResult> {
  if (!isFeatureEnabled('FEATURE_WOUND_CARE_PROTOCOL')) return { error: 'The wound check is not available on this call.' };
  if (!ctx.patientId) return { error: 'No patient on this call.' };
  const parsed = parseWoundCheckArgs(args);
  if (!parsed.ok) return { error: parsed.error };
  const patientId = ctx.patientId;
  const now = (deps.now ?? (() => new Date()))();

  try {
    const inputs = await (deps.loadInputs ?? defaultLoadInputs)(patientId);
    if (!inputs) return { error: 'The wound check is not available for this patient.' };
    const running = await (deps.readRunning ?? ((id: string) => readRunningWoundTouchpoint(id)))(patientId);
    const purpose: WoundCallPurpose = running?.purpose ?? inputs.touchpoint?.purpose ?? 'ed_wound_first_call';
    const firstPositiveAt = running?.firstPositiveAt ?? inputs.touchpoint?.firstPositiveAt ?? null;
    const treeScheduledCalls = running?.treeScheduledCalls ?? inputs.touchpoint?.treeScheduledCalls ?? 0;

    const decision = decideWoundCheck(inputs.tree, parsed.answers, { purpose, now, firstPositiveAt, treeScheduledCalls });
    logger.info('Wound check decided', { patientId, purpose, outcome: decision.outcome, basis: decision.basis });

    if (decision.outcome === 'incomplete') {
      const key = decision.missing[0] === 'fever' ? 'fever' : 'pus_or_bad_smell';
      return { outcome: 'incomplete', askNext: woundTreeQuestionText(inputs.tree, key) };
    }
    if (decision.outcome === 'emergency_911') {
      return {
        outcome: 'emergency_911',
        say: 'Tell them to call 911 now, first, in one short sentence. Then call create_escalation with promptType="wound-red-flag" and level="emergency".',
      };
    }

    const positive = decision.outcome !== 'continue_and_call_in_7_days';
    let nextCallAt: { at: Date; timeZone: string } | null = null;
    if (decision.nextCall) {
      nextCallAt = await scheduleNextCall(
        patientId,
        running,
        decision.nextCall,
        {
          firstPositiveAt: positive ? (firstPositiveAt ?? now.toISOString()) : null,
          treeScheduledCalls: treeScheduledCalls + 1,
          fromTranscriptId: ctx.transcriptId ?? null,
        },
        now,
        deps
      );
    }
    if (decision.handoff) {
      await (deps.openHandoff ?? defaultOpenHandoff)(patientId).catch((error: unknown) => {
        logger.error('Wound follow-up handoff item not created', error, { patientId });
        return false;
      });
    }
    const nextCallDay = nextCallAt ? formatWoundCallDay(nextCallAt.at, nextCallAt.timeZone) : null;
    const wording = buildWoundCheckWording(inputs.tree, decision, inputs.facts, { now, nextCallDay, purpose });

    let escalated = false;
    if (decision.escalation && wording.careTeam) {
      const page =
        deps.page ??
        ((pageArgs: { promptType: string; level: 'urgent'; reason: string; patientMessage: string }) =>
          processEscalationToolCall(patientId, ctx.transcriptId ?? undefined, pageArgs, 'Wound check (record_wound_check)', {
            returnDetailed: true,
            raisedBy: 'wound_check',
          }));
      try {
        const pageResult = await page({
          promptType: decision.escalation.promptType,
          level: decision.escalation.level,
          reason: `${WOUND_CHECK_REASON_PREFIX} ${wording.careTeam}`,
          patientMessage: parsed.patientWords || decision.findings.join(', '),
        });
        const status = typeof pageResult === 'object' && pageResult ? String((pageResult as { status?: unknown }).status) : '';
        escalated = typeof pageResult === 'string' || status === 'created' || status === 'duplicate_existing';
      } catch (error) {
        logger.error('Wound check page failed', error, { patientId, promptType: decision.escalation.promptType });
      }
    }

    return {
      outcome: decision.outcome,
      say: escalated || !decision.escalation
        ? wording.say
        : `${wording.say} (The care team alert did not go through: do not say the care team was told; say you will make sure they hear about it, and give the time frame.)`,
      findings: decision.findings,
      nextCallDay,
      escalated,
      medsGap: decision.medsGap,
    };
  } catch (error) {
    logger.error('record_wound_check failed', error, { patientId });
    return { error: 'The wound check could not be recorded. Keep going and include the answers in the care-team summary.' };
  }
}
