/**
 * The symptom check on texts (sibling section 2.3 "Text", Wave 3.1). The SMS
 * webhook calls in here at a few points; with the pathway inactive for the
 * patient (flag off, org, language, lane, ...) every function returns null or
 * false at once and the webhook runs today's code, byte for byte.
 *
 * For an inbound text from an active patient:
 *   1. routing: a reply to an open check (or one decided in the last 30
 *      minutes) takes the normal path, even inside a motivation session, after
 *      a photo acknowledgement, or as a keyword (HELP also counts as "unsure"
 *      on an open chest or breathing danger screen: D17);
 *   2. the deterministic step: the runner opens, advances or decides the check
 *      (decide before you ask); today's rubric listener then reads the text
 *      with the counted mentions removed, or the whole text for a floor sign
 *      (today's page, linked to the check: one row);
 *   3. the model runs with an open-check block on smsSystemExtra;
 *   4. the CHECK OVERRIDE after the guardrails: a RED (check, net, model, or a
 *      911 instruction in the draft) sends the fixed text-RED line and makes
 *      sure on-call is paged; a YELLOW or GREEN decision sends its fixed lines;
 *      an asking check sends its next question;
 *   5. delivery: the first question that cannot go out (opted out, or the send
 *      failed) pages at once (C27); a model failure still sends the check's
 *      fixed line through the never-silent fallback.
 * After hours (WS-F, D8): a new mention keeps today's path (the listener and
 * the fixed after-hours reply); an open check takes its reply.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { isEdSafetyOpsEnabled } from '../../../../../packages/triage/src/ed-pilot/settings';
import { isPatientWithinEdActiveHours } from '../../../../../packages/triage/src/ed-pilot/hours-runtime';
import { detectEmergencyReferral } from '../../../../../packages/triage/src/emergency-referral-detection';
import { approvedLines } from '../../../../../packages/triage/src/symptom-check/config';
import { detectSymptomMentions } from '../../../../../packages/triage/src/symptom-check/detect';
import { TODAYS_FLOOR_NETS } from '../../../../../packages/triage/src/symptom-check/floor-nets';
import { resolveSymptomCheckLane } from '../../../../../packages/triage/src/symptom-check/lane';
import { decisionLines, questionLine, safetyLine } from '../../../../../packages/triage/src/symptom-check/lines';
import {
  escalationRelatesToSymptomCheck,
  firstQuestionUndeliverable,
  forceRed,
  handlePatientTurn,
  linkModelEscalation,
  settleFloorPage,
  type SymptomCheckPorts,
  type TurnOutcome,
} from '../../../../../packages/triage/src/symptom-check/runner';
import type { SymptomCheckRow } from '../../../../../packages/triage/src/symptom-check/store';
import type { Lang, SymptomCheckConfig, SymptomFamily, SymptomLane } from '../../../../../packages/triage/src/symptom-check/types';
import type { WhereToGoConversation } from '../../../../../packages/triage/src/where-to-go/types';
import { isEdDischargeProtocolEnabled, isFeatureEnabled } from '../feature-flags';
import { activeSymptomCheckFamilies, type ActivationDeps, type ActivationPatient } from './activation';
import { placeFromConversation } from './place';
import { floorSignValues, guardModelEscalation, runCheckSymptomTool, triageThroughSymptomCheck, type CheckToolContext } from './tool-handler';
import { withFloorSign } from './voice';
import type { TriageSymptomCheckResult } from '../../../../../packages/triage/src/escalation-triage-tool';
import { buildCheckSymptomTool, checkAnswersSchema, type CheckSymptomToolResult } from '../../../../../packages/triage/src/symptom-check/tool';
import { delegateAssessToSymptomCheck, edNonChestRed } from './assess';
import { applySymptomCheckFixes, symptomCheckPolicyBlock } from '../../../../../packages/triage/src/symptom-check/prompt';
import type { AssessEdSymptomResult } from '../ed-knowledge/assess-symptom';
import { buildAssessEdSymptomChatTool } from '../ed-knowledge/prompt';

const logger = createLogger('symptom-check-sms');

export interface SmsPatient extends ActivationPatient {
  optOutAt?: Date | string | null;
}

export interface SmsCheckDeps {
  ports?: SymptomCheckPorts;
  activation?: ActivationDeps;
  /** Test seam for the ED hours (WS-F); default: isPatientWithinEdActiveHours. */
  withinEdHours?: (patient: SmsPatient) => Promise<boolean>;
  /** The deterministic step's budget (R2 P2-21); default SMS_CHECK_TURN_TIMEOUT_MS. */
  turnTimeoutMs?: number;
}

/**
 * The deterministic step runs before today's listener page, so it is bounded
 * (R2 P2-21): past this the text takes today's path (null). A step that lands
 * later can still open a check whose first question never went out; its
 * answer timer then pages unanswered (the safe direction).
 */
export const SMS_CHECK_TURN_TIMEOUT_MS = 4000;

const EMERGENCY_ESCALATION_REASON = '[symptom-check:text-net] Heather told the patient to call 911 by text.';

async function portsOf(deps: SmsCheckDeps): Promise<SymptomCheckPorts> {
  return deps.ports ?? (await import('./ports')).createSymptomCheckPorts();
}

function configOf(ports: SymptomCheckPorts): SymptomCheckConfig | null {
  return ports.config();
}

function langOf(patient: SmsPatient): Lang {
  return String(patient.language ?? '').toLowerCase().startsWith('es') ? 'es' : 'en';
}

function laneFacts(patient: SmsPatient): SymptomLane | null {
  return resolveSymptomCheckLane({
    edDischargeProtocolEnabled: isEdDischargeProtocolEnabled(),
    conditionRoute: patient.conditionRoute,
    edDiagnosis: patient.edDiagnosis,
  });
}

/** Families the pathway is active for on this text conversation. Flag first; [] = inactive. */
async function activeFamilies(
  patient: SmsPatient,
  lane: SymptomLane,
  i: { edConditionIds?: readonly string[] | null; routingOnly?: boolean; surface?: 'sms' | 'dashboard_sim' | 'playground' },
  deps: SmsCheckDeps,
  config: SymptomCheckConfig
): Promise<SymptomFamily[]> {
  return activeSymptomCheckFamilies(
    patient,
    {
      lane,
      surface: i.surface ?? 'sms',
      language: patient.language,
      // Routing only needs to know a check could be open; the ED conditions are read on the full turn.
      edConditionIds: i.routingOnly ? ['routing'] : i.edConditionIds ?? [],
    },
    config,
    deps.activation
  );
}

async function openOrRecent(ports: SymptomCheckPorts, config: SymptomCheckConfig, patientId: string): Promise<SymptomCheckRow[]> {
  const open = await ports.checks.listOpenSymptomChecks(patientId);
  const since = new Date(ports.now().getTime() - config.settings.openCheckRoutingMinutes * 60_000);
  const recent = await ports.checks.listRecentlyDecidedSymptomChecks(patientId, since);
  return [...open, ...recent];
}

/**
 * Routing (invariant 18): should this text skip an early return (the
 * motivation agent, a photo acknowledgement) and take the normal path? True
 * when a check is open or was decided in the last 30 minutes, or (in a
 * motivation session) the text carries a floor sign or a checked mention.
 * Never throws; false when inactive.
 */
export async function smsCheckTakesMessage(
  patient: SmsPatient | null | undefined,
  body: string,
  deps: SmsCheckDeps = {},
  opts: { includeNewMentions?: boolean } = {}
): Promise<boolean> {
  if (!patient || !isFeatureEnabled('FEATURE_SYMPTOM_CHECK')) return false;
  try {
    const lane = laneFacts(patient);
    if (!lane) return false;
    const ports = await portsOf(deps);
    const config = configOf(ports);
    if (!config) return false;
    const families = await activeFamilies(patient, lane, { routingOnly: true }, deps, config);
    if (!families.length) return false;
    if ((await openOrRecent(ports, config, patient.id)).some((c) => families.includes(c.family as SymptomFamily))) return true;
    if (!opts.includeNewMentions) return false;
    const detection = detectSymptomMentions(config, body, { lane, floorNets: TODAYS_FLOOR_NETS });
    return Boolean(detection.floor) || detection.families.some((f) => families.includes(f));
  } catch {
    return false;
  }
}

/**
 * HELP while a chest or breathing check is open (D17): the required keyword
 * reply still goes out (the caller sends it), and the danger screen counts as
 * "unsure", so the check ends RED and is paged. Returns the text-RED line to
 * send after the keyword reply, or null.
 */
export async function smsHelpKeyword(patient: SmsPatient | null | undefined, deps: SmsCheckDeps = {}): Promise<string | null> {
  if (!patient || !isFeatureEnabled('FEATURE_SYMPTOM_CHECK')) return null;
  try {
    const lane = laneFacts(patient);
    if (!lane) return null;
    const ports = await portsOf(deps);
    const config = configOf(ports);
    if (!config) return null;
    const families = await activeFamilies(patient, lane, { routingOnly: true }, deps, config);
    const open = (await ports.checks.listOpenSymptomChecks(patient.id)).find(
      (c) => (c.family === 'chest' || c.family === 'breathing') && families.includes(c.family as SymptomFamily)
    );
    if (!open) return null;
    const outcome = await handlePatientTurn(ports, {
      patientId: patient.id,
      organizationId: patient.organizationId ?? null,
      channel: 'sms',
      conversationKey: open.conversationKey,
      transcriptId: open.transcriptId,
      lane,
      setting: 'at_home',
      identity: 'verified',
      text: 'HELP',
      helpKeyword: true,
      families,
    });
    if (outcome.kind !== 'decided' || outcome.tier !== 'red') return null;
    return decisionLines(config, {
      family: outcome.family,
      tier: 'red',
      why: outcome.why,
      lane,
      setting: 'at_home',
      channel: 'sms',
      lang: langOf(patient),
    });
  } catch {
    return null;
  }
}

export interface SmsCheckTurnInput {
  patient: SmsPatient;
  transcriptId?: string;
  /** The SMS transcript id, else the conversation id. */
  conversationKey: string;
  body: string;
  /** The lane this text's prompt was built for: the ED text persona = 'ed', else 'non_ed'. */
  builtLane: SymptomLane;
  edConditionIds?: readonly string[] | null;
  warningSigns?: readonly string[] | null;
  /** WS-B: this text conversation's where-to-go inputs (ED lane). */
  whereToGo?: WhereToGoConversation | null;
  previousAssistantTurn?: string | null;
  /** The dashboard PatientApp simulator and the playground run the same pathway (no ED hours, channel web). */
  surface?: 'sms' | 'dashboard_sim' | 'playground';
}

export interface ListenerResult {
  escalationId?: string | null;
  level?: string | null;
  /** The listener's prompt type (R2 P1-14: only an alert about this symptom stands for the check's page). */
  promptType?: string | null;
}

export interface SmsCheckTurn {
  /** The latest outcome (the model's check_symptom may move it on). */
  readonly outcome: TurnOutcome;
  /** check_symptom for this text conversation (non-ED lanes), appended to the SMS tool list. */
  tools(): Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }>;
  /** The model's check_symptom call on this turn (the one shared handler). */
  handleTool(args: unknown): Promise<CheckSymptomToolResult>;
  /** ED lane: the symptom check variant of assess_ed_symptom for this text, or null (today's tool). */
  assessChatTool(): { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } } | null;
  /** ED lane: assess_ed_symptom's chest through the check (null = not chest; the bank answers). */
  assessDelegate(args: Record<string, unknown>, extra: { nonChestRed: boolean }): Promise<AssessEdSymptomResult | null>;
  /** triage_escalation's RED rules the check owns (null = today's path). */
  triageDelegate(i: { text: string; promptType: string }): Promise<TriageSymptomCheckResult | null>;
  /** The server guard for the model's create_escalation on this text (live turns: the thread's patient texts). */
  guard(
    request: { promptType: string; level: string; reason: string; patientMessage: string; floorSign: string | null },
    liveTurns: readonly string[]
  ): Promise<{ speakToPatient: string; reasonForHeather: string } | null>;
  /** create_escalation gains floorSign while the check runs on this text; other tools unchanged. */
  decorateChatTools<T extends { function: { name: string; parameters?: unknown } }>(tools: T[]): T[];
  /** This turn answers an open check (WS-F's after-hours reply must not swallow it). */
  ownsTurn: boolean;
  /** The words today's rubric listener reads: the counted mentions removed, or the whole text for a floor sign. */
  listenerText: string;
  /** After the listener: link a floor sign's page to the check, or page it now (one row). */
  afterListener(listener: ListenerResult | null): Promise<void>;
  /** The policy and the open-check block for smsSystemExtra (never persisted). */
  systemBlock(listener: ListenerResult | null): string | null;
  /** The ED text prompt (rebuilt every turn) with the check's line fixes; HF texts never call it. */
  rewritePrompt(prompt: string): string;
  /** The check's fixed lines (exempt from the guardrails' leakage and overreach patterns). */
  approvedLines(): string[];
  /** A blocked reply's fallback while the check is open (null = the guardrails' own replacement). */
  guardrailFallback(blockedDraft: string): string | null;
  /** The model escalated on this turn (create_escalation by text): same episode. */
  noteModelEscalation(created: unknown, level: unknown, promptType?: unknown): Promise<void>;
  /** CHECK OVERRIDE, after the guardrails: the text that goes out. */
  override(draft: string): Promise<string>;
  /** Wraps the reply send: C27 when the first question cannot be delivered. */
  send(fn: () => Promise<unknown>): Promise<void>;
  /** The never-silent fallback: the fixed line for the check's state, or null. */
  fallbackText(): string | null;
}

/** Remove fixed lines and contingent sentences that restate the pending question before reading for 911. */
function draftWithoutApproved(config: SymptomCheckConfig, draft: string): string {
  let rest = draft;
  for (const line of [...approvedLines(config)].sort((a, b) => b.length - a.length)) {
    if (line.length > 12 && rest.includes(line)) rest = rest.split(line).join(' ');
  }
  return rest
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !/^\s*(?:if|si)\b[^.!?]*\b(?:911|9-1-1|nine-one-one)\b/i.test(sentence))
    .join(' ');
}

/** The draft tells them to call 911 now (not "if ..."), once the fixed lines are set aside. */
export function draftHasActive911(config: SymptomCheckConfig, draft: string, lane: SymptomLane): boolean {
  const rest = draftWithoutApproved(config, draft);
  const hit = detectEmergencyReferral(rest, lane === 'ed' ? { lane: 'ed_discharge', context: { patientReportedEmergency: true } } : { context: { patientReportedEmergency: true } });
  return hit.detected && !hit.conditional;
}

/**
 * The deterministic step for one inbound text. Null = the pathway is
 * inactive for this patient or this turn (today's path, byte for byte).
 * Never throws.
 */
export async function beginSmsSymptomCheck(input: SmsCheckTurnInput, deps: SmsCheckDeps = {}): Promise<SmsCheckTurn | null> {
  if (!isFeatureEnabled('FEATURE_SYMPTOM_CHECK')) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      logger.warn('Symptom check text turn timed out; today\'s path answers', {
        callflowEvent: 'symptom_check.sms_turn_timeout',
        patientId: input.patient.id,
      });
      resolve(null);
    }, deps.turnTimeoutMs ?? SMS_CHECK_TURN_TIMEOUT_MS);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([beginSmsSymptomCheckNow(input, deps).catch(() => null), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function beginSmsSymptomCheckNow(input: SmsCheckTurnInput, deps: SmsCheckDeps): Promise<SmsCheckTurn | null> {
  try {
    const { patient, body } = input;
    const lane = laneFacts(patient);
    if (!lane || lane !== input.builtLane) return null;
    const ports = await portsOf(deps);
    const config = configOf(ports);
    if (!config) return null;
    const surface = input.surface ?? 'sms';
    const channel = surface === 'sms' ? 'sms' : 'web';
    const families = await activeFamilies(patient, lane, { edConditionIds: input.edConditionIds, surface }, deps, config);
    if (!families.length) return null;

    const open = (await ports.checks.listOpenSymptomChecks(patient.id)).filter((c) => families.includes(c.family as SymptomFamily));
    // WS-F (D8): outside the ED hours a NEW mention keeps today's path; an open check takes its reply.
    if (surface === 'sms' && lane === 'ed' && isEdSafetyOpsEnabled() && open.length === 0) {
      const within = await (deps.withinEdHours ?? (async (p: SmsPatient) => (await isPatientWithinEdActiveHours(p)).within))(patient).catch(() => true);
      if (!within) return null;
    }

    const lang = langOf(patient);
    // The model's check_symptom on this turn may move the check on (handleTool).
    let outcome: TurnOutcome = await handlePatientTurn(ports, {
      patientId: patient.id,
      organizationId: patient.organizationId ?? null,
      channel,
      conversationKey: input.conversationKey,
      transcriptId: input.transcriptId ?? null,
      lane,
      setting: 'at_home',
      identity: 'verified',
      text: body,
      previousAssistantTurn: input.previousAssistantTurn ?? null,
      floorNets: TODAYS_FLOOR_NETS,
      conditionIds: input.edConditionIds ?? [],
      warningSigns: input.warningSigns ?? [],
      families,
      // A text floor sign waits for today's listener page below, then links to it.
      floorGraceSeconds: config.settings.floorGraceSeconds,
      place: lane === 'ed' ? ({ words }) => placeFromConversation(input.whereToGo, words) : undefined,
      whereToGo: lane === 'ed' ? input.whereToGo ?? null : null,
    });

    // What today's listener reads.
    const contextFamilies = open.map((c) => c.family as SymptomFamily);
    const detection = detectSymptomMentions(config, body, {
      lane,
      previousAssistantTurn: input.previousAssistantTurn ?? null,
      contextFamilies,
      floorNets: TODAYS_FLOOR_NETS,
    });
    let listenerText = body;
    if (outcome.kind !== 'failed' && outcome.kind !== 'none' && !detection.floor) {
      for (const m of detection.mentions) {
        if (!families.includes(m.family) || m.end <= m.start) continue;
        listenerText = listenerText.slice(0, m.start) + ' '.repeat(m.end - m.start) + listenerText.slice(m.end);
      }
    }
    const ownsTurn = open.length > 0 && outcome.kind !== 'failed' && outcome.kind !== 'none';
    let turnEmergencyId: string | null = null;
    // R2 P1-14: that emergency is about this symptom (it may stand for the check's own page).
    let turnEmergencyRelated = false;
    let modelEmergency = false;
    let sentFallback: string | null = null;
    // The guardrails blocked a draft that told them to call 911 (the override then makes it a RED).
    let blockedDraft911 = false;

    const fixedForOutcome = (): string | null => {
      if (outcome.kind === 'asking') {
        return questionLine(config, outcome.family, outcome.question.id, { lang, reask: outcome.question.reask });
      }
      if (outcome.kind === 'decided') {
        return decisionLines(config, {
          family: outcome.family,
          tier: outcome.tier,
          why: outcome.why,
          lane,
          setting: 'at_home',
          channel: 'sms',
          lang,
          place: outcome.place,
        });
      }
      return null;
    };

    const redLine = (why = outcome.kind === 'decided' && outcome.tier === 'red' ? outcome.why : null): string =>
      decisionLines(config, { family: outcome.kind === 'decided' ? outcome.family : 'floor', tier: 'red', why, lane, setting: 'at_home', channel: 'sms', lang });

    const toolCtx = (): CheckToolContext => ({
      patientId: patient.id,
      organizationId: patient.organizationId ?? null,
      channel,
      conversationKey: input.conversationKey,
      transcriptId: input.transcriptId ?? null,
      lane,
      setting: 'at_home',
      identity: 'verified',
      lang,
      families,
      conditionIds: input.edConditionIds ?? [],
      warningSigns: input.warningSigns ?? [],
      whereToGo: lane === 'ed' ? input.whereToGo ?? null : null,
      previousAssistantTurn: input.previousAssistantTurn ?? null,
    });

    logger.info('Symptom check text turn', {
      callflowEvent: 'symptom_check.sms_turn',
      patientId: patient.id,
      outcome: outcome.kind,
      ...(outcome.kind === 'decided' ? { tier: outcome.tier, rule: outcome.rule } : {}),
      ...(outcome.kind === 'asking' ? { question: outcome.question.id } : {}),
    });

    return {
      get outcome() {
        return outcome;
      },
      ownsTurn,
      listenerText,

      tools() {
        if (lane !== 'non_ed') return [];
        const tool = buildCheckSymptomTool(config, families);
        return [{ type: 'function' as const, function: { name: tool.name, description: tool.description, parameters: tool.parameters } }];
      },

      assessChatTool() {
        if (lane !== 'ed' || !families.includes('chest')) return null;
        return buildAssessEdSymptomChatTool(checkAnswersSchema(config, ['chest'])) as ReturnType<SmsCheckTurn['assessChatTool']>;
      },

      async guard(request, liveTurns) {
        return guardModelEscalation(request, toolCtx(), {
          liveTurns,
          ...(lane === 'ed' ? { nonChestRed: (text: string) => edNonChestRed(text, input.edConditionIds ?? []) } : {}),
        }, { ports });
      },

      decorateChatTools(tools) {
        const values = floorSignValues(config, families);
        return tools.map((tool) =>
          tool.function.name === 'create_escalation'
            ? ({ ...tool, function: withFloorSign({ ...tool.function, parameters: (tool.function.parameters ?? {}) as Record<string, any> }, values) } as typeof tool)
            : tool
        );
      },

      async triageDelegate(i) {
        const ran = await triageThroughSymptomCheck({ text: i.text }, toolCtx(), { ports });
        if (!ran) return null;
        if (ran.outcome.kind === 'asking' || ran.outcome.kind === 'decided') outcome = ran.outcome;
        return ran.result;
      },

      async assessDelegate(args, extra) {
        if (lane !== 'ed' || !families.includes('chest')) return null;
        const delegated = await delegateAssessToSymptomCheck(args, toolCtx(), extra, { ports });
        if (!delegated) return null;
        if (delegated.outcome.kind === 'asking' || delegated.outcome.kind === 'decided') outcome = delegated.outcome;
        return delegated.result;
      },

      async handleTool(args) {
        const ran = await runCheckSymptomTool(
          args,
          {
            patientId: patient.id,
            organizationId: patient.organizationId ?? null,
            channel,
            conversationKey: input.conversationKey,
            transcriptId: input.transcriptId ?? null,
            lane,
            setting: 'at_home',
            identity: 'verified',
            lang,
            families,
            conditionIds: input.edConditionIds ?? [],
            warningSigns: input.warningSigns ?? [],
            whereToGo: lane === 'ed' ? input.whereToGo ?? null : null,
            previousAssistantTurn: input.previousAssistantTurn ?? null,
          },
          { ports }
        );
        // A new question or a decision from the model's fields is what the reply says.
        if (ran.outcome && (ran.outcome.kind === 'asking' || ran.outcome.kind === 'decided')) outcome = ran.outcome;
        return ran.result;
      },

      async afterListener(listener) {
        const listenerRelated = escalationRelatesToSymptomCheck(listener?.promptType ?? null);
        if (listener?.level === 'emergency' && listener.escalationId) {
          turnEmergencyId = listener.escalationId;
          turnEmergencyRelated = listenerRelated;
        }
        if (outcome.kind === 'decided' && outcome.graceUntil) {
          const id = await settleFloorPage(
            ports,
            outcome.checkId,
            listener ? { escalationId: listener.escalationId ?? null, level: listener.level ?? null, promptType: listener.promptType ?? null } : null,
            { whereToGo: lane === 'ed' ? input.whereToGo ?? null : null }
          );
          if (id && outcome.tier === 'red' && !turnEmergencyId) {
            turnEmergencyId = id;
            turnEmergencyRelated = true;
          }
        } else if (listener?.level === 'emergency' && listener.escalationId && (outcome.kind === 'asking' || outcome.kind === 'await_identity')) {
          // An emergency the rubric found in the rest of the message ends the open check RED (one row when it is about this symptom).
          await forceRed(ports, outcome.checkId, { rule: 'net_emergency', existingEmergencyEscalationId: listenerRelated ? listener.escalationId : null });
        }
      },

      rewritePrompt(prompt) {
        return applySymptomCheckFixes(prompt, lane);
      },

      approvedLines() {
        return [...approvedLines(config)];
      },

      guardrailFallback(blockedDraft) {
        const checkInvolved = outcome.kind !== 'none' && outcome.kind !== 'failed';
        if (!checkInvolved) return null;
        // A blocked draft that held an active 911 instruction is a RED this turn (override rule a).
        if (draftHasActive911(config, blockedDraft, lane)) {
          blockedDraft911 = true;
          return redLine();
        }
        if (turnEmergencyId || modelEmergency) return redLine();
        return fixedForOutcome();
      },

      systemBlock(listener) {
        // The policy rides every turn (never persisted, so a rollback takes effect at once).
        const lines: string[] = [
          symptomCheckPolicyBlock({
            lane,
            setting: 'at_home',
            channel: channel === 'sms' ? 'sms' : 'web',
            families,
            tool: lane === 'ed' ? 'assess_ed_symptom' : 'check_symptom',
          }),
        ];
        if (listener?.level === 'emergency') {
          lines.push(
            'ACTIVE ESCALATION: an emergency alert already went out to the care team for this message. Tell them to call 911 now. Do not call create_escalation again for it.'
          );
        }
        if (outcome.kind === 'asking') {
          lines.push(
            `SYMPTOM CHECK (open): you are checking their ${config.families[outcome.family].name.en}. The reply to this text is set for you (the next question), so write one short, warm sentence at most. Do not say 911, the emergency room, or how serious it might be. Do not ask any other question this turn.`
          );
        } else if (outcome.kind === 'decided') {
          lines.push(`SYMPTOM CHECK (decided): the reply to this text is set for you. Do not add other advice and do not say anyone will call them.`);
        } else if (outcome.kind === 'absorbed') {
          lines.push('SYMPTOM CHECK: this symptom was already checked. Do not ask about it again; the reply ends with the safety line.');
        }
        return lines.length ? lines.join('\n') : null;
      },

      async noteModelEscalation(created, level, promptType) {
        const escalationId =
          typeof created === 'string' ? created : created && typeof created === 'object' ? ((created as { escalationId?: string | null }).escalationId ?? null) : null;
        if (!escalationId) return;
        const lvl = level === 'emergency' ? 'emergency' : 'urgent';
        const type = typeof promptType === 'string' && promptType ? promptType : null;
        if (lvl === 'emergency') {
          modelEmergency = true;
          if (!turnEmergencyId) {
            turnEmergencyId = escalationId;
            turnEmergencyRelated = escalationRelatesToSymptomCheck(type);
          }
        }
        await linkModelEscalation(ports, { patientId: patient.id, escalationId, level: lvl, promptType: type }).catch(() => undefined);
      },

      async override(draft) {
        try {
          const checkInvolved = outcome.kind !== 'none' && outcome.kind !== 'failed';
          const decidedRed = outcome.kind === 'decided' && outcome.tier === 'red';
          const draft911 = blockedDraft911 || draftHasActive911(config, draft, lane);
          // (a) a RED this turn: the fixed text-RED line, and on-call paged for it.
          if (checkInvolved && (decidedRed || turnEmergencyId || modelEmergency || draft911)) {
            if (!decidedRed && (outcome.kind === 'asking' || outcome.kind === 'await_identity')) {
              await forceRed(ports, outcome.checkId, {
                rule: draft911 && !turnEmergencyId ? 'heather_911' : 'net_emergency',
                existingEmergencyEscalationId: turnEmergencyRelated ? turnEmergencyId : null,
                whereToGo: lane === 'ed' ? input.whereToGo ?? null : null,
              });
            }
            return redLine();
          }
          // (b) the check decided YELLOW or GREEN this turn: its fixed lines.
          if (outcome.kind === 'decided') return fixedForOutcome() ?? draft;
          // (c) the check is asking: the next question.
          if (outcome.kind === 'asking') return fixedForOutcome() ?? draft;
          // (d) a repeat mention already checked: the model's text, ending with the safety line.
          if (outcome.kind === 'absorbed') {
            const line = safetyLine(config, outcome.family, 'sms', lang);
            return draft.includes(line) ? draft : `${draft.trim()} ${line}`.trim();
          }
          // (e) anything else: the model's text, through the text net.
          if (draft911 && !turnEmergencyId && !modelEmergency) await textNet911(ports, patient.id, input.transcriptId, body);
          return draft;
        } catch {
          return draft;
        }
      },

      async send(fn) {
        const asking = outcome.kind === 'asking' ? outcome : null;
        const firstQuestion = Boolean(
          asking && !asking.question.reask && (asking.question.firstText || (await isFirstQuestion(ports, asking.checkId)))
        );
        if (asking && firstQuestion && patient.optOutAt) {
          // C27: opted out, so the first question can never arrive. Page at once; no text.
          await firstQuestionUndeliverable(ports, asking.checkId);
          return;
        }
        try {
          await fn();
        } catch (err) {
          if (asking && firstQuestion) await firstQuestionUndeliverable(ports, asking.checkId).catch(() => undefined);
          throw err;
        }
      },

      fallbackText() {
        if (sentFallback) return sentFallback;
        sentFallback = turnEmergencyId || modelEmergency ? redLine() : fixedForOutcome();
        return sentFallback;
      },
    };
  } catch (err) {
    logger.warn('Symptom check text turn failed; today\'s path answers', {
      callflowEvent: 'symptom_check.sms_turn_failed',
      patientId: input.patient.id,
      error: err instanceof Error ? err.name : 'unknown',
    });
    return null;
  }
}

async function isFirstQuestion(ports: SymptomCheckPorts, checkId: string): Promise<boolean> {
  const row = await ports.checks.findSymptomCheckById(checkId).catch(() => null);
  return Boolean(row && row.questionsAsked <= 1);
}

/** The text net (sibling 5.4): Heather wrote "call 911" and nothing paged for this message. */
async function textNet911(ports: SymptomCheckPorts, patientId: string, transcriptId: string | undefined, body: string): Promise<void> {
  try {
    await ports.escalate({
      patientId,
      transcriptId: transcriptId ?? null,
      promptType: 'emergency-referral-911',
      level: 'emergency',
      reason: EMERGENCY_ESCALATION_REASON,
      patientMessage: body.slice(0, 160),
      episodeKey: `${patientId}:text-net:${ports.now().getTime()}`,
      existingEscalationId: null,
      repage: false,
    });
    ports.log.info('symptom_check.text_net', { patientId });
  } catch {
    ports.log.error('symptom_check.text_net_failed', { patientId });
  }
}
