/**
 * Loading clinical/symptom_checks.v1.json (and the chest source it extends,
 * clinical/ed_chest_check.v1.json): validate, resolve `@chest:` references,
 * compile patterns and conditions.
 *
 * parseSymptomChecks throws on anything malformed (tests call it directly);
 * loadSymptomCheckConfig returns { ok: false } instead, so a broken file turns
 * the pathway off and today's behaviour runs (invariant 4).
 *
 * The repo root is resolved so it works from the compiled dist/ copy Railway
 * runs (see resolveEdKnowledgeRepoRoot, which exists because loading from
 * dist/ once switched the ED bank and wound care off in production): from
 * packages/triage/src/symptom-check four levels up is the repo root in source
 * and dist/ in the build; we probe for the file and step out of dist/.
 *
 * Pure apart from reading the two files.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { validateBudgets } from './budget';
import { parseEdChestCheck, type ChestCheckConfig } from './chest-legacy';
import { condFeatures, validateCond, type CondScope } from './conditions';
import type {
  Bilingual,
  CompiledBudgetOutcome,
  CompiledFamily,
  CompiledFeature,
  CompiledFloorRow,
  CompiledGroup,
  CompiledOrder,
  CompiledQuestion,
  CompiledRow,
  CompiledVar,
  Lang,
  SymptomChannel,
  SymptomCheckConfig,
  SymptomFamily,
  SymptomLane,
  Tier,
} from './types';
import { SYMPTOM_FAMILIES, TIERS } from './types';

export function resolveSymptomCheckRepoRoot(dir: string, exists: (path: string) => boolean = existsSync): string {
  const fromSource = resolve(dir, '../../../..');
  if (exists(resolve(fromSource, 'clinical/symptom_checks.v1.json'))) return fromSource;
  return resolve(fromSource, '..');
}

const REPO_ROOT = resolveSymptomCheckRepoRoot(__dirname);
export const SYMPTOM_CHECKS_PATH = resolve(REPO_ROOT, 'clinical/symptom_checks.v1.json');
export const CHEST_SOURCE_PATH = resolve(REPO_ROOT, 'clinical/ed_chest_check.v1.json');

/** Feature names the code computes and passes in (everything else must come from words). */
export const CALLER_FEATURES = new Set([
  'floorSign',
  'nonChestRed',
  'otherFamilyRed',
  'lowRiskCohort',
  'papersBlockChestGreen',
  'qualityBlocksYellow',
  'highRisk',
  'chestMentioned',
  'breathingMentioned',
]);

const CHANNELS: readonly SymptomChannel[] = ['voice', 'sms', 'web'];
const LANES: readonly SymptomLane[] = ['ed', 'non_ed'];

/** Words a phone question may never say: the 911 safety net would page on them. */
export const VOICE_FORBIDDEN = /9-?1-?1|nine[\s-]one|emergency room|\bER\b/i;

export interface ParseOptions {
  /** Known escalation prompt types; each family's promptTypes must be among them. */
  knownPromptTypes?: ReadonlySet<string>;
}

type Raw = Record<string, any>;

function fail(message: string): never {
  throw new Error(`symptom_checks: ${message}`);
}

function str(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) fail(`${label} is missing`);
  return value as string;
}

function num(value: unknown, label: string, min = 0): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min) fail(`${label} must be a number >= ${min}`);
  return n;
}

function tier(value: unknown, label: string): Tier {
  if (!TIERS.includes(value as Tier)) fail(`${label} must be red, yellow or green`);
  return value as Tier;
}

function regex(source: unknown, label: string): RegExp {
  const s = str(source, label);
  try {
    return new RegExp(s, 'i');
  } catch {
    return fail(`${label} is not a valid pattern`);
  }
}

/** Resolve a pattern list: strings, or `@chest:<list>` references into the chest source. */
function patterns(value: unknown, chest: ChestCheckConfig, label: string, allowEmpty = false): RegExp[] {
  if (!Array.isArray(value)) fail(`${label} must be a list`);
  const out: RegExp[] = [];
  (value as unknown[]).forEach((p, i) => {
    if (typeof p === 'string' && p.startsWith('@chest:')) {
      const ref = p.slice('@chest:'.length);
      const list =
        ref === 'nowPatterns' ? chest.now : ref === 'pressureQualityPatterns' ? chest.pressureQuality : ref === 'chestMentionPatterns' ? chest.chestMention : null;
      if (!list) fail(`${label}[${i}] unknown reference ${p}`);
      out.push(...list);
    } else {
      out.push(regex(p, `${label}[${i}]`));
    }
  });
  if (!allowEmpty && !out.length) fail(`${label} is empty`);
  return out;
}

function bilingual(value: unknown, chest: ChestCheckConfig, label: string, esFor?: string): Bilingual {
  if (typeof value === 'string' && value.startsWith('@chest:')) {
    const ref = value.slice('@chest:'.length);
    if (ref === 'yellowSafetyLine') return { ...chest.yellowSafetyLine };
    const q = ref.match(/^questions\.(\w+)$/);
    if (q) {
      const question = chest.questions[q[1] as keyof typeof chest.questions];
      if (!question) fail(`${label} unknown chest question ${q[1]}`);
      return { en: question.en, es: question.es };
    }
    fail(`${label} cannot resolve ${value} to English and Spanish`);
  }
  const v = value as Raw;
  if (!v || typeof v !== 'object') fail(`${label} must have en and es`);
  const en = resolveEnglish(v.en, chest, `${label}.en`);
  const es = str(v.es ?? esFor, `${label}.es`);
  return { en, es };
}

/** English text, or an `@chest:why.<key>` / `@chest:floor.<id>` reference to it. */
function resolveEnglish(value: unknown, chest: ChestCheckConfig, label: string): string {
  if (typeof value === 'string' && value.startsWith('@chest:')) {
    const ref = value.slice('@chest:'.length);
    const why = ref.match(/^why\.(\w+)$/);
    if (why) {
      const text = chest.why[why[1] as keyof typeof chest.why];
      if (!text) fail(`${label} unknown chest why ${why[1]}`);
      return text;
    }
    const floor = ref.match(/^floor\.(\w+)$/);
    if (floor) {
      const row = chest.floor.find((f) => f.id === floor[1]);
      if (!row) fail(`${label} unknown chest floor ${floor[1]}`);
      return row.why;
    }
    fail(`${label} unknown reference ${value}`);
  }
  return str(value, label);
}

function compileFamily(
  id: SymptomFamily,
  raw: Raw,
  ctx: { chest: ChestCheckConfig; thresholds: Record<string, number>; whys: Record<string, Bilingual>; lines: Record<string, Bilingual>; chestFloorWhyEs: Record<string, string>; options: ParseOptions }
): CompiledFamily {
  const { chest } = ctx;
  const label = `families.${id}`;
  if (!raw || typeof raw !== 'object') fail(`${label} is missing`);

  const lanes = (raw.lanes ?? []) as SymptomLane[];
  if (!Array.isArray(lanes) || !lanes.length || lanes.some((l) => !LANES.includes(l))) fail(`${label}.lanes`);

  // Variables.
  const vars: Record<string, CompiledVar> = {};
  for (const [varId, v] of Object.entries((raw.vars ?? {}) as Record<string, Raw>)) {
    if (v.kind === 'minutes') {
      vars[varId] = { id: varId, kind: 'minutes', values: [], severity: [], countsOnlyIfAsked: [] };
      continue;
    }
    const values = (v.values ?? []) as string[];
    if (!Array.isArray(values) || values.length < 2) fail(`${label}.vars.${varId}.values`);
    const severity = (v.severity ?? []) as string[];
    const countsOnlyIfAsked = (v.countsOnlyIfAsked ?? []) as string[];
    for (const s of [...severity, ...countsOnlyIfAsked]) {
      if (!values.includes(s)) fail(`${label}.vars.${varId} names unknown value ${s}`);
    }
    vars[varId] = { id: varId, kind: 'enum', values: values.map(String), severity, countsOnlyIfAsked };
  }
  if (!Object.keys(vars).length) fail(`${label}.vars is empty`);

  // Features.
  const features: Record<string, CompiledFeature> = {};
  for (const [name, f] of Object.entries((raw.features ?? {}) as Record<string, Raw>)) {
    if (f.source === 'caller') {
      if (!CALLER_FEATURES.has(name)) fail(`${label}.features.${name} is not a feature the code provides`);
      features[name] = { source: 'caller', patterns: [], allOf: [] };
    } else if (f.source === 'words') {
      const p = f.patterns ? patterns(f.patterns, chest, `${label}.features.${name}.patterns`) : [];
      const allOf = Array.isArray(f.allOf)
        ? (f.allOf as unknown[]).map((list, i) => patterns(list, chest, `${label}.features.${name}.allOf[${i}]`))
        : [];
      if (!p.length && !allOf.length) fail(`${label}.features.${name} has no patterns`);
      features[name] = { source: 'words', patterns: p, allOf };
    } else {
      fail(`${label}.features.${name}.source must be caller or words`);
    }
  }

  const scope: CondScope = {
    vars: Object.fromEntries(Object.values(vars).map((v) => [v.id, v.kind === 'minutes' ? null : v.values])),
    features: new Set(Object.keys(features)),
    thresholds: ctx.thresholds,
  };

  // Floor rows: a list, or "@chest:floor" (the chest source's floor with Spanish lines from this file).
  let floor: CompiledFloorRow[];
  if (raw.floor === '@chest:floor') {
    floor = chest.floor.map((f) => ({
      id: f.id,
      patterns: f.patterns,
      why: { en: f.why, es: str(ctx.chestFloorWhyEs[f.id], `chestFloorWhyEs.${f.id}`) },
      standalone: false,
    }));
  } else {
    if (!Array.isArray(raw.floor) || !raw.floor.length) fail(`${label}.floor is empty`);
    floor = (raw.floor as Raw[]).map((f, i) => {
      const whyKey = str(f.why, `${label}.floor[${i}].why`);
      const why = ctx.whys[whyKey];
      if (!why) fail(`${label}.floor[${i}] unknown why ${whyKey}`);
      return {
        id: str(f.id, `${label}.floor[${i}].id`),
        patterns: patterns(f.patterns, chest, `${label}.floor[${i}].patterns`),
        why,
        standalone: f.standalone === true,
      };
    });
  }

  // Prefill and answer lexicons.
  const byVarValue = (value: unknown, what: string): Record<string, Record<string, RegExp[]>> => {
    const out: Record<string, Record<string, RegExp[]>> = {};
    for (const [varId, byValue] of Object.entries((value ?? {}) as Record<string, Raw>)) {
      const v = vars[varId];
      if (!v || v.kind !== 'enum') fail(`${label}.${what}.${varId} is not an enum variable`);
      out[varId] = {};
      for (const [val, list] of Object.entries(byValue)) {
        if (!v.values.includes(val)) fail(`${label}.${what}.${varId} has no value ${val}`);
        out[varId][val] = patterns(list, chest, `${label}.${what}.${varId}.${val}`);
      }
    }
    return out;
  };
  const prefill = byVarValue(raw.prefill, 'prefill');
  const answerLexicon = byVarValue(raw.answerLexicon, 'answerLexicon');

  // Questions.
  const questions: Record<string, CompiledQuestion> = {};
  const askedVia: Record<string, string[]> = {};
  for (const [qid, q] of Object.entries((raw.questions ?? {}) as Record<string, Raw>)) {
    const fills = (q.fills ?? []) as string[];
    if (!Array.isArray(fills) || !fills.length) fail(`${label}.questions.${qid}.fills`);
    for (const v of fills) if (!vars[v]) fail(`${label}.questions.${qid} fills unknown ${v}`);
    const channels = q.channels as SymptomChannel[] | undefined;
    if (channels && (!Array.isArray(channels) || channels.some((c) => !CHANNELS.includes(c)))) fail(`${label}.questions.${qid}.channels`);
    const text = bilingual(q.text, chest, `${label}.questions.${qid}.text`);
    const spoken = !channels || channels.includes('voice') || channels.includes('web');
    if (spoken && VOICE_FORBIDDEN.test(text.en)) fail(`${label}.questions.${qid} mentions 911 or the emergency room`);
    questions[qid] = {
      id: qid,
      fills,
      text,
      screen: q.screen === true,
      channels,
      firstText: q.firstText === true,
      bareYesNeedsWhich: q.bareYesNeedsWhich === true,
    };
    for (const v of fills) (askedVia[v] ??= []).push(qid);
  }

  const smsMerges = ((raw.smsMerges ?? []) as Raw[]).map((m, i) => {
    const replace = (m.replace ?? []) as string[];
    const target = str(m.with, `${label}.smsMerges[${i}].with`);
    if (!questions[target] || !questions[target].channels?.includes('sms')) fail(`${label}.smsMerges[${i}] target ${target} is not a text question`);
    for (const r of replace) if (!questions[r]) fail(`${label}.smsMerges[${i}] replaces unknown ${r}`);
    const covered = new Set(replace.flatMap((r) => questions[r].fills));
    for (const v of covered) {
      if (!questions[target].fills.includes(v)) fail(`${label}.smsMerges[${i}] ${target} does not fill ${v}`);
    }
    return { replace, with: target };
  });

  const orders: CompiledOrder[] = ((raw.orders ?? []) as Raw[]).map((o, i) => {
    const qs = (o.questions ?? []) as string[];
    for (const q of qs) {
      if (!questions[q]) fail(`${label}.orders[${i}] unknown question ${q}`);
      if (questions[q].channels && !questions[q].channels!.includes('voice')) fail(`${label}.orders[${i}] lists text-only ${q}`);
    }
    return { when: o.when ? validateCond(o.when, scope, `${label}.orders[${i}].when`) : undefined, questions: qs };
  });
  if (!orders.length || orders[orders.length - 1].when) fail(`${label}.orders needs a last entry without "when"`);

  // Groups and rows.
  const rowIds = new Set<string>();
  const groups: CompiledGroup[] = ((raw.groups ?? []) as Raw[]).map((g, gi) => {
    const gid = str(g.id, `${label}.groups[${gi}].id`);
    const rows: CompiledRow[] = ((g.rows ?? []) as Raw[]).map((r, ri) => {
      const path = `${label}.groups.${gid}.rows[${ri}]`;
      const rid = str(r.id, `${path}.id`);
      if (rowIds.has(rid)) fail(`${path} duplicate id ${rid}`);
      rowIds.add(rid);
      const outcome = tier(r.outcome, `${path}.outcome`);
      const allowed = (r.allowedOutcomes ?? [outcome]).map((t: unknown, i: number) => tier(t, `${path}.allowedOutcomes[${i}]`));
      if (!allowed.includes(outcome)) fail(`${path} outcome ${outcome} is not allowed`);
      const proposed = r.proposedOutcome === undefined ? undefined : tier(r.proposedOutcome, `${path}.proposedOutcome`);
      if (proposed && !allowed.includes(proposed)) fail(`${path} proposedOutcome is not allowed`);
      const whyMap: Partial<Record<Tier, string>> =
        typeof r.why === 'string' ? Object.fromEntries(allowed.map((t: Tier) => [t, r.why])) : { ...(r.why ?? {}) };
      for (const t of allowed as Tier[]) {
        const key = whyMap[t];
        if (!key) fail(`${path} has no why line for ${t}`);
        if (key !== '@floor' && !ctx.whys[key]) fail(`${path} unknown why ${key}`);
      }
      const when = validateCond(r.when, scope, `${path}.when`);
      const screen = r.screen === true;
      if (screen && allowed.some((t: Tier) => t !== 'red')) fail(`${path} a screen row must be RED`);
      return {
        id: rid,
        rule: str(r.rule, `${path}.rule`),
        group: gid,
        when,
        outcome,
        allowedOutcomes: allowed,
        proposedOutcome: proposed,
        why: whyMap,
        greenOnlyWhen: r.greenOnlyWhen ? validateCond(r.greenOnlyWhen, scope, `${path}.greenOnlyWhen`) : undefined,
        screen,
        decision: typeof r.decision === 'string' ? r.decision : undefined,
        sources: Array.isArray(r.sources) ? r.sources.map(String) : [],
      };
    });
    const appliesWhen = validateCond(g.appliesWhen ?? { all: [] }, scope, `${label}.groups.${gid}.appliesWhen`);
    if (condFeatures(appliesWhen).size && [...condFeatures(appliesWhen)].some((f) => features[f]?.source !== 'caller')) {
      fail(`${label}.groups.${gid}.appliesWhen may read caller features only`);
    }
    return { id: gid, appliesWhen, rows };
  });
  if (!groups.length) fail(`${label}.groups is empty`);

  const screenVars = (raw.screenVars ?? []) as string[];
  for (const v of screenVars) if (!vars[v]) fail(`${label}.screenVars unknown ${v}`);

  const defaultWhy = str(raw.defaultWhy, `${label}.defaultWhy`);
  if (!ctx.whys[defaultWhy]) fail(`${label}.defaultWhy unknown ${defaultWhy}`);

  const budget = {} as Record<SymptomChannel, number>;
  const onBudget = {} as Record<SymptomChannel, CompiledBudgetOutcome>;
  for (const c of CHANNELS) {
    budget[c] = num(raw.budget?.[c], `${label}.budget.${c}`, 1);
    const b = raw.onBudget?.[c] as Raw;
    if (!b) fail(`${label}.onBudget.${c} is missing`);
    const why = str(b.why, `${label}.onBudget.${c}.why`);
    if (!ctx.whys[why]) fail(`${label}.onBudget.${c} unknown why ${why}`);
    onBudget[c] = {
      rule: str(b.rule, `${label}.onBudget.${c}.rule`),
      outcome: tier(b.outcome, `${label}.onBudget.${c}.outcome`),
      outcomeWhenScreenNotCleared: b.outcomeWhenScreenNotCleared ? tier(b.outcomeWhenScreenNotCleared, `${label}.onBudget.${c}.outcomeWhenScreenNotCleared`) : undefined,
      why,
    };
  }

  const u = raw.onUnresolved as Raw;
  const level = (v: unknown, l: string): 'emergency' | 'urgent' =>
    v === 'emergency' || v === 'urgent' ? v : fail(`${l} must be emergency or urgent`);
  const onUnresolved = {
    level: level(u?.level, `${label}.onUnresolved.level`),
    levelAfterScreen: level(u?.levelAfterScreen, `${label}.onUnresolved.levelAfterScreen`),
    firstAnswerMinutes: num(u?.firstAnswerMinutes, `${label}.onUnresolved.firstAnswerMinutes`, 1),
    smsAnswerMinutes: num(u?.smsAnswerMinutes, `${label}.onUnresolved.smsAnswerMinutes`, 1),
  };

  const promptTypes: CompiledFamily['promptTypes'] = {};
  for (const lane of lanes) {
    const pt = raw.promptTypes?.[lane] as Raw;
    if (!pt) fail(`${label}.promptTypes.${lane} is missing`);
    promptTypes[lane] = { red: str(pt.red, `${label}.promptTypes.${lane}.red`), yellow: str(pt.yellow, `${label}.promptTypes.${lane}.yellow`) };
    if (ctx.options.knownPromptTypes) {
      for (const t of [pt.red, pt.yellow]) {
        if (!ctx.options.knownPromptTypes.has(t)) fail(`${label}.promptTypes.${lane} unknown prompt type ${t}`);
      }
    }
  }

  const safetyLine = {
    voice: bilingual(raw.safetyLine?.voice, chest, `${label}.safetyLine.voice`),
    sms: bilingual(raw.safetyLine?.sms, chest, `${label}.safetyLine.sms`),
  };
  const tail: Partial<Record<SymptomLane, string>> = {};
  for (const lane of lanes) {
    const key = str(raw.unresolvedText?.tail?.[lane], `${label}.unresolvedText.tail.${lane}`);
    if (!ctx.lines[key]) fail(`${label}.unresolvedText.tail.${lane} unknown line ${key}`);
    tail[lane] = key;
  }

  let identityRefusedContext: CompiledFamily['identityRefusedContext'];
  if (raw.identityRefusedContext) {
    const r = raw.identityRefusedContext as Raw;
    if (r.lane && !LANES.includes(r.lane)) fail(`${label}.identityRefusedContext.lane`);
    if (r.setting && !['at_home', 'in_ed'].includes(r.setting)) fail(`${label}.identityRefusedContext.setting`);
    for (const f of Object.keys(r.features ?? {})) if (!features[f]) fail(`${label}.identityRefusedContext unknown feature ${f}`);
    identityRefusedContext = { lane: r.lane, setting: r.setting, features: r.features };
  }

  const exclusions = raw.mentionExclusions ? patterns(raw.mentionExclusions, chest, `${label}.mentionExclusions`, true) : [];
  return {
    id,
    name: bilingual(raw.name, chest, `${label}.name`),
    lanes,
    mention: patterns(raw.mentionPatterns, chest, `${label}.mentionPatterns`),
    mentionExclusions: exclusions,
    contextMention: raw.contextMentionPatterns ? patterns(raw.contextMentionPatterns, chest, `${label}.contextMentionPatterns`) : [],
    floor,
    screenVars,
    defaultOutcome: tier(raw.defaultOutcome, `${label}.defaultOutcome`),
    defaultWhy,
    features,
    prefill,
    vars,
    answerLexicon,
    questions,
    smsMerges,
    orders,
    groups,
    identityRefusedContext,
    budget,
    onBudget,
    onUnresolved,
    promptTypes,
    safetyLine,
    unresolvedText: { lead: bilingual(raw.unresolvedText?.lead, chest, `${label}.unresolvedText.lead`), tail },
    askedVia,
  };
}

/** Parse, validate and compile both files. Throws on anything malformed. */
export function parseSymptomChecks(raw: unknown, chestRaw: unknown, options: ParseOptions = {}): SymptomCheckConfig {
  const chest = parseEdChestCheck(chestRaw);
  const r = raw as Raw;
  if (!r || r.schema !== 'symptom_checks') fail('wrong or missing schema');
  const version = str(r.version, 'version');
  // Unsigned content runs only on a named human decision (like the chest check and the wound tree).
  const approvedBy = str(r.approvedBy, 'approvedBy');
  const languages = (r.languages ?? []) as Lang[];
  if (!Array.isArray(languages) || !languages.length || languages.some((l) => l !== 'en' && l !== 'es')) fail('languages');

  const s = (r.settings ?? {}) as Raw;
  const settings = {
    floorGraceSeconds: num(s.floorGraceSeconds, 'settings.floorGraceSeconds', 1),
    absorbHours: num(s.absorbHours, 'settings.absorbHours', 0),
    episodeMinutes: num(s.episodeMinutes, 'settings.episodeMinutes', 1),
    sweepStaleMinutes: num(s.sweepStaleMinutes, 'settings.sweepStaleMinutes', 1),
    voiceStaleSeconds: num(s.voiceStaleSeconds, 'settings.voiceStaleSeconds', 30),
    lastSeenRefreshSeconds: num(s.lastSeenRefreshSeconds, 'settings.lastSeenRefreshSeconds', 5),
    openCheckRoutingMinutes: num(s.openCheckRoutingMinutes, 'settings.openCheckRoutingMinutes', 0),
    nightStartHour: num(s.nightStartHour, 'settings.nightStartHour', 0),
    nightEndHour: num(s.nightEndHour, 'settings.nightEndHour', 0),
    openingWordsMaxChars: num(s.openingWordsMaxChars, 'settings.openingWordsMaxChars', 20),
    greenWhenPapersListChestPain: s.greenWhenPapersListChestPain === true,
  };
  if (settings.nightStartHour > 23 || settings.nightEndHour > 23) fail('settings night hours must be 0 to 23');
  if (settings.voiceStaleSeconds <= settings.lastSeenRefreshSeconds) fail('settings.voiceStaleSeconds must exceed lastSeenRefreshSeconds');

  const thresholds: Record<string, number> = {};
  for (const [name, value] of Object.entries((r.thresholds ?? {}) as Raw)) {
    thresholds[name] = value === '@chest:yellowMaxMinutes' ? chest.yellowMaxMinutes : num(value, `thresholds.${name}`, 0);
  }

  const t = (r.text ?? {}) as Raw;
  const lex = (t.answerLexicon ?? {}) as Raw;
  const text = {
    historyMarkers: patterns(t.historyMarkers, chest, 'text.historyMarkers'),
    presentMarkers: patterns(t.presentMarkers, chest, 'text.presentMarkers'),
    presentAssertions: patterns(t.presentAssertions, chest, 'text.presentAssertions'),
    warningSignQuestion: patterns(t.warningSignQuestion, chest, 'text.warningSignQuestion'),
    someoneElse: patterns(t.someoneElse, chest, 'text.someoneElse'),
    otherBodyParts: patterns(t.otherBodyParts ?? [], chest, 'text.otherBodyParts', true),
    answerLexicon: {
      yes: patterns(lex.yes, chest, 'text.answerLexicon.yes'),
      no: patterns(lex.no, chest, 'text.answerLexicon.no'),
      unsure: patterns(lex.unsure, chest, 'text.answerLexicon.unsure'),
    },
  };

  const lines: Record<string, Bilingual> = {};
  for (const [k, v] of Object.entries((r.lines ?? {}) as Raw)) lines[k] = bilingual(v, chest, `lines.${k}`);
  for (const required of ['empathy', 'reaskPrefix', 'identityBridge', 'textRed', 'inEdNow', 'inEdBeforeYouGo', 'careTeamNoted', 'careTeamLetKnow', 'edOfficeToday']) {
    if (!lines[required]) fail(`lines.${required} is missing`);
  }

  const whys: Record<string, Bilingual> = {};
  for (const [k, v] of Object.entries((r.whys ?? {}) as Raw)) whys[k] = bilingual(v, chest, `whys.${k}`);

  const chestFloorWhyEs = (r.chestFloorWhyEs ?? {}) as Record<string, string>;
  const ctx = { chest, thresholds, whys, lines, chestFloorWhyEs, options };
  const families = {} as Record<SymptomFamily, CompiledFamily>;
  for (const id of SYMPTOM_FAMILIES) families[id] = compileFamily(id, r.families?.[id], ctx);

  const rc = (r.riskContext ?? {}) as Raw;
  const sources = ((r.sources ?? []) as Raw[]).map((x, i) => ({ id: str(x.id, `sources[${i}].id`), ref: str(x.ref, `sources[${i}].ref`) }));
  const sourceIds = new Set(sources.map((x) => x.id));
  for (const fam of Object.values(families)) {
    for (const g of fam.groups) {
      for (const row of g.rows) {
        if (!row.sources.length) fail(`${fam.id} row ${row.id} cites no source`);
        for (const src of row.sources) if (!sourceIds.has(src)) fail(`${fam.id} row ${row.id} cites unknown source ${src}`);
      }
    }
  }

  return {
    version,
    chestVersion: chest.version,
    configVersion: `${version}+${chest.version}`,
    languages,
    approvedBy,
    settings,
    thresholds,
    text,
    lines,
    whys,
    families,
    riskContext: {
      ageOver: num(rc.ageOver, 'riskContext.ageOver', 1),
      historyPatterns: patterns(rc.historyPatterns, chest, 'riskContext.historyPatterns'),
      recentPatterns: patterns(rc.recentPatterns, chest, 'riskContext.recentPatterns'),
    },
    decisions: ((r.decisions ?? []) as Raw[]).map((d) => ({ id: String(d.id), rows: (d.rows ?? []).map(String), text: String(d.text) })),
    sources,
    legacyChest: chest,
  };
}

export type LoadResult = { ok: true; config: SymptomCheckConfig } | { ok: false; error: string };

let cached: LoadResult | undefined;

/**
 * Both files from the repo root, validated (budgets included), cached. Never
 * throws: { ok: false } turns the pathway off (today's behaviour).
 */
export function loadSymptomCheckConfig(
  paths: { symptomChecks?: string; chest?: string } = {},
  options: ParseOptions = {}
): LoadResult {
  const isDefault = !paths.symptomChecks && !paths.chest && !options.knownPromptTypes;
  if (isDefault && cached) return cached;
  let result: LoadResult;
  try {
    const raw = JSON.parse(readFileSync(paths.symptomChecks ?? SYMPTOM_CHECKS_PATH, 'utf8'));
    const chestRaw = JSON.parse(readFileSync(paths.chest ?? CHEST_SOURCE_PATH, 'utf8'));
    const config = parseSymptomChecks(raw, chestRaw, options);
    validateBudgets(config);
    result = { ok: true, config };
  } catch (err) {
    result = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (isDefault) cached = result;
  return result;
}

/** Test seam. */
export function resetSymptomCheckConfigCache(): void {
  cached = undefined;
}

/**
 * Every fixed patient-facing line the pathway can send or say (both
 * languages), for exact-text matching by the guardrails and the 911 nets.
 * Composite texts are matched after removing these lines.
 */
export function approvedLines(config: SymptomCheckConfig): Set<string> {
  const out = new Set<string>();
  const add = (b: Bilingual | undefined) => {
    if (!b) return;
    out.add(b.en);
    out.add(b.es);
  };
  Object.values(config.lines).forEach(add);
  Object.values(config.whys).forEach(add);
  for (const fam of Object.values(config.families)) {
    Object.values(fam.questions).forEach((q) => add(q.text));
    fam.floor.forEach((f) => add(f.why));
    add(fam.safetyLine.voice);
    add(fam.safetyLine.sms);
    add(fam.unresolvedText.lead);
    add(fam.name);
  }
  return out;
}
