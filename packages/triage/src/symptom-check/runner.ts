/**
 * Symptom check runner: the ONLY side-effect path of the pathway (sibling
 * section 5.3). It opens, advances and decides checks (through the one writer,
 * state.ts), creates the escalation for every RED and YELLOW it decides (the
 * ports wrap processEscalationToolCall), records GREEN as a clinical-concern
 * observation, and handles unresolved checks (the escalation plus the
 * unresolved text).
 *
 * Callers (phase 2): the voice observer and the SMS webhook's deterministic
 * step (handlePatientTurn), the tool handlers (handlePatientTurn with the
 * model's fields), the model's own create_escalation (linkModelEscalation),
 * the sweep and call end (sweep.ts).
 *
 * Rules kept here:
 *   - it never throws into a live turn: every entry point catches and returns
 *     { kind: 'failed' }, and the caller then gives that message today's
 *     behaviour, page included;
 *   - a decided RED or YELLOW always gets an escalation: at once, or after
 *     floorGraceSeconds when the voice observer saw a floor sign the model may
 *     escalate itself (the sweep pages it if nobody did);
 *   - one episode, one page: a row that already carries an escalation appends
 *     to it, and pages again only for a floor sign or RED it did not carry;
 *   - logging is ids and codes only, never the patient's words.
 */
import { decideSymptomCheck, prefillFromWords, screenCleared, usableAnswers } from './decide';
import { unresolvedLines, type PlaceLine } from './lines';
import type { WhereToGoConversation } from '../where-to-go/types';
import { detectSymptomMentions, familiesCheckedOn, type FloorHit, type NamedFloorNet } from './detect';
import { buildDecisionFeatures } from './inputs';
import type { RiskContext } from './risk-context';
import { normalizeEscalationCategory } from '../escalation-prompts';
import {
  claimEscalation,
  claimUnresolvedText,
  decideCheck,
  holdMention,
  linkEscalation,
  linkObservation,
  markUnresolved,
  openCheck,
  openDecidedCheck,
  recordAnswers,
  recordQuestion,
  releaseEscalationClaim,
  type CheckFamily,
  type UnresolvedReason,
} from './state';
import type { SymptomCheckRow, SymptomCheckStore } from './store';
import { affirmedIn, parseSimpleAnswer } from './text';
import type {
  AnswerValue,
  Answers,
  Bilingual,
  CompiledFamily,
  IdentityState,
  Lang,
  SymptomChannel,
  SymptomCheckConfig,
  SymptomFamily,
  SymptomLane,
  SymptomSetting,
  Tier,
} from './types';
import { SYMPTOM_FAMILIES } from './types';

// ─── Ports ───────────────────────────────────────────────────────────────────

export interface EscalateRequest {
  patientId: string;
  transcriptId: string | null;
  promptType: string;
  level: 'emergency' | 'urgent';
  /** `[symptom-check:<family>:<rule>] <the answers in plain words>` */
  reason: string;
  /** The opening words (capped at 160 characters). */
  patientMessage: string;
  episodeKey: string;
  /** The escalation this episode already has. */
  existingEscalationId: string | null;
  /** Page again: a floor sign or RED decision the row did not already carry. */
  repage: boolean;
  /** ED lane: the conversation's where-to-go inputs (WS-B), so the row records patient_destination. */
  whereToGo?: WhereToGoConversation | null;
}

export interface EscalateResult {
  escalationId: string | null;
  status: 'created' | 'duplicate_existing' | 'appended' | 'failed';
}

export interface ObservationRequest {
  patientId: string;
  transcriptId: string | null;
  family: CheckFamily;
  rule: string;
  summary: string;
  channel: SymptomChannel;
}

export interface TextRequest {
  patientId: string;
  body: Bilingual;
  kind: 'unresolved';
  checkId: string;
}

export interface TextResult {
  sent: boolean;
  /** outreach_stopped: an admin stopped all outreach for this patient (0123). */
  reason?: 'opted_out' | 'hold' | 'failed' | 'no_phone' | 'demo_guard' | 'no_texts' | 'outreach_stopped';
}

export type LogFields = Record<string, string | number | boolean | null>;

export interface SymptomCheckPorts {
  checks: SymptomCheckStore;
  now(): Date;
  config(): SymptomCheckConfig | null;
  escalate(request: EscalateRequest): Promise<EscalateResult>;
  recordObservation(request: ObservationRequest): Promise<{ id: string } | null>;
  sendText(request: TextRequest): Promise<TextResult>;
  /** ED lane: the where-to-go line for a row with no live conversation (the unresolved text). */
  placeFor?(row: SymptomCheckRow): Promise<PlaceLine | null>;
  stampHeartbeat(now: Date): Promise<void>;
  log: {
    info(event: string, fields?: LogFields): void;
    warn(event: string, fields?: LogFields): void;
    error(event: string, fields?: LogFields): void;
  };
}

// ─── Inputs and outcomes ─────────────────────────────────────────────────────

export interface PatientTurn {
  patientId: string;
  organizationId: string | null;
  channel: SymptomChannel;
  /** The call session id, or the SMS transcript id. */
  conversationKey: string;
  transcriptId?: string | null;
  /** The lane this conversation's prompt and tools were built for (isSymptomCheckActiveFor agreed). */
  lane: SymptomLane;
  setting: SymptomSetting;
  /** Texts: 'verified'. Calls: the identity gate's state. */
  identity: IdentityState;
  /** This turn's words (the patient's, or a caregiver's on their line). */
  text: string;
  previousAssistantTurn?: string | null;
  floorNets?: readonly NamedFloorNet[];
  /**
   * Remove teach-back recitation clauses before today's nets read the turn.
   * The voice observer sets it (the phone's regex net already skips them, and
   * a floor the observer records on an assistant_tools call is a new page).
   */
  recitationSuppressesNets?: boolean;
  /** The patient's ED knowledge-bank conditions (chest on ED lanes). */
  conditionIds?: readonly string[];
  /** The bank found a RED that survives removing the chest words. */
  nonChestRed?: boolean;
  /** Their own discharge warning signs. */
  warningSigns?: readonly string[];
  risk?: RiskContext | null;
  /** The model's tool fields per family (the call and web tool path). */
  modelAnswers?: Partial<Record<SymptomFamily, Answers>>;
  /**
   * The family the model's check tool named. Used only to find that family's
   * check decided moments ago (SAME_TURN_MS), so the tool repeats the decision
   * the observer just made ("no" mentions nothing); it never opens a check.
   */
  toolFamily?: SymptomFamily | null;
  /** "HELP" while a chest or breathing check is open counts as unsure on the danger screen (D17). */
  helpKeyword?: boolean;
  /** The voice observer: the model's own escalation may land within this many seconds. 0 = escalate now. */
  floorGraceSeconds?: number;
  /**
   * The voice observer on assistant_tools calls: a floor sign with no checked
   * symptom is recorded as a decided RED row so the page lands after the grace
   * even if the model never escalates (today these calls have no deterministic
   * floor page). Texts leave it to today's listener.
   */
  recordFloorWithoutCheck?: boolean;
  /** Families the pathway is active for on this conversation (isSymptomCheckActiveFor); default: every family checked on the lane. */
  families?: readonly SymptomFamily[];
  /** ED lane: the where-to-go line for a YELLOW (WS-B resolveForConversation). */
  place?: (input: { family: SymptomFamily; words: string }) => PlaceLine | null;
  /** ED lane: the conversation's where-to-go inputs, carried into the escalation. */
  whereToGo?: WhereToGoConversation | null;
}

export interface AskedQuestion {
  id: string;
  text: Bilingual;
  reask: boolean;
  firstText: boolean;
}

export type TurnOutcome =
  | { kind: 'none'; floor: FloorHit | null }
  | { kind: 'failed'; reason: string }
  | { kind: 'asking'; checkId: string; family: SymptomFamily; question: AskedQuestion }
  | { kind: 'await_identity'; checkId: string; family: SymptomFamily }
  | {
      kind: 'decided';
      checkId: string;
      family: CheckFamily;
      tier: Tier;
      rule: string;
      why: Bilingual;
      escalationId: string | null;
      observationId: string | null;
      floor: FloorHit | null;
      /** The voice observer's grace: no page before this (the model may escalate itself). */
      graceUntil: Date | null;
      /** ED YELLOW: where to send them (WS-B). */
      place: PlaceLine | null;
      level: 'emergency' | 'urgent' | null;
    }
  | {
      kind: 'absorbed';
      checkId: string;
      family: SymptomFamily;
      tier: Tier;
      safetyLine: Bilingual;
      /** The decision's why line (the tool repeats the decision when it landed moments ago). */
      why: Bilingual | null;
      /** Decided within SAME_TURN_MS: the same patient turn the observer already decided. */
      recent: boolean;
      escalationId: string | null;
    };

// ─── Plain words for the care team (fixed labels, no free text) ──────────────

const CHANNEL_WORD: Record<SymptomChannel, string> = { voice: 'call', sms: 'text', web: 'web' };
const FAMILY_WORD: Record<CheckFamily, string> = { chest: 'Chest', breathing: 'Breathing', heart_rhythm: 'Heartbeat', floor: 'Emergency sign' };

const ANSWER_LABELS: Record<string, (v: AnswerValue) => string> = {
  sinceHome: (v) => `came back since home: ${v}`,
  dangerSigns: (v) => `danger signs ${v}`,
  spreads: (v) => `spreading ${v}`,
  sameAsEd: (v) => (v === 'same' ? 'same pain as the ED visit' : v === 'different' ? 'a new or different pain' : 'same or different: unsure'),
  comparedToDischarge: (v) => `compared with discharge: ${v}`,
  pressureType: (v) => `pressure-type ${v}`,
  exertional: (v) => `comes on with activity: ${v}`,
  easesWithRest: (v) => `eases with rest: ${v}`,
  now: (v) => `there now: ${v}`,
  minutes: (v) => (v === 'unsure' ? 'how long: unsure' : `lasted about ${v} minutes`),
  comparedToBaseline: (v) => `compared with usual: ${v}`,
  inEdCompare: (v) => `compared with arrival: ${String(v).replace('_', ' ')}`,
  step0: (v) => `struggling to breathe now: ${v}`,
  onset: (v) => `onset: ${v}`,
  restVsExertion: (v) => `at rest or with exertion: ${v}`,
  comparedToUsual: (v) => `compared with usual: ${String(v).replace(/_/g, ' ')}`,
  associated: (v) => `associated symptoms: ${v}`,
  knownTrigger: (v) => `known trigger: ${v}`,
  dangerScreen: (v) => `faint, chest pain or breathless with it: ${v}`,
  newOrMore: (v) => `new or more than usual: ${v}`,
};

/** "Chest check (text): danger signs no; same pain as the ED visit; compared with discharge: worse. Rule C7." */
export function describeCheck(family: CheckFamily, channel: SymptomChannel, answers: Readonly<Record<string, AnswerValue>>, rule: string): string {
  const parts = Object.entries(answers)
    .filter(([k]) => ANSWER_LABELS[k])
    .map(([k, v]) => ANSWER_LABELS[k](v));
  const body = parts.length ? `: ${parts.join('; ')}` : '';
  return `${FAMILY_WORD[family]} check (${CHANNEL_WORD[channel]})${body}. Rule ${rule}.`;
}

function tag(family: CheckFamily, rule: string): string {
  return `[symptom-check:${family}:${rule}]`;
}

function promptTypeFor(
  config: SymptomCheckConfig,
  family: CheckFamily,
  lane: SymptomLane,
  tier: 'red' | 'yellow',
  floor?: FloorHit | null,
  rule?: string | null
): string {
  if (family === 'floor') {
    // The rule keeps the prompt type today's net chose ("floor:detector:anaphylaxis").
    const fromRule = (rule ?? '').match(/^floor:(?:rubric|detector):([a-z0-9-]+)$/)?.[1];
    return floor?.promptType ?? fromRule ?? (lane === 'ed' ? 'ed-red-flag' : 'chest-pain-syncope');
  }
  const types = config.families[family].promptTypes[lane] ?? config.families[family].promptTypes.non_ed!;
  return types[tier];
}

// ─── Escalation helpers ──────────────────────────────────────────────────────

/** Escalate a row's decision (or its unresolved state) and link the escalation. Returns its id, or null. */
export async function escalateRow(
  ports: SymptomCheckPorts,
  config: SymptomCheckConfig,
  row: SymptomCheckRow,
  i: {
    tier: 'red' | 'yellow';
    rule: string;
    pagedFor: string;
    floor?: FloorHit | null;
    level?: 'emergency' | 'urgent';
    whereToGo?: WhereToGoConversation | null;
  }
): Promise<string | null> {
  const family = row.family as CheckFamily;
  const level = i.level ?? (i.tier === 'red' ? 'emergency' : 'urgent');
  const alreadyCarried = (row.pagedFor ?? []).includes(i.pagedFor);
  const request: EscalateRequest = {
    patientId: row.patientId,
    transcriptId: row.transcriptId ?? null,
    promptType: promptTypeFor(config, family, row.lane as SymptomLane, level === 'emergency' ? 'red' : 'yellow', i.floor, row.rule),
    level,
    reason: `${tag(family, i.rule)} ${describeCheck(family, row.channel as SymptomChannel, row.answers ?? {}, i.rule)}`,
    patientMessage: row.openingWords ?? '',
    episodeKey: row.episodeKey,
    existingEscalationId: row.escalationId ?? null,
    repage: Boolean(row.escalationId) && !alreadyCarried && level === 'emergency',
    ...(i.whereToGo ? { whereToGo: i.whereToGo } : {}),
  };
  let result: EscalateResult;
  try {
    result = await ports.escalate(request);
  } catch {
    result = { escalationId: null, status: 'failed' };
  }
  ports.log.info('symptom_check.escalated', {
    checkId: row.id,
    family,
    rule: i.rule,
    level,
    status: result.status,
    repage: request.repage,
  });
  if (!result.escalationId) return null;
  const fresh = (await ports.checks.findSymptomCheckById(row.id).catch(() => null)) ?? row;
  const linked = await linkEscalation(ports.checks, fresh, { escalationId: result.escalationId, level, pagedFor: i.pagedFor, now: ports.now() });
  if (!linked.ok) ports.log.warn('symptom_check.link_failed', { checkId: row.id, code: linked.code });
  return result.escalationId;
}

/** A claim on a row's escalation older than this is taken over (the sweep's ESCALATION_CLAIM_STALE_MS). */
const CLAIM_STALE_MS = 2 * 60 * 1000;

/**
 * escalateRow behind the escalation claim (R2 SC-6): the sweep's unescalated
 * pass can see a row the moment it is decided or unresolved, so the inline
 * page claims first and releases on failure (the sweep then retries). A row
 * that already carries an escalation is paged again directly (its repage).
 */
async function escalateClaimed(
  ports: SymptomCheckPorts,
  config: SymptomCheckConfig,
  row: SymptomCheckRow,
  i: Parameters<typeof escalateRow>[3]
): Promise<string | null> {
  if (row.escalationId) return escalateRow(ports, config, row, i);
  const claimed = await claimEscalation(ports.checks, row, { now: ports.now(), staleAfterMs: CLAIM_STALE_MS });
  if (!claimed) return null;
  const id = await escalateRow(ports, config, claimed, i);
  if (!id) {
    await releaseEscalationClaim(ports.checks, claimed);
    ports.log.error('symptom_check.escalation_failed', { checkId: row.id, rule: i.rule });
  }
  return id;
}

/** Escalation categories that can stand for a chest, breathing or heartbeat RED (R2 P1-14). */
const RELATED_CATEGORIES = new Set([
  'chest-pain',
  'dyspnea',
  'arrhythmia-palpitations',
  'hypoperfusion',
  'ed-red-flag',
  'emergency-referral-911',
  'airway-obstruction',
  'anaphylaxis',
  'pulmonary-embolism',
]);

/** An escalation of this prompt type can stand for a chest, breathing or heartbeat RED (unknown = the 9-1-1 safety net: yes). */
export function escalationRelatesToSymptomCheck(promptType: string | null | undefined): boolean {
  return !promptType || RELATED_CATEGORIES.has(normalizeEscalationCategory(promptType));
}

/**
 * Is this escalation about the check's symptom? An unknown prompt type (the
 * 9-1-1 safety net) counts; an unrelated alert (a refill, an infection) never
 * stands for the check's page.
 */
function relatedToCheck(config: SymptomCheckConfig, row: SymptomCheckRow, promptType: string | null | undefined): boolean {
  if (!promptType) return true;
  const category = normalizeEscalationCategory(promptType);
  if (RELATED_CATEGORIES.has(category)) return true;
  const lane = row.lane as SymptomLane;
  const family = row.family as CheckFamily;
  return (['red', 'yellow'] as const).some((tier) => normalizeEscalationCategory(promptTypeFor(config, family, lane, tier, null, row.rule)) === category);
}

async function recordGreen(ports: SymptomCheckPorts, row: SymptomCheckRow, rule: string): Promise<string | null> {
  const family = row.family as CheckFamily;
  let observation: { id: string } | null = null;
  try {
    observation = await ports.recordObservation({
      patientId: row.patientId,
      transcriptId: row.transcriptId ?? null,
      family,
      rule,
      summary: `${tag(family, rule)} ${describeCheck(family, row.channel as SymptomChannel, row.answers ?? {}, rule)} Noted, no alert.`,
      channel: row.channel as SymptomChannel,
    });
  } catch {
    observation = null;
  }
  if (!observation) {
    // GREEN is never silent: with no observation the care team still has to see it.
    ports.log.error('symptom_check.observation_failed', { checkId: row.id, family });
    return null;
  }
  const fresh = (await ports.checks.findSymptomCheckById(row.id).catch(() => null)) ?? row;
  await linkObservation(ports.checks, fresh, { observationId: observation.id, now: ports.now() });
  return observation.id;
}

// ─── New information after a decision (sibling 5.3: absorbing repeat mentions) ─

function hasNewInformation(family: CompiledFamily, decided: SymptomCheckRow, text: string, floor: FloorHit | null): boolean {
  if (floor) return true;
  const worseOrNew: RegExp[] = [];
  for (const [varId, byValue] of Object.entries(family.answerLexicon)) {
    for (const [value, patterns] of Object.entries(byValue)) {
      const severe =
        (varId === 'comparedToDischarge' && value === 'worse') ||
        (varId === 'sameAsEd' && value === 'different') ||
        (varId === 'comparedToBaseline' && (value === 'new' || value === 'worse')) ||
        (varId === 'comparedToUsual' && value === 'new_or_worse') ||
        (varId === 'inEdCompare' && value === 'new_or_worse') ||
        (varId === 'newOrMore' && value === 'yes');
      if (severe) worseOrNew.push(...patterns);
    }
  }
  if (affirmedIn(text, worseOrNew)) return true;
  // After C5 (the pain had not come back), any pain now is new.
  if ((decided.rule ?? '').split('|').includes('C5') && prefillFromWords(family, text).now === 'yes') return true;
  return false;
}

// ─── The turn ────────────────────────────────────────────────────────────────

const EPISODE = (patientId: string, family: CheckFamily, at: Date) => `${patientId}:${family}:${at.getTime()}`;

// ─── The same patient turn, seen twice ───────────────────────────────────────

/** How long the same words on the same check count as the same patient turn. */
export const SAME_TURN_MS = 3 * 60 * 1000;
const RECENT_TURN_LIMIT = 1000;
const recentTurns = new Map<string, { key: string; at: number }>();

const turnKey = (text: string) => text.trim().toLowerCase().replace(/\s+/g, ' ');

function rememberTurn(checkId: string, text: string, now: Date): void {
  recentTurns.delete(checkId);
  recentTurns.set(checkId, { key: turnKey(text), at: now.getTime() });
  if (recentTurns.size > RECENT_TURN_LIMIT) recentTurns.delete(recentTurns.keys().next().value as string);
}

function isSameTurn(checkId: string, text: string, now: Date): boolean {
  const seen = recentTurns.get(checkId);
  return Boolean(seen && seen.key === turnKey(text) && now.getTime() - seen.at <= SAME_TURN_MS);
}

/**
 * The why line a decision was given, for the second read of the same turn (the
 * row keeps the rule, not the floor sign that fired on a later turn, so
 * whyForDecidedRow alone would fall back to the family's default why).
 */
const decidedWhys = new Map<string, { why: Bilingual; at: number }>();

function rememberWhy(checkId: string, why: Bilingual | null | undefined, now: Date): void {
  if (!why) return;
  decidedWhys.delete(checkId);
  decidedWhys.set(checkId, { why, at: now.getTime() });
  if (decidedWhys.size > RECENT_TURN_LIMIT) decidedWhys.delete(decidedWhys.keys().next().value as string);
}

function recentWhy(checkId: string, now: Date): Bilingual | null {
  const seen = decidedWhys.get(checkId);
  return seen && now.getTime() - seen.at <= SAME_TURN_MS ? seen.why : null;
}

/** Test seam. */
export function resetSymptomCheckTurnMemory(): void {
  recentTurns.clear();
  decidedWhys.clear();
}

/**
 * The model's tool fields: a value that counts only when asked (a "no" to the
 * danger screen) is dropped unless the check has asked a question that fills
 * it. Otherwise a model could skip a question by answering it for the patient.
 */
function sanitizeModelAnswers(family: CompiledFamily, answers: Answers, check: SymptomCheckRow | null): Record<string, AnswerValue> {
  const asked = new Set<string>([...(check?.asked ?? []), ...(check?.pendingQuestion ? [check.pendingQuestion] : [])]);
  const out: Record<string, AnswerValue> = {};
  for (const [id, value] of Object.entries(answers)) {
    const v = family.vars[id];
    if (!v || value === undefined || value === null) continue;
    if (v.kind === 'minutes') {
      const n = typeof value === 'number' ? value : String(value).trim().toLowerCase() === 'unsure' ? 'unsure' : Number(String(value).trim());
      if (n === 'unsure' || (typeof n === 'number' && Number.isFinite(n) && n >= 0)) out[id] = n;
      continue;
    }
    const s = String(value);
    if (!v.values.includes(s)) continue;
    if (v.countsOnlyIfAsked.includes(s) && !(family.askedVia[id] ?? []).some((q) => asked.has(q))) continue;
    out[id] = s;
  }
  return out;
}

/** The why line of a decided row, from its rule (the tool repeats a decision made moments ago). */
export function whyForDecidedRow(
  config: SymptomCheckConfig,
  row: Pick<SymptomCheckRow, 'family' | 'rule' | 'decision'> & Partial<Pick<SymptomCheckRow, 'pagedFor' | 'openingWords'>>
): Bilingual | null {
  if (!(SYMPTOM_FAMILIES as readonly string[]).includes(row.family)) return null;
  const family = config.families[row.family as SymptomFamily];
  const tier = row.decision as Tier | null;
  const first = String(row.rule ?? '').split('|')[0];
  // A floor sign's own why: from the page it carried, else from the opening words.
  const floorWhy = (): Bilingual | null => {
    const paged = (row.pagedFor ?? []).find((p) => p.startsWith('floor:'))?.slice('floor:'.length);
    const byPage = paged ? family.floor.find((f) => `${row.family}:${f.id}` === paged || f.id === paged) : undefined;
    if (byPage) return byPage.why;
    const words = row.openingWords ?? '';
    return family.floor.find((f) => affirmedIn(words, f.patterns))?.why ?? null;
  };
  if (first.startsWith('floor:')) {
    const id = first.slice('floor:'.length);
    return family.floor.find((f) => `${row.family}:${f.id}` === id || f.id === id)?.why ?? floorWhy();
  }
  for (const group of family.groups) {
    const hit = group.rows.find((r) => r.rule === first || r.id === first);
    if (hit && tier) {
      const key = hit.why[tier];
      if (key === '@floor') return floorWhy() ?? config.whys[family.defaultWhy] ?? null;
      if (key && config.whys[key]) return config.whys[key];
    }
  }
  return config.whys[family.defaultWhy] ?? null;
}

function questionOf(family: CompiledFamily, id: string, reask: boolean): AskedQuestion {
  const q = family.questions[id];
  return { id, text: q.text, reask, firstText: q.firstText };
}

/**
 * One patient turn: detect, then open, advance or decide the check it belongs
 * to. Never throws: { kind: 'failed' } means "give this message today's
 * behaviour, page included".
 */
export async function handlePatientTurn(ports: SymptomCheckPorts, turn: PatientTurn): Promise<TurnOutcome> {
  const config = ports.config();
  if (!config) return { kind: 'failed', reason: 'config' };
  try {
    return await runTurn(ports, config, turn);
  } catch (err) {
    ports.log.error('symptom_check.turn_failed', { patientId: turn.patientId, error: err instanceof Error ? err.name : 'unknown' });
    return { kind: 'failed', reason: 'error' };
  }
}

async function runTurn(ports: SymptomCheckPorts, config: SymptomCheckConfig, turn: PatientTurn): Promise<TurnOutcome> {
  const now = ports.now();
  const checked = familiesCheckedOn(config, turn.lane).filter((f) => !turn.families || turn.families.includes(f));
  if (!checked.length) return { kind: 'none', floor: null };
  const open = (await ports.checks.listOpenSymptomChecks(turn.patientId)).filter((c) => (checked as string[]).includes(c.family));
  const recent = (await ports.checks.listRecentlyDecidedSymptomChecks(turn.patientId, new Date(now.getTime() - config.settings.absorbHours * 3_600_000))).filter(
    (c) => (checked as string[]).includes(c.family)
  );
  const contextFamilies = [...new Set([...open, ...recent].map((c) => c.family as SymptomFamily))];
  const detection = detectSymptomMentions(config, turn.text, {
    lane: turn.lane,
    previousAssistantTurn: turn.previousAssistantTurn,
    contextFamilies,
    floorNets: turn.floorNets,
    recitationSuppressesNets: turn.recitationSuppressesNets,
  });
  // Only the families active on this conversation open checks.
  detection.families = detection.families.filter((f) => checked.includes(f));

  // Which check does this turn belong to? The asking one (only one asks per
  // patient); else an unresolved one it answers late; else a new mention.
  const asking = open.find((c) => c.status === 'asking') ?? null;
  const unresolved = open.filter((c) => c.status === 'unresolved');
  let family: SymptomFamily | null = null;
  let check: SymptomCheckRow | null = null;
  if (asking) {
    family = asking.family as SymptomFamily;
    check = asking;
  } else if (unresolved.length && (!detection.families.length || unresolved.some((c) => detection.families.includes(c.family as SymptomFamily)))) {
    check = unresolved.find((c) => detection.families.includes(c.family as SymptomFamily)) ?? unresolved[0];
    family = check.family as SymptomFamily;
  } else if (detection.families.length) {
    family = detection.families[0];
  } else if (
    turn.toolFamily &&
    checked.includes(turn.toolFamily) &&
    recent.some((c) => c.family === turn.toolFamily && c.decidedAt && now.getTime() - new Date(c.decidedAt).getTime() <= SAME_TURN_MS)
  ) {
    family = turn.toolFamily;
  }

  if (!family) {
    if (!detection.floor) return { kind: 'none', floor: null };
    // A floor sign with no checked symptom: texts keep today's page (the
    // caller's net); the voice observer records it so the page lands after the
    // grace even if the model never escalates.
    if (!turn.floorGraceSeconds || !turn.recordFloorWithoutCheck) return { kind: 'none', floor: detection.floor };
    return recordFloorOnly(ports, config, turn, detection.floor, now);
  }

  const familyConfig = config.families[family];

  // Other families mentioned while this check asks are held until it decides.
  if (check && check.status === 'asking') {
    for (const other of detection.families) {
      if (other === family) continue;
      const held = await holdMention(ports.checks, check, { family: other, now });
      if (held.ok) check = held.value;
    }
  }

  // The floor that bears on this check: this family's own rows, or today's nets.
  const floor = detection.floors.find((f) => f.family === family) ?? detection.floors.find((f) => f.source === 'net') ?? null;

  // A decided check absorbs repeat mentions without new information.
  if (!check) {
    const sameFamily = recent.find((c) => c.family === family);
    // The same patient turn that decided a RED on another family (the call's
    // observer and the model's tool read it in either order) never opens a
    // second check: "now I'm short of breath too" during a chest check is that
    // RED (scenario 43), not a breathing check with a second page.
    const sameTurnRed = recent.find(
      (c) => c.family !== family && c.decision === 'red' && (SYMPTOM_FAMILIES as readonly string[]).includes(c.family) && isSameTurn(c.id, turn.text, now)
    );
    const decided =
      sameFamily && (isSameTurn(sameFamily.id, turn.text, now) || !hasNewInformation(familyConfig, sameFamily, turn.text, floor))
        ? sameFamily
        : sameTurnRed ?? null;
    if (decided) {
      const decidedFamily = decided.family as SymptomFamily;
      const decidedConfig = config.families[decidedFamily];
      ports.log.info('symptom_check.absorbed', { checkId: decided.id, family: decidedFamily });
      return {
        kind: 'absorbed',
        checkId: decided.id,
        family: decidedFamily,
        tier: decided.decision as Tier,
        safetyLine: turn.channel === 'sms' ? decidedConfig.safetyLine.sms : decidedConfig.safetyLine.voice,
        why: recentWhy(decided.id, now) ?? whyForDecidedRow(config, decided),
        recent: Boolean(decided.decidedAt && now.getTime() - new Date(decided.decidedAt).getTime() <= SAME_TURN_MS),
        escalationId: decided.escalationId ?? null,
      };
    }
  }

  // This turn's answers: the model's fields, else the simple parser for the pending question.
  const turnAnswers: Record<string, AnswerValue> = {};
  let needsWhich = false;
  const modelAnswers = turn.modelAnswers?.[family];
  if (modelAnswers) Object.assign(turnAnswers, sanitizeModelAnswers(familyConfig, modelAnswers, check));
  else if (
    check?.pendingQuestion &&
    familyConfig.questions[check.pendingQuestion] &&
    // A pending question already answered (the check then waited for identity)
    // is not read again: "yes, it's Dana" to the identity question is not a
    // "yes" to the chest question before it.
    !familyConfig.questions[check.pendingQuestion].fills.every((v) => (check!.answers ?? {})[v] !== undefined)
  ) {
    const parsed = parseSimpleAnswer(config.text, familyConfig, check.pendingQuestion, turn.text);
    Object.assign(turnAnswers, parsed.values);
    needsWhich = parsed.needsWhich;
  }
  if (turn.helpKeyword && (family === 'chest' || family === 'breathing')) {
    for (const v of familyConfig.screenVars) turnAnswers[v] = 'unsure';
  }
  const stored = check?.answers ?? {};
  const prefill = prefillFromWords(familyConfig, turn.text);
  for (const [k, v] of Object.entries(prefill)) if (stored[k] === undefined && turnAnswers[k] === undefined) turnAnswers[k] = v;
  const advanced = Boolean(floor) || Object.keys(turnAnswers).some((k) => stored[k] !== turnAnswers[k]);

  const identityVerified = turn.identity === 'verified';
  if (!check) {
    const opened = await openCheck(ports.checks, {
      patientId: turn.patientId,
      organizationId: turn.organizationId,
      channel: turn.channel,
      conversationKey: turn.conversationKey,
      transcriptId: turn.transcriptId ?? null,
      episodeKey: EPISODE(turn.patientId, family, now),
      family,
      lane: turn.lane,
      setting: turn.setting,
      identityVerified,
      openingWords: turn.text,
      configVersion: config.configVersion,
      answers: turnAnswers,
      now,
    });
    if (!opened.ok) {
      ports.log.warn('symptom_check.open_failed', { patientId: turn.patientId, family, code: opened.code });
      return { kind: 'failed', reason: `open_${opened.code.toLowerCase()}` };
    }
    check = opened.value;
    ports.log.info('symptom_check.opened', { checkId: check.id, family, channel: turn.channel });
  } else {
    const saved = await recordAnswers(ports.checks, check, {
      answers: turnAnswers,
      advanced,
      identityVerified: check.identityVerified || identityVerified,
      transcriptId: turn.transcriptId ?? null,
      now,
    });
    if (!saved.ok) return { kind: 'failed', reason: `advance_${saved.code.toLowerCase()}` };
    check = saved.value;
  }

  const words = [check.openingWords, turn.text].filter(Boolean).join('. ');
  const features = buildDecisionFeatures(config, {
    family,
    lane: turn.lane,
    words,
    floor,
    nonChestRed: turn.nonChestRed,
    conditionIds: turn.conditionIds,
    warningSigns: turn.warningSigns,
    risk: turn.risk,
    mentionedFamilies: [...new Set([...detection.families, ...contextFamilies])],
  });
  const context = { lane: turn.lane, setting: turn.setting, channel: turn.channel, identity: turn.identity };
  const answersNow = { ...prefillFromWords(familyConfig, words), ...(check.answers ?? {}) };
  const asked = new Set(check.asked ?? []);
  let decision = decideSymptomCheck({
    config,
    family,
    context,
    features,
    answers: answersNow,
    asked,
    questionsAsked: check.questionsAsked,
    floorWhy: floor?.why,
  });

  // The same patient turn seen twice (the call's observer and the model's
  // check tool both read it, in either order): never a re-ask.
  const sameTurn = isSameTurn(check.id, turn.text, now);

  // A reply that did not answer gets one re-ask; the next unreadable answer counts as unsure.
  if (decision.kind === 'ask' && !advanced && !sameTurn && decision.question === check.pendingQuestion) {
    if ((check.reasked ?? []).includes(decision.question) && !needsWhich) {
      const unsure: Record<string, AnswerValue> = {};
      for (const v of decision.fills) if (answersNow[v] === undefined) unsure[v] = 'unsure';
      const saved = await recordAnswers(ports.checks, check, { answers: unsure, advanced: true, now });
      if (saved.ok) {
        check = saved.value;
        decision = decideSymptomCheck({
          config,
          family,
          context,
          features,
          answers: { ...answersNow, ...unsure },
          asked,
          questionsAsked: check.questionsAsked,
          floorWhy: floor?.why,
        });
      }
    }
  }

  if (decision.kind === 'await_identity') return { kind: 'await_identity', checkId: check.id, family };

  // The same patient turn read again (the model's tool after the deterministic
  // step, or the reverse) that still needs the question already pending: that
  // question went out once for this turn, so it is not counted again (the
  // text budget, D12), even when the second read filled other answers.
  if (decision.kind === 'ask' && sameTurn && decision.question === check.pendingQuestion) {
    return { kind: 'asking', checkId: check.id, family, question: questionOf(familyConfig, decision.question, false) };
  }

  if (decision.kind === 'ask') {
    rememberTurn(check.id, turn.text, now);
    const reask = decision.question === check.pendingQuestion && !advanced;
    const screen = familyConfig.questions[decision.question]?.screen === true;
    // R2 P1-13: a check opened by text keeps its text timer when a call asks it
    // (the timer waits while the call refreshes last_seen_at; a dropped call
    // can never leave it asking).
    const answerDueAt =
      turn.channel === 'sms' || check.channel === 'sms'
        ? new Date(now.getTime() + (screen ? familyConfig.onUnresolved.firstAnswerMinutes : familyConfig.onUnresolved.smsAnswerMinutes) * 60_000)
        : null;
    const recorded = await recordQuestion(ports.checks, check, { question: decision.question, reask, answerDueAt, now });
    if (!recorded.ok) return { kind: 'failed', reason: `ask_${recorded.code.toLowerCase()}` };
    return { kind: 'asking', checkId: check.id, family, question: questionOf(familyConfig, decision.question, reask) };
  }

  // Decided.
  const grace = floor && turn.floorGraceSeconds ? turn.floorGraceSeconds : 0;
  const escalateAfter = new Date(now.getTime() + grace * 1000);
  rememberTurn(check.id, turn.text, now);
  const decided = await decideCheck(ports.checks, check, { decision: decision.tier, rule: decision.rule, escalateAfter, now });
  if (!decided.ok) return { kind: 'failed', reason: `decide_${decided.code.toLowerCase()}` };
  const row = decided.value;
  rememberWhy(row.id, decision.why, now);
  ports.log.info('symptom_check.decided', { checkId: row.id, family, tier: decision.tier, rule: decision.rule, via: decision.via });

  // ED YELLOW (program delta 5.2): where to go comes from WS-B's resolver. When
  // it tells them to call 911 the page is an emergency, so what they were told
  // and what the care team gets agree (one row; no net adds a second).
  // Only for a verified patient: the resolver reads their own papers ("one of
  // the warning signs on your list"), which an unverified caller is not told;
  // the check's own YELLOW lines name no visit and no papers.
  const place =
    decision.tier === 'yellow' && turn.lane === 'ed' && turn.place && turn.identity === 'verified' ? turn.place({ family, words }) : null;
  // In the ED the patient is told to tell their nurse, never to call 911, so an
  // in-ED YELLOW stays urgent (D18) whatever the resolver's column.
  const toldToCall911 = place?.destination === 'call_911' && turn.setting !== 'in_ed';
  const level: 'emergency' | 'urgent' | null =
    decision.tier === 'green' ? null : decision.tier === 'red' || toldToCall911 ? 'emergency' : 'urgent';

  let escalationId: string | null = row.escalationId ?? null;
  let observationId: string | null = null;
  if (decision.tier === 'green') {
    observationId = await recordGreen(ports, row, decision.rule);
  } else if (grace === 0) {
    const pagedFor = floor ? `floor:${floor.id}` : decision.rule;
    escalationId =
      (await escalateClaimed(ports, config, row, {
        tier: decision.tier,
        rule: decision.rule,
        pagedFor,
        floor,
        level: level ?? undefined,
        whereToGo: turn.whereToGo,
      })) ?? escalationId;
  }
  return {
    kind: 'decided',
    checkId: row.id,
    family,
    tier: decision.tier,
    rule: decision.rule,
    why: decision.why,
    escalationId,
    observationId,
    floor,
    graceUntil: grace ? escalateAfter : null,
    place,
    level,
  };
}

/**
 * A floor sign by text: today's listener paged it (or not). Link that page to
 * the check when it is an emergency (one episode, one row); otherwise page now.
 * Used with floorGraceSeconds on the turn, so handlePatientTurn waits for this.
 */
export async function settleFloorPage(
  ports: SymptomCheckPorts,
  checkId: string,
  existing: { escalationId: string | null; level: string | null; promptType?: string | null } | null,
  i: { whereToGo?: WhereToGoConversation | null } = {}
): Promise<string | null> {
  const config = ports.config();
  if (!config) return null;
  try {
    const row = await ports.checks.findSymptomCheckById(checkId);
    if (!row || (row.decision !== 'red' && row.decision !== 'yellow')) return row?.escalationId ?? null;
    // R2 P1-14: only an emergency about this symptom stands for a RED's page.
    const existingCounts = Boolean(existing?.escalationId && existing.level === 'emergency' && relatedToCheck(config, row, existing.promptType));
    if (row.escalationId) {
      const pagedFor = row.rule ?? 'floor';
      const carried = row.pagedFor ?? [];
      // A RED whose row carries a lower-level alert is paged at emergency (the upgrade path).
      if (row.decision === 'red' && row.escalationLevel !== 'emergency' && !existingCounts) {
        return escalateRow(ports, config, row, { tier: 'red', rule: pagedFor, pagedFor, level: 'emergency', whereToGo: i.whereToGo });
      }
      if (carried.includes(pagedFor)) return row.escalationId;
      // Linked during the grace (the model's or the listener's page for this
      // message): that page was for this sign.
      const fromUnresolved = carried.some((p) => p === 'unanswered' || p === 'unfinished' || p === 'undeliverable');
      const freshElsewhere = existingCounts && existing!.escalationId !== row.escalationId;
      if (!fromUnresolved || freshElsewhere) {
        await linkEscalation(ports.checks, row, { escalationId: row.escalationId, level: row.escalationLevel === 'emergency' ? 'emergency' : 'urgent', pagedFor, now: ports.now() });
        return row.escalationId;
      }
      // Invariant 16: the episode's row carries an earlier unanswered or
      // unfinished page; a floor sign it did not carry pages again on it.
      return escalateRow(ports, config, row, {
        tier: row.decision === 'red' ? 'red' : 'yellow',
        rule: pagedFor,
        pagedFor,
        whereToGo: i.whereToGo,
      });
    }
    if (existingCounts) {
      const linked = await linkEscalation(ports.checks, row, { escalationId: existing!.escalationId!, level: 'emergency', pagedFor: row.rule ?? 'floor', now: ports.now() });
      return linked.ok ? existing!.escalationId : null;
    }
    const claimed = await claimEscalation(ports.checks, row, { now: ports.now(), staleAfterMs: 2 * 60 * 1000 });
    if (!claimed) return null;
    return escalateRow(ports, config, claimed, {
      tier: claimed.decision === 'red' ? 'red' : 'yellow',
      rule: claimed.rule ?? 'floor',
      pagedFor: claimed.rule ?? 'floor',
      whereToGo: i.whereToGo,
    });
  } catch {
    return null;
  }
}

async function recordFloorOnly(
  ports: SymptomCheckPorts,
  config: SymptomCheckConfig,
  turn: PatientTurn,
  floor: FloorHit,
  now: Date
): Promise<TurnOutcome> {
  const grace = turn.floorGraceSeconds ?? 0;
  const escalateAfter = new Date(now.getTime() + grace * 1000);
  const opened = await openDecidedCheck(ports.checks, {
    patientId: turn.patientId,
    organizationId: turn.organizationId,
    channel: turn.channel,
    conversationKey: turn.conversationKey,
    transcriptId: turn.transcriptId ?? null,
    episodeKey: EPISODE(turn.patientId, 'floor', now),
    family: 'floor',
    lane: turn.lane,
    setting: turn.setting,
    identityVerified: turn.identity === 'verified',
    openingWords: turn.text,
    configVersion: config.configVersion,
    now,
    decision: 'red',
    rule: `floor:${floor.id}`,
    escalateAfter,
  });
  if (!opened.ok) return { kind: 'failed', reason: 'floor_record' };
  ports.log.info('symptom_check.floor_recorded', { checkId: opened.value.id, floor: floor.id, graceSeconds: grace });
  return {
    kind: 'decided',
    checkId: opened.value.id,
    family: 'floor',
    tier: 'red',
    rule: `floor:${floor.id}`,
    why: floor.why ?? config.whys.chestNonChestRed,
    escalationId: null,
    observationId: null,
    floor,
    graceUntil: grace ? escalateAfter : null,
    place: null,
    level: 'emergency',
  };
}

/**
 * A RED from outside the table on this turn (Heather's own words told them to
 * call 911, or an emergency escalation landed): an open check ends RED with
 * that rule, and is paged unless it already carries an emergency escalation.
 * Never lowers anything: a decided check is left as it is.
 */
export async function forceRed(
  ports: SymptomCheckPorts,
  checkId: string,
  i: { rule: string; existingEmergencyEscalationId?: string | null; whereToGo?: WhereToGoConversation | null }
): Promise<string | null> {
  const config = ports.config();
  if (!config) return null;
  try {
    const row = await ports.checks.findSymptomCheckById(checkId);
    if (!row || (row.status !== 'asking' && row.status !== 'unresolved')) return row?.escalationId ?? null;
    const decided = await decideCheck(ports.checks, row, { decision: 'red', rule: i.rule, escalateAfter: ports.now(), now: ports.now() });
    if (!decided.ok) return null;
    ports.log.info('symptom_check.forced_red', { checkId, rule: i.rule });
    if (i.existingEmergencyEscalationId) {
      await linkEscalation(ports.checks, decided.value, {
        escalationId: i.existingEmergencyEscalationId,
        level: 'emergency',
        pagedFor: i.rule,
        now: ports.now(),
      });
      return i.existingEmergencyEscalationId;
    }
    return escalateClaimed(ports, config, decided.value, { tier: 'red', rule: i.rule, pagedFor: i.rule, whereToGo: i.whereToGo });
  } catch {
    return null;
  }
}

// ─── The model's own escalation (dedup by episode; ends the floor grace) ─────

/**
 * The model escalated during this episode: link it to the open check, or to a
 * check decided within episodeMinutes, so the runner never pages the same
 * episode twice (invariant 16) and the floor grace ends.
 */
export async function linkModelEscalation(
  ports: SymptomCheckPorts,
  i: { patientId: string; escalationId: string; level: 'emergency' | 'urgent'; family?: CheckFamily | null; promptType?: string | null }
): Promise<{ linked: boolean; checkId: string | null }> {
  const config = ports.config();
  if (!config) return { linked: false, checkId: null };
  try {
    const now = ports.now();
    const since = new Date(now.getTime() - config.settings.episodeMinutes * 60_000);
    const open = await ports.checks.listOpenSymptomChecks(i.patientId);
    const recent = await ports.checks.listRecentlyDecidedSymptomChecks(i.patientId, since);
    // R2 P1-14: never satisfy a check with an unrelated or lower-level alert.
    // An open check or a RED needs an emergency about this symptom; a row that
    // already carries an alert is only replaced by an emergency (an upgrade).
    const eligible = (c: SymptomCheckRow) => {
      if (!relatedToCheck(config, c, i.promptType)) return false;
      if (c.escalationId && !(i.level === 'emergency' && c.escalationLevel !== 'emergency')) return false;
      const needsEmergency = c.status === 'asking' || c.status === 'unresolved' || c.decision === 'red';
      return !needsEmergency || i.level === 'emergency';
    };
    const pick = (rows: SymptomCheckRow[]) => rows.find((c) => (!i.family || c.family === i.family || c.family === 'floor') && eligible(c)) ?? null;
    const check = pick(open) ?? pick(recent);
    if (!check) return { linked: false, checkId: null };
    const linked = await linkEscalation(ports.checks, check, { escalationId: i.escalationId, level: i.level, pagedFor: 'model', now });
    return { linked: linked.ok, checkId: check.id };
  } catch {
    return { linked: false, checkId: null };
  }
}

// ─── Unresolved ──────────────────────────────────────────────────────────────

/**
 * The unresolved text for this row, in English and Spanish. On the ED lane the
 * last sentence is the where-to-go line (program delta 5.2) when there is one;
 * the place line is in the patient's language, so the other language keeps
 * the data tail.
 */
export function unresolvedTextFor(
  config: SymptomCheckConfig,
  row: Pick<SymptomCheckRow, 'family' | 'lane'>,
  place: PlaceLine | null = null
): Bilingual | null {
  if (!(SYMPTOM_FAMILIES as readonly string[]).includes(row.family)) return null;
  const family = row.family as SymptomFamily;
  const lane = row.lane as SymptomLane;
  const placeIn = (lang: Lang) => (place && (place.lang ?? 'en') === lang ? place : null);
  return {
    en: unresolvedLines(config, { family, lane, lang: 'en', place: placeIn('en') }),
    es: unresolvedLines(config, { family, lane, lang: 'es', place: placeIn('es') }),
  };
}

/**
 * C23, C24, C27 (and B7, R4): mark the check unresolved, escalate it (at the
 * family's level; after the danger screen was answered no, at
 * levelAfterScreen), and send the unresolved text once when allowed. Never
 * throws.
 */
export async function resolveUnfinished(
  ports: SymptomCheckPorts,
  check: SymptomCheckRow,
  i: { reason: UnresolvedReason; sendText: boolean }
): Promise<{ resolved: boolean; escalationId: string | null; texted: boolean }> {
  const config = ports.config();
  if (!config) return { resolved: false, escalationId: null, texted: false };
  try {
    const now = ports.now();
    const marked = await markUnresolved(ports.checks, check, { reason: i.reason, now });
    if (!marked.ok) return { resolved: false, escalationId: null, texted: false };
    const row = marked.value;
    ports.log.info('symptom_check.unresolved', { checkId: row.id, family: row.family, reason: i.reason });

    const escalationId = await escalateUnresolvedRow(ports, config, row);

    let texted = false;
    if (i.sendText && i.reason !== 'undeliverable' && row.identityVerified) {
      let place: PlaceLine | null = null;
      if (row.lane === 'ed' && ports.placeFor) place = await ports.placeFor(row).catch(() => null);
      const body = unresolvedTextFor(config, row, place);
      const claimed = body ? await claimUnresolvedText(ports.checks, row, now) : false;
      if (body && claimed) {
        const sent = await ports.sendText({ patientId: row.patientId, body, kind: 'unresolved', checkId: row.id }).catch(
          () => ({ sent: false, reason: 'failed' as const })
        );
        texted = sent.sent;
        ports.log.info('symptom_check.unresolved_text', { checkId: row.id, sent: sent.sent, reason: sent.reason ?? null });
      }
    }
    return { resolved: true, escalationId, texted };
  } catch (err) {
    ports.log.error('symptom_check.unresolve_failed', { checkId: check.id, error: err instanceof Error ? err.name : 'unknown' });
    return { resolved: false, escalationId: null, texted: false };
  }
}

/** The level an unresolved row escalates at (the family's, lower after a cleared danger screen when the data says so). */
function unresolvedLevel(config: SymptomCheckConfig, row: SymptomCheckRow): 'emergency' | 'urgent' {
  if (!(SYMPTOM_FAMILIES as readonly string[]).includes(row.family)) return 'emergency';
  const family = config.families[row.family as SymptomFamily];
  const answers = usableAnswers(family, row.answers ?? {}, new Set(row.asked ?? []));
  return screenCleared(family, answers) ? family.onUnresolved.levelAfterScreen : family.onUnresolved.level;
}

/**
 * The escalation of an unresolved row, inline at C23/C24/C27 and again from
 * the sweep when that page failed (R2 P1-12). A failure is logged at error.
 */
export async function escalateUnresolvedRow(ports: SymptomCheckPorts, config: SymptomCheckConfig, row: SymptomCheckRow): Promise<string | null> {
  const level = unresolvedLevel(config, row);
  const reason = (row.unresolvedReason as UnresolvedReason | null) ?? 'unfinished';
  const id = await escalateClaimed(ports, config, row, { tier: level === 'emergency' ? 'red' : 'yellow', rule: reason, pagedFor: reason, level });
  if (!id) ports.log.error('symptom_check.unresolved_escalation_failed', { checkId: row.id, reason });
  return id;
}

/** C27: the first question could not be delivered (opted out, or the send failed): page at once, no text. */
export async function firstQuestionUndeliverable(ports: SymptomCheckPorts, checkId: string): Promise<{ escalationId: string | null }> {
  const check = await ports.checks.findSymptomCheckById(checkId).catch(() => null);
  if (!check || check.status !== 'asking') return { escalationId: null };
  const r = await resolveUnfinished(ports, check, { reason: 'undeliverable', sendText: false });
  return { escalationId: r.escalationId };
}

/** The pathway turned off mid-check (or a wound-care call): close without a decision. */

