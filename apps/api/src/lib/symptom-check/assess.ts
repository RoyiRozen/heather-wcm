/**
 * assess_ed_symptom through the symptom check (sibling 5.5, Wave 4.2). When
 * the pathway is active for an ED conversation, chest runs in the engine on
 * every channel and setting (calls at home and in the ED, texts, web): the
 * low-risk chest pain cohort decides per C5 to C13 (no more hand-back to the
 * bank for chest), the other cohorts per C14, and the state lives in the
 * check row (the legacy in-memory chest state is not used).
 *
 * The result keeps assess_ed_symptom's shape, so WS-F's F13 (a deterministic
 * escalation after assess_ed_symptom by text) and the call-task view read it
 * as before; the runner has already raised the alert for a decided RED or
 * YELLOW, and the escalation dedup absorbs F13's urgent row behind it.
 *
 * Null means "not chest" (or the engine could not run): the caller takes the
 * bank path, with the legacy chest layer off.
 */
import type { AssessEdSymptomResult } from '../ed-knowledge/assess-symptom';
import type { SymptomCheckPorts, TurnOutcome } from '../../../../../packages/triage/src/symptom-check/runner';
import type { CheckSymptomToolResult } from '../../../../../packages/triage/src/symptom-check/tool';
import { runCheckSymptomTool, type CheckToolContext } from './tool-handler';

/** The legacy chest fields, read into the engine's variables (a model that still sends them). */
export function legacyChestArgsToAnswers(args: Record<string, unknown>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  const yn = (v: unknown) => (v === 'yes' || v === 'no' || v === 'unsure' ? v : null);
  if (yn(args.chestNow)) out.now = yn(args.chestNow)!;
  if (yn(args.chestDangerSigns)) out.dangerSigns = yn(args.chestDangerSigns)!;
  if (yn(args.chestSpreads)) out.spreads = yn(args.chestSpreads)!;
  if (yn(args.chestEasedWithRest)) out.easesWithRest = yn(args.chestEasedWithRest)!;
  if (args.chestCameOnWith === 'activity') out.exertional = 'yes';
  else if (args.chestCameOnWith === 'rest') out.exertional = 'no';
  else if (args.chestCameOnWith === 'unsure') out.exertional = 'unsure';
  const minutes = typeof args.chestLastedMinutes === 'number' ? args.chestLastedMinutes : Number(args.chestLastedMinutes);
  if (args.chestLastedMinutes !== undefined && args.chestLastedMinutes !== '' && Number.isFinite(minutes) && minutes >= 0) out.minutes = minutes;
  if (['milder', 'same', 'worse', 'unsure'].includes(String(args.chestComparedToEd))) out.comparedToDischarge = String(args.chestComparedToEd);
  return out;
}

function wordsOf(args: Record<string, unknown>): string {
  return [args.patientWords, args.assessmentAnswers, args.chestFeelsLike]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim())
    .join('. ');
}

const TIER: Record<string, AssessEdSymptomResult['tier']> = { red: 'RED', yellow: 'YELLOW', green: 'GREEN' };

/** One assess_ed_symptom call, through the engine. */
export async function delegateAssessToSymptomCheck(
  args: Record<string, unknown>,
  ctx: CheckToolContext,
  extra: { nonChestRed?: boolean } = {},
  deps: { ports?: SymptomCheckPorts } = {}
): Promise<{ result: AssessEdSymptomResult; outcome: TurnOutcome } | null> {
  const answers = {
    ...legacyChestArgsToAnswers(args),
    ...(args.answers && typeof args.answers === 'object' ? (args.answers as Record<string, string | number>) : {}),
  };
  const ran = await runCheckSymptomTool(
    { family: 'chest', patientWords: wordsOf(args), answers },
    { ...ctx, families: ctx.families.filter((f) => f === 'chest'), ...(extra.nonChestRed ? { nonChestRed: true } : {}) },
    deps
  );
  const outcome = ran.outcome;
  if (!outcome || outcome.kind === 'none' || outcome.kind === 'failed') return null;
  return { result: toAssessResult(ran.result, outcome, ctx.channel === 'sms'), outcome };
}

function toAssessResult(result: CheckSymptomToolResult, outcome: TurnOutcome, text: boolean): AssessEdSymptomResult {
  const base = {
    source: 'ed_knowledge_bank' as const,
    matchedConcepts: [] as AssessEdSymptomResult['matchedConcepts'],
    modifiersApplied: [] as string[],
    reassuranceEntries: [] as AssessEdSymptomResult['reassuranceEntries'],
  };
  if (result.status === 'asking') {
    return {
      ...base,
      tier: 'UNCLEAR',
      assessmentQuestions: [result.question],
      instruction: text
        ? `CHEST CHECK: ${result.instruction}`
        : `CHEST CHECK: ask exactly this one question next, in your own warm words: "${result.question}" Then call assess_ed_symptom again with their words and the answer in the answers fields (only what they said). While the check is running, do not mention 9-1-1, the emergency room, or how serious it could be. If they sound unwell, have trouble talking, or describe a new danger sign, stop asking and call assess_ed_symptom again right away.`,
      chestCheck: { status: 'asking', next: result.family === 'chest' && outcome.kind === 'asking' ? outcome.question.id : 'unknown' },
    };
  }
  if (result.status === 'await_identity') {
    return { ...base, tier: 'UNCLEAR', assessmentQuestions: [], instruction: `CHEST CHECK: ${result.instruction}`, chestCheck: { status: 'asking', next: 'identity' } };
  }
  if (result.status === 'decided') {
    const rule = outcome.kind === 'decided' ? outcome.rule : 'absorbed';
    return {
      ...base,
      tier: TIER[result.tier] ?? 'UNCLEAR',
      assessmentQuestions: [],
      instruction: `CHEST CHECK: ${result.tier.toUpperCase()}. ${result.instruction}`,
      chestCheck: { status: 'decided', rule },
    };
  }
  return { ...base, tier: 'UNCLEAR', assessmentQuestions: [], instruction: result.instruction };
}

/**
 * ED lanes: does a RED survive removing the chest from these words (the bank's
 * own classifier)? The server guard never holds back such an emergency.
 * Errors count as yes (the safe direction: the row is created).
 */
export async function edNonChestRed(text: string, conditionIds: readonly string[]): Promise<boolean> {
  try {
    const { loadEdKnowledgeBank, getKbConditions } = await import('../ed-knowledge/index');
    const { KnowledgeBankTierClassifier } = await import('../ed-knowledge/tier-classifier');
    const { loadEdChestCheck, scrubChestMentions } = await import('../ed-knowledge/chest-check');
    const bank = loadEdKnowledgeBank();
    const chest = loadEdChestCheck();
    if (!bank || !chest) return true;
    const classified = new KnowledgeBankTierClassifier().classifySync({
      text: scrubChestMentions(chest, text),
      conditions: getKbConditions(bank, [...conditionIds] as Parameters<typeof getKbConditions>[1]),
      global: bank.global,
    });
    return classified.matches.some((m) => m.tier === 'RED' && !chest.chestOnlyKbFlagIds.has(m.id));
  } catch {
    return true;
  }
}
