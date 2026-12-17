/**
 * The ED chest check (Oct 14, 2026), promoted into the symptom-check core.
 *
 * Moved here verbatim from apps/api/src/lib/ed-knowledge/chest-check.ts, which
 * is now a thin adapter with the same exports (its file path, cache, kill
 * switch and per-call state stay there). This is the flag-off behaviour: with
 * FEATURE_SYMPTOM_CHECK off (or the patient inactive) assess_ed_symptom runs
 * exactly this, and apps/api/src/lib/ed-knowledge/__tests__/ed-chest-check.test.ts
 * passes unchanged. The new pathway (decide.ts) reuses its content (floor
 * rows, questions, why lines, the YELLOW safety line) from the same file, and
 * its C14 rows reproduce this decision for the other ED cohorts (parity test).
 *
 * Pure: no DB, no clock, no network, no environment.
 */

export type ChestAnswer = 'yes' | 'no' | 'unsure';
export type ChestQuestionKey =
  | 'now'
  | 'feelsLike'
  | 'dangerSigns'
  | 'spreads'
  | 'pattern'
  | 'duration'
  | 'comparedToEd';

export const CHEST_QUESTION_KEYS: readonly ChestQuestionKey[] = [
  'now',
  'feelsLike',
  'dangerSigns',
  'spreads',
  'pattern',
  'duration',
  'comparedToEd',
];

export const CHEST_WHY_KEYS = [
  'current',
  'dangerSigns',
  'pressureNow',
  'unsure',
  'resolved',
  'notFinished',
  'nonChestRed',
  'yellow',
] as const;
export type ChestWhyKey = (typeof CHEST_WHY_KEYS)[number];

/** What the patient has told Heather so far, as she filled the tool's chest fields. */
export interface ChestCheckAnswers {
  now?: ChestAnswer;
  feelsLike?: string;
  dangerSigns?: ChestAnswer;
  spreads?: ChestAnswer;
  cameOnWith?: 'activity' | 'rest' | 'other' | 'unsure';
  easedWithRest?: ChestAnswer;
  lastedMinutes?: number;
  comparedToEd?: 'milder' | 'same' | 'worse' | 'unsure';
}

export interface ChestCheckQuestion {
  en: string;
  es: string;
  sourceQuestionIds: string[];
}

export interface ChestCheckConfig {
  version: string;
  chestMention: RegExp[];
  floor: Array<{ id: string; patterns: RegExp[]; why: string }>;
  now: RegExp[];
  pressureQuality: RegExp[];
  chestOnlyKbFlagIds: ReadonlySet<string>;
  deferWhenNowFor: ReadonlySet<string>;
  yellowMaxMinutes: number;
  qualityWordsBlockYellow: boolean;
  maxQuestionsPerCheck: number;
  questions: Record<ChestQuestionKey, ChestCheckQuestion>;
  why: Record<ChestWhyKey, string>;
  yellowSafetyLine: { en: string; es: string };
  /** Every Brock question id the check asks, so the bank block does not list them twice. */
  questionIds: ReadonlySet<string>;
}

export type ChestDecision =
  | { kind: 'not_chest' }
  | { kind: 'ask'; question: ChestQuestionKey }
  | { kind: 'red'; rule: string; why: string }
  | { kind: 'yellow'; rule: string; why: string }
  | { kind: 'defer'; rule: string };

const compile = (patterns: unknown, label: string): RegExp[] => {
  if (!Array.isArray(patterns) || !patterns.length) throw new Error(`ed_chest_check: ${label} is empty`);
  return patterns.map((p) => {
    if (typeof p !== 'string' || !p) throw new Error(`ed_chest_check: ${label} has a non-string pattern`);
    return new RegExp(p, 'i');
  });
};

const text = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`ed_chest_check: ${label} is missing`);
  return value;
};

/** Parse and validate the file. Throws on anything malformed (tests call this directly). */
export function parseEdChestCheck(raw: unknown): ChestCheckConfig {
  const r = raw as Record<string, any>;
  if (!r || r.schema !== 'ed_chest_check') throw new Error('ed_chest_check: wrong or missing schema');
  text(r.version, 'version');
  // Unsigned content runs only on a named human decision (like the wound tree).
  text(r.approvedBy, 'approvedBy');
  const questions = {} as Record<ChestQuestionKey, ChestCheckQuestion>;
  for (const key of CHEST_QUESTION_KEYS) {
    const q = r.questions?.[key];
    questions[key] = {
      en: text(q?.en, `questions.${key}.en`),
      es: text(q?.es, `questions.${key}.es`),
      sourceQuestionIds: Array.isArray(q?.sourceQuestionIds) ? q.sourceQuestionIds.map(String) : [],
    };
  }
  const why = {} as Record<ChestWhyKey, string>;
  for (const key of CHEST_WHY_KEYS) why[key] = text(r.why?.[key], `why.${key}`);
  const yellowMaxMinutes = Number(r.yellowMaxMinutes);
  const maxQuestionsPerCheck = Number(r.maxQuestionsPerCheck);
  if (!Number.isFinite(yellowMaxMinutes) || yellowMaxMinutes <= 0) throw new Error('ed_chest_check: yellowMaxMinutes');
  if (!Number.isInteger(maxQuestionsPerCheck) || maxQuestionsPerCheck < 1) {
    throw new Error('ed_chest_check: maxQuestionsPerCheck');
  }
  if (!Array.isArray(r.floor) || !r.floor.length) throw new Error('ed_chest_check: floor is empty');
  return {
    version: r.version,
    chestMention: compile(r.chestMentionPatterns, 'chestMentionPatterns'),
    floor: r.floor.map((f: Record<string, unknown>, i: number) => ({
      id: text(f.id, `floor[${i}].id`),
      patterns: compile(f.patterns, `floor[${i}].patterns`),
      why: text(f.why, `floor[${i}].why`),
    })),
    now: compile(r.nowPatterns, 'nowPatterns'),
    pressureQuality: compile(r.pressureQualityPatterns, 'pressureQualityPatterns'),
    chestOnlyKbFlagIds: new Set((r.chestOnlyKbFlagIds ?? []).map(String)),
    deferWhenNowFor: new Set((r.deferWhenNowFor ?? []).map(String)),
    yellowMaxMinutes,
    qualityWordsBlockYellow: r.qualityWordsBlockYellow === true,
    maxQuestionsPerCheck,
    questions,
    why,
    yellowSafetyLine: { en: text(r.yellowSafetyLine?.en, 'yellowSafetyLine.en'), es: text(r.yellowSafetyLine?.es, 'yellowSafetyLine.es') },
    questionIds: new Set(CHEST_QUESTION_KEYS.flatMap((key) => questions[key].sourceQuestionIds)),
  };
}

// ─── Matching ────────────────────────────────────────────────────────────────

/** Same clause split as the regex safety net (escalation-detector.ts). */
export function splitClauses(value: string): string[] {
  return value
    .split(/[\n.!?;,]+|\bbut\b/gi)
    .map((clause) => clause.trim())
    .filter(Boolean);
}

/**
 * A denial or a hypothetical up to three words before the match ("no
 * sweating", "I'm not short of breath", "if it spread to my arm") means the
 * patient is not saying it happened. "When" is NOT a guard: "it hurts when I
 * climb stairs" describes what happens. Missing a floor sign here only means
 * the question is asked; it can never lower a tier.
 */
export const NOT_AFFIRMED_BEFORE =
  /\b(?:no|not|never|without|denies?|deny|don'?t|do not|didn'?t|did not|haven'?t|have not|hasn'?t|has not|isn'?t|is not|wasn'?t|was not|nor|neither|if|in case|should)\b(?:\W+\w+){0,3}\W*$/i;

/** The chest check's own affirmation test (legacy; the new pathway uses text.ts). */
export function affirmedLegacy(value: string, patterns: RegExp[]): boolean {
  for (const clause of splitClauses(value)) {
    for (const pattern of patterns) {
      const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
      for (const match of clause.matchAll(global)) {
        if (!NOT_AFFIRMED_BEFORE.test(clause.slice(0, match.index ?? 0))) return true;
      }
    }
  }
  return false;
}

/** The patient says something about their chest (a denial does not count). */
export function mentionsChest(config: ChestCheckConfig, value: string): boolean {
  return affirmedLegacy(value, config.chestMention);
}

/** The first 9-1-1 sign already in their words, if any. */
export function findFloorFeature(config: ChestCheckConfig, value: string): { id: string; why: string } | null {
  for (const feature of config.floor) {
    if (affirmedLegacy(value, feature.patterns)) return { id: feature.id, why: feature.why };
  }
  return null;
}

/** Their words for the classifier with the chest removed: what is left decides "a non-chest RED". */
export function scrubChestMentions(config: ChestCheckConfig, value: string): string {
  return config.chestMention.reduce(
    (out, pattern) => out.replace(new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`), ' '),
    value
  );
}

// ─── Decision ────────────────────────────────────────────────────────────────

export interface ChestDecisionInput {
  config: ChestCheckConfig;
  /** The patient's words plus any free-text answers. */
  text: string;
  answers: ChestCheckAnswers;
  /** The patient's knowledge-bank conditions. */
  conditionIds: readonly string[];
  /** The bank found a RED in their words that is not a chest-only row. */
  nonChestRed: boolean;
  /** Questions this check has already returned on this call. */
  asked: ReadonlySet<ChestQuestionKey>;
}

export function decideChestCheck(input: ChestDecisionInput): ChestDecision {
  const { config, answers, asked } = input;
  const words = input.text;
  if (!mentionsChest(config, words)) return { kind: 'not_chest' };
  const red = (rule: string, why: string): ChestDecision => ({ kind: 'red', rule, why });
  const ask = (question: ChestQuestionKey): ChestDecision => ({ kind: 'ask', question });

  // The floor: never probe a 9-1-1 sign (STEP 0), never override another RED.
  if (input.nonChestRed) return red('non_chest_red', config.why.nonChestRed);
  const floor = findFloorFeature(config, words);
  if (floor) return red(`floor:${floor.id}`, floor.why);
  if (answers.dangerSigns === 'yes') return red('danger_signs', config.why.dangerSigns);
  if (answers.spreads === 'yes') {
    return red('spreads', config.floor.find((f) => f.id === 'spreads')?.why ?? config.why.dangerSigns);
  }

  // Low-risk chest pain is the one cohort the cross-cutting chest RED exempts.
  const chestCohort = isLowRiskChestCohort(config, input.conditionIds);
  const qualityWords = affirmedLegacy(`${words} ${answers.feelsLike ?? ''}`, config.pressureQuality);
  // A "no" only counts when the check itself asked the question on this call;
  // "unsure" is an answer (and decides RED below).
  const needs = (key: ChestQuestionKey, value: ChestAnswer | undefined) =>
    !(value === 'unsure' || (value === 'no' && asked.has(key)));

  const now = answers.now ?? (affirmedLegacy(words, config.now) ? 'yes' : undefined);
  if (!now) return ask('now');

  if (now !== 'no') {
    if (!chestCohort) return red('current_chest_pain', config.why.current);
    if (qualityWords) return red('pressure_now', config.why.pressureNow);
    if (!answers.feelsLike && !asked.has('feelsLike')) return ask('feelsLike');
    if (needs('dangerSigns', answers.dangerSigns)) return ask('dangerSigns');
    if (needs('spreads', answers.spreads)) return ask('spreads');
    if (answers.dangerSigns === 'unsure' || answers.spreads === 'unsure') return red('unsure', config.why.unsure);
    return { kind: 'defer', rule: 'chest_cohort_now' };
  }

  // It came and went.
  if (needs('dangerSigns', answers.dangerSigns)) return ask('dangerSigns');
  if (needs('spreads', answers.spreads)) return ask('spreads');
  if (answers.dangerSigns === 'unsure' || answers.spreads === 'unsure') return red('unsure', config.why.unsure);
  if (!answers.cameOnWith || !answers.easedWithRest) return ask('pattern');
  if (answers.lastedMinutes === undefined) return ask('duration');
  if (chestCohort && !answers.comparedToEd) return ask('comparedToEd');

  const exertionalBrief =
    answers.cameOnWith === 'activity' &&
    answers.easedWithRest === 'yes' &&
    answers.lastedMinutes <= config.yellowMaxMinutes &&
    !(config.qualityWordsBlockYellow && qualityWords) &&
    (!chestCohort || answers.comparedToEd === 'milder' || answers.comparedToEd === 'same');
  if (exertionalBrief) return { kind: 'yellow', rule: 'exertional_brief_resolved', why: config.why.yellow };
  if (chestCohort) return { kind: 'defer', rule: 'chest_cohort_resolved' };
  return red('resolved_not_exertional_brief', config.why.resolved);
}

/** Low-risk chest pain: every one of the patient's bank conditions is in deferWhenNowFor. */
export function isLowRiskChestCohort(config: ChestCheckConfig, conditionIds: readonly string[]): boolean {
  return conditionIds.length > 0 && conditionIds.every((id) => config.deferWhenNowFor.has(id));
}

// ─── Tool arguments ──────────────────────────────────────────────────────────

const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value.trim().toLowerCase())
    ? (value.trim().toLowerCase() as T)
    : undefined;

const ANSWERS: readonly ChestAnswer[] = ['yes', 'no', 'unsure'];

/** The chest fields of an assess_ed_symptom call (anything malformed is left out, so it is asked). */
export function parseChestCheckArgs(args: Record<string, unknown>): ChestCheckAnswers {
  const minutes = typeof args.chestLastedMinutes === 'number' ? args.chestLastedMinutes : Number(args.chestLastedMinutes);
  const feelsLike = typeof args.chestFeelsLike === 'string' ? args.chestFeelsLike.trim().slice(0, 200) : '';
  return {
    ...(oneOf(args.chestNow, ANSWERS) ? { now: oneOf(args.chestNow, ANSWERS) } : {}),
    ...(feelsLike ? { feelsLike } : {}),
    ...(oneOf(args.chestDangerSigns, ANSWERS) ? { dangerSigns: oneOf(args.chestDangerSigns, ANSWERS) } : {}),
    ...(oneOf(args.chestSpreads, ANSWERS) ? { spreads: oneOf(args.chestSpreads, ANSWERS) } : {}),
    ...(oneOf(args.chestCameOnWith, ['activity', 'rest', 'other', 'unsure'] as const)
      ? { cameOnWith: oneOf(args.chestCameOnWith, ['activity', 'rest', 'other', 'unsure'] as const) }
      : {}),
    ...(oneOf(args.chestEasedWithRest, ANSWERS) ? { easedWithRest: oneOf(args.chestEasedWithRest, ANSWERS) } : {}),
    ...(Number.isFinite(minutes) && minutes >= 0 && args.chestLastedMinutes !== '' && args.chestLastedMinutes !== null
      ? { lastedMinutes: minutes }
      : {}),
    ...(oneOf(args.chestComparedToEd, ['milder', 'same', 'worse', 'unsure'] as const)
      ? { comparedToEd: oneOf(args.chestComparedToEd, ['milder', 'same', 'worse', 'unsure'] as const) }
      : {}),
  };
}

// ─── Per-call state (shape only; the in-memory map lives in the adapter) ────

/** Which questions this check has returned on this call, and how many. */
export interface ChestCheckState {
  asked: Set<ChestQuestionKey>;
  questionsAsked: number;
}
