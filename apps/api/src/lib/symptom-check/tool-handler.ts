/**
 * The one handler behind `check_symptom` (sibling 5.5, Wave 4.1): calls,
 * web sessions, texts and the dashboard simulator all dispatch here. It hands
 * the model's fields to the runner (the only side-effect path) and turns the
 * outcome into the tool result (packages/triage/src/symptom-check/tool.ts).
 * The model's own fields never skip a question (the runner drops a "no" the
 * check has not asked for). Never throws: a failure is `unavailable`, which
 * tells the model today's rules.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { DETECTOR_FLOOR_NET, RUBRIC_FLOOR_NET, TODAYS_FLOOR_NETS } from '../../../../../packages/triage/src/symptom-check/floor-nets';
import { universal911Sign } from '../../../../../packages/triage/src/symptom-check/universal-911';
import { detectSymptomMentions } from '../../../../../packages/triage/src/symptom-check/detect';
import { handlePatientTurn, type SymptomCheckPorts, type TurnOutcome } from '../../../../../packages/triage/src/symptom-check/runner';
import {
  checkSymptomToolResult,
  parseCheckSymptomArgs,
  type CheckSymptomToolResult,
} from '../../../../../packages/triage/src/symptom-check/tool';
import type {
  IdentityState,
  Lang,
  SymptomCheckConfig,
  SymptomChannel,
  SymptomFamily,
  SymptomLane,
  SymptomSetting,
} from '../../../../../packages/triage/src/symptom-check/types';
import type { WhereToGoConversation } from '../../../../../packages/triage/src/where-to-go/types';
import type { TriageSymptomCheckResult } from '../../../../../packages/triage/src/escalation-triage-tool';
import { placeFromConversation } from './place';

const logger = createLogger('symptom-check-tool');

export interface CheckToolContext {
  patientId: string;
  organizationId: string | null;
  channel: SymptomChannel;
  /** The call session id, or the SMS transcript id. */
  conversationKey: string;
  transcriptId: string | null;
  lane: SymptomLane;
  setting: SymptomSetting;
  identity: IdentityState;
  lang: Lang;
  /** The families active on this conversation. */
  families: readonly SymptomFamily[];
  conditionIds?: readonly string[];
  warningSigns?: readonly string[];
  whereToGo?: WhereToGoConversation | null;
  previousAssistantTurn?: string | null;
  destinationLabel?: string | null;
  /** ED: the bank found a RED that survives removing the chest words (assess_ed_symptom). */
  nonChestRed?: boolean;
}

const UNAVAILABLE: CheckSymptomToolResult = {
  status: 'unavailable',
  instruction:
    'The symptom check is unavailable right now. Follow your escalation rules as written: for chest pain, trouble breathing or a racing heartbeat, call create_escalation at level emergency with their words and give the emergency instruction.',
};

export async function handleCheckSymptomTool(
  rawArgs: unknown,
  ctx: CheckToolContext,
  deps: { ports?: SymptomCheckPorts } = {}
): Promise<CheckSymptomToolResult> {
  return (await runCheckSymptomTool(rawArgs, ctx, deps)).result;
}

/** The same, with the runner's outcome (texts render their fixed reply from it). */
export async function runCheckSymptomTool(
  rawArgs: unknown,
  ctx: CheckToolContext,
  deps: { ports?: SymptomCheckPorts } = {}
): Promise<{ result: CheckSymptomToolResult; outcome: TurnOutcome | null }> {
  try {
    const ports = deps.ports ?? (await import('./ports')).createSymptomCheckPorts();
    const config = ports.config();
    if (!config || ctx.families.length === 0) return { result: UNAVAILABLE, outcome: null };
    const args = parseCheckSymptomArgs(rawArgs, ctx.families);
    const family = args.family ?? (ctx.families.length === 1 ? ctx.families[0] : null);
    const voice = ctx.channel !== 'sms';
    const outcome = await handlePatientTurn(ports, {
      patientId: ctx.patientId,
      organizationId: ctx.organizationId,
      channel: ctx.channel,
      conversationKey: ctx.conversationKey,
      transcriptId: ctx.transcriptId,
      lane: ctx.lane,
      setting: ctx.setting,
      identity: ctx.identity,
      text: args.patientWords,
      previousAssistantTurn: ctx.previousAssistantTurn ?? null,
      floorNets: voice ? [DETECTOR_FLOOR_NET] : TODAYS_FLOOR_NETS,
      recitationSuppressesNets: voice,
      conditionIds: ctx.conditionIds ?? [],
      warningSigns: ctx.warningSigns ?? [],
      families: ctx.families,
      ...(ctx.nonChestRed ? { nonChestRed: true } : {}),
      ...(family && Object.keys(args.answers).length ? { modelAnswers: { [family]: args.answers } } : {}),
      ...(family ? { toolFamily: family } : {}),
      place: ctx.lane === 'ed' ? ({ words }) => placeFromConversation(ctx.whereToGo, words) : undefined,
      whereToGo: ctx.lane === 'ed' ? ctx.whereToGo ?? null : null,
    });
    const place = outcome.kind === 'absorbed' && ctx.lane === 'ed' && outcome.tier === 'yellow' ? placeFromConversation(ctx.whereToGo, args.patientWords) : null;
    const result = checkSymptomToolResult(config, outcome, {
      lane: ctx.lane,
      setting: ctx.setting,
      channel: ctx.channel,
      lang: ctx.lang,
      destinationLabel: ctx.destinationLabel ?? null,
      place,
    });
    logger.info('check_symptom handled', {
      callflowEvent: 'symptom_check.tool',
      patientId: ctx.patientId,
      channel: ctx.channel,
      outcome: outcome.kind,
      status: result.status,
      ...(outcome.kind === 'decided' ? { tier: outcome.tier, rule: outcome.rule } : {}),
      ...(outcome.kind === 'asking' ? { question: outcome.question.id } : {}),
    });
    return { result, outcome };
  } catch (err) {
    logger.warn('check_symptom failed; the model follows today\'s rules', {
      callflowEvent: 'symptom_check.tool_failed',
      patientId: ctx.patientId,
      error: err instanceof Error ? err.name : 'unknown',
    });
    return { result: UNAVAILABLE, outcome: null };
  }
}

/**
 * triage_escalation's RED rules the check owns (Wave 4.3): the same handler,
 * rendered for the triage tool. Null = today's path (not a checked symptom, or
 * the check could not run).
 */
export async function triageThroughSymptomCheck(
  i: { text: string },
  ctx: CheckToolContext,
  deps: { ports?: SymptomCheckPorts } = {}
): Promise<{ result: TriageSymptomCheckResult; outcome: TurnOutcome } | null> {
  const ran = await runCheckSymptomTool({ patientWords: i.text }, ctx, deps);
  const outcome = ran.outcome;
  if (!outcome || outcome.kind === 'none' || outcome.kind === 'failed') return null;
  const r = ran.result;
  if (r.status === 'asking') return { result: { status: 'asking', question: r.question }, outcome };
  if (r.status === 'decided') {
    const level = outcome.kind === 'decided' ? outcome.level : r.tier === 'red' ? 'emergency' : r.tier === 'yellow' ? 'urgent' : null;
    const escalationId = outcome.kind === 'decided' || outcome.kind === 'absorbed' ? outcome.escalationId : null;
    return { result: { status: 'decided', tier: r.tier, level, say: r.say, escalationId }, outcome };
  }
  return null;
}

// ─── The server guard for a model's create_escalation (Wave 4.4) ────────────

export const GUARD_REASON_FOR_HEATHER =
  'If you heard or were told an immediate 9-1-1 sign, including that they cannot speak in full sentences or are struggling to breathe on the call, call create_escalation again with floorSign.';

/** The floorSign values: the families' own floor rows, plus the named signs every lane shares. */
export function floorSignValues(config: SymptomCheckConfig, families: readonly SymptomFamily[]): string[] {
  const own = families.flatMap((f) => config.families[f].floor.map((r) => `${f}:${r.id}`));
  return [
    ...new Set([
      ...own,
      'fainting',
      'cannot_breathe',
      'blue_lips',
      'stroke_signs',
      'severe_bleeding',
      'seizure',
      'anaphylaxis',
      'audible_distress',
      'says_emergency',
    ]),
  ];
}

/** The prompt types whose bare mentions the check owns on this lane (chest-pain-syncope also covers the heartbeat). */
function ownedPromptTypes(ctx: CheckToolContext): Set<string> {
  const owned = new Set<string>();
  if (ctx.families.includes('chest') || ctx.families.includes('heart_rhythm')) owned.add('chest-pain-syncope');
  if (ctx.lane === 'ed' && ctx.families.includes('chest')) owned.add('ed-red-flag');
  if (ctx.lane === 'non_ed' && ctx.families.includes('breathing')) owned.add('dyspnea-worsening');
  return owned;
}

/**
 * The server guard (sibling 5.5): a model's emergency for a checked symptom,
 * when the request's words and every live patient turn carry nothing but
 * checked-symptom words (no floor sign, no other emergency criterion) and no
 * floorSign was sent, goes to the check first. Null = create the row as today.
 */
export async function guardModelEscalation(
  request: { promptType: string; level: string; reason: string; patientMessage: string; floorSign: string | null },
  ctx: CheckToolContext,
  i: { liveTurns: readonly string[]; nonChestRed?: (text: string) => Promise<boolean> },
  deps: { ports?: SymptomCheckPorts } = {}
): Promise<{ speakToPatient: string; reasonForHeather: string } | null> {
  try {
    if (request.level !== 'emergency' || request.floorSign) return null;
    if (!ownedPromptTypes(ctx).has(request.promptType)) return null;
    const ports = deps.ports ?? (await import('./ports')).createSymptomCheckPorts();
    const config = ports.config();
    if (!config) return null;
    const texts = [request.patientMessage, request.reason, ...i.liveTurns].filter((t) => typeof t === 'string' && t.trim());
    let mentionsChecked = false;
    for (const text of texts) {
      // R1 WSE-F1: a universal 911 sign (stroke, self-harm, an overdose, blue lips, a low oxygen reading) never holds the model back.
      if (universal911Sign(text, { breathingChecked: ctx.families.includes('breathing') })) return null;
      const detection = detectSymptomMentions(config, text, { lane: ctx.lane, floorNets: [RUBRIC_FLOOR_NET, DETECTOR_FLOOR_NET] });
      if (detection.floor) return null;
      if (detection.mentions.some((m) => ctx.families.includes(m.family))) mentionsChecked = true;
    }
    if (!mentionsChecked) return null;
    if (ctx.lane === 'ed' && i.nonChestRed && (await i.nonChestRed(request.patientMessage).catch(() => true))) return null;
    const ran = await runCheckSymptomTool({ patientWords: request.patientMessage }, ctx, { ports });
    const outcome = ran.outcome;
    if (!outcome || outcome.kind === 'none' || outcome.kind === 'failed') return null;
    if (outcome.kind === 'decided' && outcome.tier === 'red') return null;
    const r = ran.result;
    if (r.status === 'asking') {
      return {
        speakToPatient: `No alert yet: the symptom check asks first. Ask this one question now, in your own warm words: "${r.question}" Do not say 9-1-1, the emergency room, or how serious it might be while it asks.`,
        reasonForHeather: GUARD_REASON_FOR_HEATHER,
      };
    }
    if (r.status === 'decided') {
      return {
        speakToPatient: `The symptom check already decided this. Say: "${r.say}"`,
        reasonForHeather: `${GUARD_REASON_FOR_HEATHER} Otherwise do not raise another alert for it.`,
      };
    }
    if (r.status === 'await_identity') return { speakToPatient: r.instruction, reasonForHeather: GUARD_REASON_FOR_HEATHER };
    return null;
  } catch {
    return null;
  }
}
