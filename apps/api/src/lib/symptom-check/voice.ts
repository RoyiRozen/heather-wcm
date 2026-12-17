/**
 * The symptom check on calls and web sessions (sibling 2.3 "Observer" and
 * "Nudge", 5.4; Wave 3.2). One object per call, created only when the pathway
 * is active for the patient on this conversation; with FEATURE_SYMPTOM_CHECK
 * off `voiceSymptomCheckInputs` returns undefined with no I/O, nothing is
 * created and the call runs today's code.
 *
 *   - Observer: every patient turn opens or advances the check row
 *     deterministically (handlePatientTurn), so call end has a row even if the
 *     model never calls the check tool. It never pages for a family mention.
 *     A floor sign decides the check RED and the runner pages it after
 *     floorGraceSeconds unless the model's own escalation for the episode
 *     lands first (assistant_tools calls also record a floor sign with no
 *     checked symptom: today they have no deterministic floor page at all).
 *   - While the call is live, an open check's last_seen_at is refreshed every
 *     lastSeenRefreshSeconds, so the sweep never times it out mid-call and the
 *     text timer of a check opened by text waits while the call asks it.
 *   - The listener paths (triage_tool phone mode, the web client): the regex
 *     net reads the turn with the checked mentions removed (the whole turn for
 *     a floor sign), and the listener model's emergency on a checked symptom
 *     with no floor sign becomes "ask the check's question" (one turn).
 *   - Nudge: when the observer opened a check and the model's reply did not
 *     call the check tool, the next reply carries a one-turn reminder.
 *   - Every escalation the call raises (the model's tools, the listener, the
 *     9-1-1 safety net) is linked to the check, so one episode pages once; an
 *     emergency while the check asks ends it RED with that row.
 * Wound care calls never get here (activation). Nothing here logs the
 * patient's words; ids, counts and fixed codes only. Never throws into a call.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import {
  symptomCheckListenerDirective,
  symptomCheckNudgeDirective,
  symptomCheckOpenEarlierDirective,
} from '../../../../../packages/triage/src/symptom-check/directives';
import { detectSymptomMentions, type DetectResult } from '../../../../../packages/triage/src/symptom-check/detect';
import { DETECTOR_FLOOR_NET } from '../../../../../packages/triage/src/symptom-check/floor-nets';
import {
  escalationRelatesToSymptomCheck,
  forceRed,
  handlePatientTurn,
  linkModelEscalation,
  settleFloorPage,
  type SymptomCheckPorts,
  type TurnOutcome,
} from '../../../../../packages/triage/src/symptom-check/runner';
import { touchSeen } from '../../../../../packages/triage/src/symptom-check/state';
import type {
  IdentityState,
  Lang,
  SymptomCheckConfig,
  SymptomFamily,
  SymptomLane,
  SymptomSetting,
} from '../../../../../packages/triage/src/symptom-check/types';
import type { WhereToGoConversation } from '../../../../../packages/triage/src/where-to-go/types';
import { isEdDischargeProtocolEnabled, isFeatureEnabled } from '../feature-flags';
import type { EdWhereToGoInputs } from '../where-to-go';
import { activeSymptomCheckFamilies, type ActivationDeps, type ActivationPatient } from './activation';
import { conversationFromInputs, placeFromConversation } from './place';
import { floorSignValues, guardModelEscalation, runCheckSymptomTool, triageThroughSymptomCheck, type CheckToolContext } from './tool-handler';
import { sayNineOneOne, unresolvedLines } from '../../../../../packages/triage/src/symptom-check/lines';
import type { PolicyOptions } from '../../../../../packages/triage/src/symptom-check/prompt';
import type { SymptomCheckRouterHooks } from '../../llm/streamRouter';
import type { TriageSymptomCheckResult } from '../../../../../packages/triage/src/escalation-triage-tool';
import { delegateAssessToSymptomCheck, edNonChestRed } from './assess';
import type { AssessEdSymptomResult } from '../ed-knowledge/assess-symptom';
import { buildCheckSymptomTool, checkAnswersSchema, type CheckSymptomToolResult } from '../../../../../packages/triage/src/symptom-check/tool';
import { buildAssessEdSymptomTool } from '../ed-knowledge/prompt';
import { loadSymptomCheckConfig } from '../../../../../packages/triage/src/symptom-check/config';
import { resolveSymptomCheckLane } from '../../../../../packages/triage/src/symptom-check/lane';

const logger = createLogger('symptom-check-voice');

/** How long the listener path waits for the observer before it reads the whole turn (today's behaviour). */
export const LISTENER_WAIT_MS = 2000;

/** The tools that run a symptom check on a call (the nudge names the one registered). */
export const CHECK_TOOL_NAMES = ['check_symptom', 'assess_ed_symptom'] as const;

export type VoiceCheckSurface = 'voice_realtime' | 'studio' | 'web';
export type VoiceEscalationMode = 'assistant_tools' | 'triage_tool' | 'listener_agent';

export interface VoiceCheckInputs {
  patient: ActivationPatient;
  /** The lane this call's prompt and tools were built for. */
  lane: SymptomLane;
  setting: SymptomSetting;
  surface: VoiceCheckSurface;
  callVariant: string | null;
  edConditionIds: string[];
  warningSigns: string[];
  whereToGo: EdWhereToGoInputs | null;
  /** Check tools registered for this call (CHECK_TOOL_NAMES that are on its tool lists). */
  checkTools: string[];
  /** The families active on this call, when resolved before the call's tools were built (resolveVoiceSymptomCheck). */
  families?: SymptomFamily[];
  /** Who the alert goes to (the call's destination label), for the 9-1-1 instruction. */
  destinationLabel?: string | null;
}

/**
 * check_symptom as a realtime tool for this call: non-ED lanes only (ED lanes
 * check chest inside assess_ed_symptom). `includeAssess`: the web path, whose
 * ED tool lists lack the assess_ed_symptom its prompt names, gets the symptom
 * check variant of it on ED lanes.
 */
export function checkSymptomRealtimeTools(
  plan: { inputs: VoiceCheckInputs; families: SymptomFamily[] } | undefined,
  options: { includeAssess?: boolean } = {}
): Array<{ type: 'function'; name: string; description: string; parameters: Record<string, any> }> {
  if (!plan) return [];
  try {
    if (plan.inputs.lane === 'ed') {
      const answers = symptomCheckAssessAnswers(plan);
      if (!options.includeAssess || !answers) return [];
      const tool = buildAssessEdSymptomTool({ symptomCheckAnswers: answers });
      return [{ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters as Record<string, any> }];
    }
    const loaded = loadSymptomCheckConfig();
    if (!loaded.ok) return [];
    const tool = buildCheckSymptomTool(loaded.config, plan.families);
    return [{ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters }];
  } catch {
    return [];
  }
}

/** ED lanes: assess_ed_symptom's chest answer fields when the check runs chest on this call (undefined = today's tool). */
export function symptomCheckAssessAnswers(
  plan: { inputs: VoiceCheckInputs; families: SymptomFamily[] } | undefined
): Record<string, unknown> | undefined {
  if (!plan || plan.inputs.lane !== 'ed' || !plan.families.includes('chest')) return undefined;
  const loaded = loadSymptomCheckConfig();
  return loaded.ok ? checkAnswersSchema(loaded.config, ['chest']) : undefined;
}

/** The policy options for a conversation's prompt (null = inactive, today's prompt). */
export function policyOptionsFor(inputs: VoiceCheckInputs | undefined): PolicyOptions | null {
  if (!inputs?.families?.length) return null;
  const tool =
    inputs.lane === 'ed'
      ? inputs.checkTools.includes('assess_ed_symptom')
        ? 'assess_ed_symptom'
        : null
      : inputs.checkTools.includes('check_symptom')
        ? 'check_symptom'
        : null;
  return { lane: inputs.lane, setting: inputs.setting, channel: inputs.surface === 'web' ? 'web' : 'voice', families: inputs.families, tool };
}

/**
 * Resolve the pathway for a call before its prompt and tools are built, so the
 * call can be offered check_symptom from its first turn. Flag first: undefined
 * with no I/O when off; undefined when inactive (any error means inactive).
 */
export async function resolveVoiceSymptomCheck(
  i: Parameters<typeof voiceSymptomCheckInputs>[0],
  deps: { ports?: SymptomCheckPorts; activation?: ActivationDeps } = {}
): Promise<{ inputs: VoiceCheckInputs; families: SymptomFamily[] } | undefined> {
  const inputs = voiceSymptomCheckInputs(i);
  if (!inputs) return undefined;
  try {
    const ports = deps.ports ?? (await import('./ports')).createSymptomCheckPorts();
    const config = ports.config();
    if (!config) return undefined;
    const families = await activeSymptomCheckFamilies(
      inputs.patient,
      {
        lane: inputs.lane,
        surface: inputs.surface,
        language: inputs.patient.language,
        callVariant: inputs.callVariant,
        edConditionIds: inputs.edConditionIds,
      },
      config,
      deps.activation
    );
    return families.length ? { inputs: { ...inputs, families }, families } : undefined;
  } catch {
    return undefined;
  }
}

interface PatientLike {
  id?: string | null;
  organizationId?: string | null;
  language?: string | null;
  caseContext?: unknown;
  conditionRoute?: string | null;
  edDiagnosis?: string | null;
}

/**
 * The per-call inputs, built where the call's prompt is built (sync, no I/O).
 * Undefined with the flag off, without a patient, or when the lane the call
 * was built for is not the patient's lane.
 */
export function voiceSymptomCheckInputs(i: {
  patient: PatientLike | null | undefined;
  voiceProtocol: string | null | undefined;
  callVariant: string | null | undefined;
  surface: VoiceCheckSurface;
  edConditionIds?: readonly string[] | null;
  warningSigns?: readonly string[] | null;
  whereToGo?: EdWhereToGoInputs | null;
  registeredTools?: ReadonlyArray<{ name?: string }> | null;
  /** The conversation's language when it is not the patient's (the web client's session language). */
  language?: string | null;
}): VoiceCheckInputs | undefined {
  if (!isFeatureEnabled('FEATURE_SYMPTOM_CHECK')) return undefined;
  try {
    const patient = i.patient;
    if (!patient?.id) return undefined;
    const lane: SymptomLane = i.voiceProtocol === 'ed_discharge' ? 'ed' : 'non_ed';
    const resolved = resolveSymptomCheckLane({
      edDischargeProtocolEnabled: isEdDischargeProtocolEnabled(),
      conditionRoute: patient.conditionRoute,
      edDiagnosis: patient.edDiagnosis,
    });
    if (resolved !== lane) return undefined;
    const names = new Set((i.registeredTools ?? []).map((t) => t?.name).filter((n): n is string => typeof n === 'string'));
    return {
      patient: {
        id: patient.id,
        organizationId: patient.organizationId ?? null,
        language: i.language ?? patient.language ?? null,
        caseContext: patient.caseContext ?? null,
        conditionRoute: patient.conditionRoute ?? null,
        edDiagnosis: patient.edDiagnosis ?? null,
      },
      lane,
      setting: lane === 'ed' && i.callVariant === 'teach_back' ? 'in_ed' : 'at_home',
      surface: i.surface,
      callVariant: i.callVariant ?? null,
      edConditionIds: [...(i.edConditionIds ?? [])],
      warningSigns: [...(i.warningSigns ?? [])],
      whereToGo: i.whereToGo ?? null,
      checkTools: CHECK_TOOL_NAMES.filter((n) => names.has(n)),
    };
  } catch {
    return undefined;
  }
}

type Handler = (payload: any) => void;
interface Subscribable {
  on(event: string, handler: Handler): unknown;
}

export interface VoiceCheckHost {
  sessionId: string;
  mode: VoiceEscalationMode;
  /** The call's LLMStreamRouter (tool calls, replies, identity events). */
  router: Subscribable;
  /** The escalation listener, on the listener paths. */
  listener?: Subscribable | null;
  transcriptId(): string | null | undefined;
  identityVerified(): boolean;
  /** The conversation so far (the latest patient turn last). */
  history(): Array<{ role: string; content: string }>;
  /**
   * The listener paths (web): hand the next reply a one-turn directive through
   * the listener's own slot; false when another one owns it. Without it the
   * check holds the directive itself (read through directive()) and clears it
   * after one reply.
   */
  oneTurnDirective?(directive: string): boolean;
  /** Push the session config again (the held directive changed). */
  refresh(): void;
  /** A page the check raised (or linked) for this call: the call's emergency flags follow it. */
  onEscalation(level: 'emergency' | 'urgent'): void;
  /** An urgent symptom is already being handled on the call (the nudge stands down). */
  busy?(): boolean;
}

export interface VoiceCheckDeps {
  ports?: SymptomCheckPorts;
  activation?: ActivationDeps;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  setRepeat?: (fn: () => void, ms: number) => unknown;
  clearRepeat?: (handle: unknown) => void;
}

/** What the listener paths read from one observed turn. */
export interface VoiceTurnView {
  outcome: TurnOutcome;
  /** The words the regex net reads (undefined: the whole turn, as today). */
  netTranscript?: string;
  /** For the listener model: a checked symptom with no floor sign becomes this one-turn directive. */
  symptomCheckGate?: (d: { promptType: string; level: string }) => string | null;
}

function escalationIdOf(result: unknown): string | null {
  if (typeof result === 'string' && result.trim()) return result;
  if (result && typeof result === 'object') {
    const id = (result as { escalationId?: unknown }).escalationId;
    if (typeof id === 'string' && id) return id;
  }
  return null;
}

/** The prompt type of a create_escalation / triage_escalation call (its arguments, else its result). */
function promptTypeOf(args: unknown, result: unknown): string | null {
  const read = (v: unknown): string | null => {
    if (!v) return null;
    try {
      const o = typeof v === 'string' ? JSON.parse(v) : v;
      if (!o || typeof o !== 'object') return null;
      const p = (o as { promptType?: unknown; suspectedType?: unknown }).promptType;
      return typeof p === 'string' && p ? p : null;
    } catch {
      return null;
    }
  };
  return read(args) ?? read(result);
}

function levelOf(args: unknown, result: unknown): 'emergency' | 'urgent' | null {
  const read = (v: unknown): string => {
    if (!v) return '';
    try {
      const o = typeof v === 'string' ? JSON.parse(v) : v;
      return o && typeof o === 'object' ? String((o as { level?: unknown }).level ?? '') : '';
    } catch {
      return '';
    }
  };
  const status = result && typeof result === 'object' ? String((result as { status?: unknown }).status ?? '') : '';
  const level = read(result) || read(args);
  if (status === 'emergency_guidance_required' || level === 'emergency') return 'emergency';
  if (level === 'urgent' || level === 'moderate') return 'urgent';
  return null;
}

export class VoiceSymptomCheck {
  private readonly config: SymptomCheckConfig;
  private readonly lang: Lang;
  private readonly whereToGo: WhereToGoConversation | null;
  private readonly seen = new Set<string>();
  private touchHandle: unknown = null;
  private refused = false;
  private stopped = false;
  private readonly emergencies: Array<{ id: string; at: number; promptType: string | null }> = [];
  private readonly ownEscalations = new Set<string>();
  /** The latest observed patient turn. */
  private turn: { seq: number; startedAt: number; outcome: TurnOutcome | null; nudged: boolean } = {
    seq: 0,
    startedAt: 0,
    outcome: null,
    nudged: false,
  };
  /**
   * Replies are tracked on their own clock: the realtime transcript of a
   * patient turn can arrive after the model has already started (or called a
   * tool in) its reply, so a reply counts for a turn when it completes after
   * the turn was observed.
   */
  private replyCalledCheckTool = false;
  private lastReply: { at: number; calledCheckTool: boolean } | null = null;
  private replies = 0;
  /** The nudge, held for the next reply only. */
  private held: { text: string; afterReply: number } | null = null;
  /** The latest any path said: a check is asking on this call. */
  private lastAsking = false;
  /** A check opened earlier (by text, or an earlier call) that this call should pick up early. */
  private earlier: { checkId: string; text: string } | null = null;

  constructor(
    private readonly ports: SymptomCheckPorts,
    config: SymptomCheckConfig,
    private readonly inputs: VoiceCheckInputs,
    private readonly families: SymptomFamily[],
    private readonly host: VoiceCheckHost,
    private readonly deps: VoiceCheckDeps = {}
  ) {
    this.config = config;
    this.lang = String(inputs.patient.language ?? '').toLowerCase().startsWith('es') ? 'es' : 'en';
    this.whereToGo =
      inputs.lane === 'ed'
        ? conversationFromInputs(inputs.whereToGo ?? undefined, {
            language: this.lang,
            setting: inputs.setting,
            channel: 'voice',
          })
        : null;
    this.attach();
  }

  get activeFamilies(): readonly SymptomFamily[] {
    return this.families;
  }

  private channel(): 'voice' | 'web' {
    return this.inputs.surface === 'web' ? 'web' : 'voice';
  }

  private identity(): IdentityState {
    if (this.host.identityVerified()) return 'verified';
    return this.refused ? 'refused' : 'pending';
  }

  private checkTool(): string | null {
    const preferred = this.inputs.lane === 'ed' ? 'assess_ed_symptom' : 'check_symptom';
    if (this.inputs.checkTools.includes(preferred)) return preferred;
    return this.inputs.checkTools[0] ?? null;
  }

  private attach(): void {
    const safe = (fn: Handler): Handler => (payload) => {
      try {
        fn(payload);
      } catch {
        // Listen-only: a handler never touches the call.
      }
    };
    this.host.router.on(
      'function_call_started',
      safe((data) => {
        if ((CHECK_TOOL_NAMES as readonly string[]).includes(String(data?.functionName ?? ''))) this.replyCalledCheckTool = true;
      })
    );
    this.host.router.on(
      'function_call_complete',
      safe((data) => {
        const name = String(data?.functionName ?? '');
        if (name !== 'create_escalation' && name !== 'triage_escalation') return;
        const id = escalationIdOf(data?.result);
        const level = levelOf(data?.arguments, data?.result);
        if (id && level) this.noteEscalation(id, level, promptTypeOf(data?.arguments, data?.result));
      })
    );
    this.host.router.on(
      'response_complete',
      safe(() => {
        this.replies += 1;
        this.lastReply = { at: this.ports.now().getTime(), calledCheckTool: this.replyCalledCheckTool };
        this.replyCalledCheckTool = false;
        if (this.held && this.replies > this.held.afterReply) {
          this.held = null;
          this.host.refresh();
        }
        this.maybeNudge();
      })
    );
    this.host.router.on(
      'identity_failed',
      safe(() => {
        this.refused = true;
      })
    );
    this.host.listener?.on(
      'escalation_activated',
      safe((data) => {
        const id = typeof data?.escalationId === 'string' ? data.escalationId : null;
        if (id) this.noteEscalation(id, data?.level === 'emergency' ? 'emergency' : 'urgent', typeof data?.promptType === 'string' ? data.promptType : null);
      })
    );
  }

  /** The latest patient turn and the Heather turn just before it, and every patient turn of the call. */
  private exchange(text: string): { previousAssistantTurn: string | null; patientTurns: string[] } {
    let history: Array<{ role: string; content: string }> = [];
    try {
      history = this.host.history() ?? [];
    } catch {
      history = [];
    }
    const patientTurns = history.filter((t) => t.role === 'user').map((t) => String(t.content ?? ''));
    let index = history.length - 1;
    while (index >= 0 && !(history[index].role === 'user' && String(history[index].content ?? '').trim() === text.trim())) index -= 1;
    if (index < 0) index = history.length;
    for (let prior = index - 1; prior >= 0; prior -= 1) {
      const t = history[prior];
      if (t.role === 'user') break;
      if (t.role === 'assistant' && String(t.content ?? '').trim()) return { previousAssistantTurn: String(t.content), patientTurns };
    }
    return { previousAssistantTurn: null, patientTurns };
  }

  /**
   * One patient turn. Fire-and-forget on every path; the listener paths await
   * the returned view (bounded by LISTENER_WAIT_MS by the caller's helper).
   * Never rejects.
   */
  async observeTurn(text: string): Promise<VoiceTurnView | null> {
    if (this.stopped || !text.trim()) return null;
    const seq = this.turn.seq + 1;
    this.turn = { seq, startedAt: this.ports.now().getTime(), outcome: null, nudged: false };
    try {
      const { previousAssistantTurn, patientTurns } = this.exchange(text);
      const outcome = await handlePatientTurn(this.ports, {
        patientId: this.inputs.patient.id,
        organizationId: this.inputs.patient.organizationId ?? null,
        channel: this.channel(),
        conversationKey: this.host.sessionId,
        transcriptId: this.host.transcriptId() ?? null,
        lane: this.inputs.lane,
        setting: this.inputs.setting,
        identity: this.identity(),
        text,
        previousAssistantTurn,
        floorNets: [DETECTOR_FLOOR_NET],
        recitationSuppressesNets: true,
        conditionIds: this.inputs.edConditionIds,
        warningSigns: this.inputs.warningSigns,
        families: this.families,
        floorGraceSeconds: this.config.settings.floorGraceSeconds,
        recordFloorWithoutCheck: this.host.mode === 'assistant_tools',
        place: this.inputs.lane === 'ed' ? ({ words }) => placeFromConversation(this.whereToGo, words) : undefined,
        whereToGo: this.whereToGo,
      });
      if (seq === this.turn.seq) this.turn.outcome = outcome;
      this.afterOutcome(outcome);
      logger.info('Symptom check call turn', {
        callflowEvent: 'symptom_check.voice_turn',
        sessionId: this.host.sessionId,
        patientId: this.inputs.patient.id,
        outcome: outcome.kind,
        ...(outcome.kind === 'decided' ? { tier: outcome.tier, rule: outcome.rule } : {}),
        ...(outcome.kind === 'asking' ? { question: outcome.question.id } : {}),
      });
      return this.viewFor(text, outcome, patientTurns, previousAssistantTurn);
    } catch {
      return null;
    }
  }

  /** A tool path moved the check on: what is asking (or decided) now. */
  private noteOutcome(outcome: TurnOutcome | null): void {
    if (!outcome) return;
    if (outcome.kind === 'asking' || outcome.kind === 'await_identity') {
      this.lastAsking = true;
      this.seen.add(outcome.checkId);
      this.ensureTouch();
    } else if (outcome.kind === 'decided') {
      this.lastAsking = false;
      this.seen.delete(outcome.checkId);
    }
  }

  private afterOutcome(outcome: TurnOutcome): void {
    if (outcome.kind === 'asking' || outcome.kind === 'await_identity') this.lastAsking = true;
    else if (outcome.kind === 'decided') this.lastAsking = false;
    if (this.earlier && 'checkId' in outcome && outcome.checkId === this.earlier.checkId) {
      this.earlier = null;
      this.host.refresh();
    }
    if (outcome.kind === 'asking' || outcome.kind === 'await_identity') {
      this.seen.add(outcome.checkId);
      this.ensureTouch();
      this.maybeNudge();
      return;
    }
    if (outcome.kind !== 'decided' || outcome.tier === 'green') return;
    this.seen.delete(outcome.checkId);
    // A floor sign inside the grace settles after it (also when the episode
    // already carries an unanswered page: the settle pages again, invariant 16).
    if (outcome.escalationId && !outcome.graceUntil) {
      this.ownEscalations.add(outcome.escalationId);
      if (outcome.level) this.host.onEscalation(outcome.level);
      return;
    }
    if (outcome.graceUntil) {
      const wait = Math.max(0, outcome.graceUntil.getTime() - this.ports.now().getTime());
      const set = this.deps.setTimer ?? ((fn: () => void, ms: number) => {
        const h = setTimeout(fn, ms);
        (h as { unref?: () => void }).unref?.();
        return h;
      });
      set(() => void this.settleGrace(outcome.checkId, outcome.level ?? 'emergency'), wait);
    }
  }

  /** The floor grace is over: page unless an emergency for this episode already landed (then link it). */
  async settleGrace(checkId: string, level: 'emergency' | 'urgent'): Promise<string | null> {
    try {
      const since = this.ports.now().getTime() - this.config.settings.episodeMinutes * 60_000;
      const existing = [...this.emergencies].reverse().find((e) => e.at >= since) ?? null;
      const id = await settleFloorPage(this.ports, checkId, existing ? { escalationId: existing.id, level: 'emergency', promptType: existing.promptType } : null, {
        whereToGo: this.whereToGo,
      });
      if (id && !existing) {
        this.ownEscalations.add(id);
        this.host.onEscalation(level);
      }
      return id;
    } catch {
      return null;
    }
  }

  private viewFor(text: string, outcome: TurnOutcome, patientTurns: string[], previousAssistantTurn: string | null): VoiceTurnView {
    if (outcome.kind === 'none' || outcome.kind === 'failed') return { outcome };
    const contextFamilies = outcome.kind === 'asking' || outcome.kind === 'await_identity' ? [outcome.family] : [];
    let detection: DetectResult | null = null;
    try {
      detection = detectSymptomMentions(this.config, text, {
        lane: this.inputs.lane,
        previousAssistantTurn,
        contextFamilies: contextFamilies as SymptomFamily[],
        floorNets: [DETECTOR_FLOOR_NET],
      });
    } catch {
      return { outcome };
    }
    // A floor sign: the regex net reads the whole turn and pages as today.
    if (detection.floor) return { outcome };
    const netTranscript = detection.mentions.some((m) => this.families.includes(m.family)) ? detection.scrubbed : undefined;
    const asking = outcome.kind === 'asking' ? outcome : null;
    const gatedTypes = this.gatedPromptTypes();
    const gate = asking
      ? (d: { promptType: string; level: string }): string | null => {
          if (d.level !== 'emergency' || !gatedTypes.has(d.promptType)) return null;
          // Any floor sign anywhere on the call keeps today's handoff.
          for (const turn of patientTurns) {
            try {
              if (detectSymptomMentions(this.config, turn, { lane: this.inputs.lane, floorNets: [DETECTOR_FLOOR_NET] }).floor) return null;
            } catch {
              return null;
            }
          }
          logger.info('Listener emergency became a symptom check question', {
            callflowEvent: 'symptom_check.listener_gate',
            sessionId: this.host.sessionId,
            patientId: this.inputs.patient.id,
            checkId: asking.checkId,
          });
          return symptomCheckListenerDirective({
            question: this.lang === 'es' ? asking.question.text.es : asking.question.text.en,
            tool: this.checkTool(),
            inEd: this.inputs.setting === 'in_ed',
          });
        }
      : undefined;
    return { outcome, ...(netTranscript !== undefined ? { netTranscript } : {}), ...(gate ? { symptomCheckGate: gate } : {}) };
  }

  /** The listener's emergency types for the families checked on this call (chest-pain-syncope covers the heartbeat). */
  private gatedPromptTypes(): Set<string> {
    const types = new Set<string>();
    for (const family of this.families) {
      const red = this.config.families[family].promptTypes[this.inputs.lane]?.red;
      if (red) types.add(red);
      if (family === 'chest') types.add('chest-pain-syncope');
    }
    return types;
  }

  private maybeNudge(): void {
    const t = this.turn;
    const outcome = t.outcome;
    const reply = this.lastReply;
    if (this.stopped || t.nudged || !outcome || outcome.kind !== 'asking') return;
    if (!reply || reply.at < t.startedAt || reply.calledCheckTool) return;
    if (this.host.busy?.()) return;
    const directive = symptomCheckNudgeDirective({
      question: this.lang === 'es' ? outcome.question.text.es : outcome.question.text.en,
      tool: this.checkTool(),
      inEd: this.inputs.setting === 'in_ed',
    });
    let armed = false;
    if (this.host.oneTurnDirective) armed = this.host.oneTurnDirective(directive);
    else if (!this.held) {
      this.held = { text: directive, afterReply: this.replies };
      this.host.refresh();
      armed = true;
    }
    if (armed) {
      t.nudged = true;
      logger.info('Symptom check nudge armed', {
        callflowEvent: 'symptom_check.nudge',
        sessionId: this.host.sessionId,
        checkId: outcome.checkId,
      });
    }
  }

  /**
   * An escalation raised on this call (the model, the listener, the 9-1-1
   * safety net). One episode pages once: it is linked to the open check, or to
   * a check decided within episodeMinutes with no row yet; an emergency while
   * the check asks ends the check RED with that row.
   */
  noteEscalation(escalationId: string | null | undefined, level: 'emergency' | 'urgent', promptType: string | null = null): void {
    if (!escalationId || this.ownEscalations.has(escalationId)) return;
    if (level === 'emergency') this.emergencies.push({ id: escalationId, at: this.ports.now().getTime(), promptType });
    const outcome = this.turn.outcome;
    const asking = outcome && (outcome.kind === 'asking' || outcome.kind === 'await_identity') ? outcome : null;
    void (async () => {
      if (asking && level === 'emergency' && escalationRelatesToSymptomCheck(promptType)) {
        this.lastAsking = false;
        await forceRed(this.ports, asking.checkId, {
          rule: 'net_emergency',
          existingEmergencyEscalationId: escalationId,
          whereToGo: this.whereToGo,
        });
        this.seen.delete(asking.checkId);
        return;
      }
      await linkModelEscalation(this.ports, { patientId: this.inputs.patient.id, escalationId, level, promptType });
    })().catch(() => undefined);
  }

  private ensureTouch(): void {
    if (this.touchHandle || this.stopped) return;
    const every = Math.max(5, this.config.settings.lastSeenRefreshSeconds) * 1000;
    const repeat = this.deps.setRepeat ?? ((fn: () => void, ms: number) => {
      const h = setInterval(fn, ms);
      (h as { unref?: () => void }).unref?.();
      return h;
    });
    this.touchHandle = repeat(() => void this.touch(), every);
  }

  /** Refresh last_seen_at on every check this call is asking; stop when none is. */
  async touch(): Promise<number> {
    let touched = 0;
    for (const id of [...this.seen]) {
      try {
        const row = await this.ports.checks.findSymptomCheckById(id);
        if (row && row.status === 'asking' && (await touchSeen(this.ports.checks, row, this.ports.now()))) touched += 1;
        else this.seen.delete(id);
      } catch {
        // The next tick tries again.
      }
    }
    if (this.seen.size === 0) this.stopTouch();
    return touched;
  }

  private stopTouch(): void {
    if (!this.touchHandle) return;
    (this.deps.clearRepeat ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>)))(this.touchHandle);
    this.touchHandle = null;
  }

  /** The handler's context for this call. */
  private toolContext(): CheckToolContext {
    let history: Array<{ role: string; content: string }> = [];
    try {
      history = this.host.history() ?? [];
    } catch {
      history = [];
    }
    const lastAssistant = [...history].reverse().find((t) => t.role === 'assistant' && String(t.content ?? '').trim());
    return {
      patientId: this.inputs.patient.id,
      organizationId: this.inputs.patient.organizationId ?? null,
      channel: this.channel(),
      conversationKey: this.host.sessionId,
      transcriptId: this.host.transcriptId() ?? null,
      lane: this.inputs.lane,
      setting: this.inputs.setting,
      identity: this.identity(),
      lang: this.lang,
      families: this.families,
      conditionIds: this.inputs.edConditionIds,
      warningSigns: this.inputs.warningSigns,
      whereToGo: this.whereToGo,
      previousAssistantTurn: lastAssistant ? String(lastAssistant.content) : null,
      destinationLabel: this.inputs.destinationLabel ?? null,
    };
  }

  /** assess_ed_symptom on an ED call: chest through the check (null = not chest; the bank answers). */
  async handleAssess(args: Record<string, unknown>, extra: { nonChestRed: boolean }): Promise<AssessEdSymptomResult | null> {
    if (this.inputs.lane !== 'ed' || !this.families.includes('chest')) return null;
    const delegated = await delegateAssessToSymptomCheck(args, this.toolContext(), extra, { ports: this.ports });
    if (!delegated) return null;
    const o = delegated.outcome;
    this.noteOutcome(o);
    if (o.kind === 'decided' && o.tier !== 'green' && o.escalationId && o.level) this.host.onEscalation(o.level);
    if (this.earlier) {
      this.earlier = null;
      this.host.refresh();
    }
    return delegated.result;
  }

  /** triage_escalation's RED rules the check owns, on this call (null = today's path). */
  async handleTriage(i: { text: string }): Promise<TriageSymptomCheckResult | null> {
    const ran = await triageThroughSymptomCheck(i, this.toolContext(), { ports: this.ports });
    if (!ran) return null;
    this.noteOutcome(ran.outcome);
    if (ran.result.status === 'decided' && ran.result.tier !== 'green' && ran.result.escalationId && ran.result.level) {
      this.host.onEscalation(ran.result.level);
    }
    return ran.result;
  }

  /** What the call's router gets (streamRouter setSymptomCheck). */
  routerHooks(): SymptomCheckRouterHooks {
    return {
      tool: (args) => this.handleTool(args),
      assess: (args, extra) => this.handleAssess(args, extra),
      triage: (i) => this.handleTriage(i),
      guard: (request) => this.guard(request),
      askingRefusal: () => this.askingRefusal(),
    };
  }

  /**
   * create_escalation gains `floorSign` (the named 9-1-1 signs) while the check
   * runs on this call; every other tool is the same object.
   */
  decorateTools<T extends { name: string; parameters: Record<string, any> }>(tools: T[]): T[] {
    return tools.map((tool) => (tool.name === 'create_escalation' ? withFloorSign(tool, floorSignValues(this.config, this.families)) : tool));
  }

  /** The server guard for a model's create_escalation on this call. */
  async guard(request: { promptType: string; level: string; reason: string; patientMessage: string; floorSign: string | null }) {
    let history: Array<{ role: string; content: string }> = [];
    try {
      history = this.host.history() ?? [];
    } catch {
      history = [];
    }
    const liveTurns = history.filter((t) => t.role === 'user').map((t) => String(t.content ?? ''));
    const answer = await guardModelEscalation(request, this.toolContext(), {
      liveTurns,
      ...(this.inputs.lane === 'ed' ? { nonChestRed: (text: string) => edNonChestRed(text, this.inputs.edConditionIds) } : {}),
    }, { ports: this.ports });
    if (answer) this.lastAsking = true;
    return answer;
  }

  /** While a check asks on this call, end_conversation is refused with this line (null = not asking). */
  askingRefusal(): string | null {
    const o = this.turn.outcome;
    const asking = this.lastAsking || (o && (o.kind === 'asking' || o.kind === 'await_identity'));
    if (!asking || this.stopped) return null;
    const family = o && 'family' in o && o.family !== 'floor' ? (o.family as SymptomFamily) : this.families[0];
    const line = sayNineOneOne(unresolvedLines(this.config, { family, lane: this.inputs.lane, lang: this.lang }), this.lang);
    return `A symptom check is still open. Ask the next question. If they need to go, say the check's unresolved line, then end the call: "${line}"`;
  }

  /** check_symptom on this call (the router dispatches here; lib/symptom-check/tool-handler.ts). */
  async handleTool(args: unknown): Promise<CheckSymptomToolResult> {
    const ran = await runCheckSymptomTool(args, this.toolContext(), { ports: this.ports });
    this.noteOutcome(ran.outcome);
    const result = ran.result;
    if (result.status === 'decided' && result.tier !== 'green' && result.escalated) {
      this.host.onEscalation(result.tier === 'red' ? 'emergency' : 'urgent');
    }
    if (this.earlier && result.status !== 'unavailable') {
      this.earlier = null;
      this.host.refresh();
    }
    return result;
  }

  /**
   * A call that starts while a check is open picks it up early (sibling 5.3,
   * "Across channels"): the open-check line rides the call's instructions,
   * after identity is verified, until this call has advanced the check.
   */
  async loadEarlier(): Promise<void> {
    try {
      const open = await this.ports.checks.listOpenSymptomChecks(this.inputs.patient.id);
      const row = open.find((c) => (this.families as string[]).includes(c.family) && c.conversationKey !== this.host.sessionId);
      if (!row) return;
      const family = this.config.families[row.family as SymptomFamily];
      const qid = row.pendingQuestion && family.questions[row.pendingQuestion] && !family.questions[row.pendingQuestion].channels
        ? row.pendingQuestion
        : Object.values(family.questions).find((q) => q.screen && !q.channels)?.id;
      if (!qid) return;
      const question = this.lang === 'es' ? family.questions[qid].text.es : family.questions[qid].text.en;
      const text = symptomCheckOpenEarlierDirective({ familyName: family.name.en, question, tool: this.checkTool() });
      this.seen.add(row.id);
      // The listener paths (web) deliver it once through the listener's slot; calls hold it.
      if (this.host.oneTurnDirective) this.host.oneTurnDirective(text);
      else {
        this.earlier = { checkId: row.id, text };
        this.host.refresh();
      }
      logger.info('Symptom check open from earlier; this call picks it up', {
        callflowEvent: 'symptom_check.voice_earlier',
        sessionId: this.host.sessionId,
        checkId: row.id,
        channel: row.channel,
      });
    } catch {
      // Nothing to pick up.
    }
  }

  /** The held one-turn nudge, or the open-from-earlier line, for the next reply's instructions. */
  directive(): string | undefined {
    if (this.held) return this.held.text;
    if (this.earlier && this.host.identityVerified()) return this.earlier.text;
    return undefined;
  }

  /** The checks this call asked (call end resolves them, also a text check picked up here: R2 P1-13). */
  touchedCheckIds(): string[] {
    return [...this.seen];
  }

  /** Call end. Pending grace pages still land (the call-end hook resolves checks still asking). */
  stop(): void {
    this.stopped = true;
    this.held = null;
    this.stopTouch();
  }
}

/** create_escalation with the floorSign field (FEATURE_SYMPTOM_CHECK, active conversations only). */
export function withFloorSign<T extends { parameters: Record<string, any> }>(tool: T, values: string[]): T {
  const params = tool.parameters ?? {};
  return {
    ...tool,
    parameters: {
      ...params,
      properties: {
        ...(params.properties ?? {}),
        floorSign: {
          type: 'string',
          enum: values,
          description:
            'Only when you heard or were told an immediate 9-1-1 sign: which one (audible_distress = they cannot speak in full sentences or are struggling to breathe on the call; says_emergency = they say it is an emergency). Leave it out otherwise.',
        },
      },
    },
  };
}

/**
 * Create the call's symptom check, or null when the pathway is inactive for
 * this patient and conversation (any error means inactive). Never throws.
 */
export async function startVoiceSymptomCheck(
  inputs: VoiceCheckInputs | undefined,
  host: VoiceCheckHost,
  deps: VoiceCheckDeps = {}
): Promise<VoiceSymptomCheck | null> {
  if (!inputs || !isFeatureEnabled('FEATURE_SYMPTOM_CHECK')) return null;
  try {
    const ports = deps.ports ?? (await import('./ports')).createSymptomCheckPorts();
    const config = ports.config();
    if (!config) return null;
    const families =
      inputs.families ??
      (await activeSymptomCheckFamilies(
        inputs.patient,
        {
          lane: inputs.lane,
          surface: inputs.surface,
          language: inputs.patient.language,
          callVariant: inputs.callVariant,
          edConditionIds: inputs.edConditionIds,
        },
        config,
        deps.activation
      ));
    if (!families.length) return null;
    logger.info('Symptom check active on this call', {
      callflowEvent: 'symptom_check.voice_active',
      sessionId: host.sessionId,
      patientId: inputs.patient.id,
      families: families.join(','),
      mode: host.mode,
      setting: inputs.setting,
    });
    const check = new VoiceSymptomCheck(ports, config, inputs, families, host, deps);
    await check.loadEarlier();
    return check;
  } catch {
    return null;
  }
}

/** The listener paths: wait for the observer at most LISTENER_WAIT_MS; null means read the whole turn, as today. */
export async function observeForListener(check: VoiceSymptomCheck, text: string, waitMs = LISTENER_WAIT_MS): Promise<VoiceTurnView | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    // Never rejects (R2 P2-21): a failed observer means the listener reads the whole turn, as today.
    return await Promise.race([check.observeTurn(text).catch(() => null), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
