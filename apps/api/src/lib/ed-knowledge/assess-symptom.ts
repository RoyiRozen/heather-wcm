/**
 * The pure core of assess_ed_symptom: tier the patient's words against Brock's
 * bank and, on an at-home ED phone call, run the chest check (chest-check.ts).
 * Shared by the live handler (tool-handlers.ts: flag, bank lookup, logging)
 * and the ED eval (scripts/ed-eval/tools.ts), so the eval tests exactly the
 * policy that ships. No database, no network, no clock.
 */
import {
  decideChestCheck,
  edChestCheckEnabled,
  loadEdChestCheck,
  parseChestCheckArgs,
  scrubChestMentions,
  type ChestCheckConfig,
  type ChestCheckState,
  type ChestQuestionKey,
} from './chest-check';
import {
  KnowledgeBankTierClassifier,
  kbQuestionText,
  presentingTokensFor,
  redConceptsFor,
  tierInstruction,
  type RiskFactorKey,
  type TierClassification,
  type TierClassifier,
} from './tier-classifier';
import type { EdKnowledgeBank, KbCondition } from './types';
import type { DischargeEntry } from './grounded-answer';
import { matchPaperWarning, paperWarningInstruction } from './paper-warnings';
import { isEdWhereToGoEnabled } from '../../../../../packages/triage/src/ed-pilot/settings';
import { resolveForConversation } from '../../../../../packages/triage/src/where-to-go/resolve';
import type { WhereToGoConversation, WhereToGoResult } from '../../../../../packages/triage/src/where-to-go/types';

/**
 * ED_WHERE_TO_GO (WS-B, 5.2 / 6.2.5): where a YELLOW sends the patient. Only
 * the YELLOW lines change: a sign in the ER column of the patient's table (or
 * on their papers) is that row's action, in the ED it is "tell your nurse or
 * doctor"; a sign the table does not know keeps today's line. Null = keep
 * today's line (switch off, or nothing to resolve). The tier and the page are
 * unchanged.
 */
function whereToGoForYellow(
  conversation: WhereToGoConversation | undefined,
  conditions: KbCondition[],
  call: AssessCallContext,
  text: string,
  /**
   * Fix round (R1-07): an unmatched YELLOW symptom still gets the ED place line
   * (the follow-up office while open, else the ED). Off for the chest check,
   * whose own YELLOW line is a recorded decision (CLINICAL_DECISIONS 9).
   */
  options: { symptomDefault?: boolean } = {}
): WhereToGoResult & { spokenLine: string } | null {
  if (!isEdWhereToGoEnabled()) return null;
  const base: WhereToGoConversation = conversation ?? {
    conditionIds: conditions.map((c) => c.id),
    paperWarnings: [],
    officeHours: null,
    setting: 'at_home',
  };
  const resolved = resolveForConversation(
    {
      ...base,
      conditionIds: base.conditionIds.length ? base.conditionIds : conditions.map((c) => c.id),
      setting: call.inEdSession ? 'in_ed' : 'at_home',
      channel: call.channel === 'sms' ? 'sms' : 'voice',
      // R3 final F-07: this call's tool runs the chest check.
      ...(call.chestCheck ? { chestCheck: true } : {}),
    },
    text,
    'yellow',
    undefined,
    undefined,
    options.symptomDefault ? { symptomDefault: true } : {}
  );
  return resolved.spokenLine ? { ...resolved.result, spokenLine: resolved.spokenLine } : null;
}

/**
 * ED pilot program (WS-F, F10, CODE_MAP correction 8): the floor for a GREEN or
 * UNCLEAR bank tier. A match in the ER column of the patient's table, or on
 * their paper warning list (B's resolver), returns that line; nothing else does
 * (the office, regular-doctor and expected columns never raise a tier here).
 */
function whereToGoFloor(
  conversation: WhereToGoConversation | undefined,
  conditions: KbCondition[],
  call: AssessCallContext,
  text: string,
  tier: 'GREEN' | 'UNCLEAR'
): (WhereToGoResult & { spokenLine: string }) | null {
  if (!isEdWhereToGoEnabled()) return null;
  const base: WhereToGoConversation = conversation ?? {
    conditionIds: conditions.map((c) => c.id),
    paperWarnings: [],
    officeHours: null,
    setting: 'at_home',
  };
  const resolved = resolveForConversation(
    {
      ...base,
      conditionIds: base.conditionIds.length ? base.conditionIds : conditions.map((c) => c.id),
      setting: call.inEdSession ? 'in_ed' : 'at_home',
      channel: call.channel === 'sms' ? 'sms' : 'voice',
      ...(call.chestCheck ? { chestCheck: true } : {}),
    },
    text,
    tier === 'GREEN' ? 'green' : 'unclear'
  );
  const r = resolved.result;
  const erColumn =
    r.source === 'paper' ||
    (r.source === 'table' &&
      (r.matched?.column === 'er_key' ||
        r.matched?.column === 'er_other' ||
        r.matched?.column === 'universal_911' ||
        r.matched?.column === 'paper_warning'));
  if (!erColumn || !resolved.spokenLine) return null;
  if (r.destination !== 'go_to_er' && r.destination !== 'call_911') return null;
  return { ...r, spokenLine: resolved.spokenLine };
}

/** The YELLOW instruction with the where-to-go line in place of "call their doctor's office today". */
function yellowWhereToGoInstruction(prefix: string, place: WhereToGoResult & { spokenLine: string }, floor: string): string {
  const urgentPlace = place.destination === 'call_911' || place.destination === 'go_to_er';
  return `${prefix} tell them where to go, in these words: "${place.spokenLine}" Never say anyone will call or reach out to them. Call create_escalation with level "urgent" and promptType "ed-red-flag", with their words in the reason.${
    urgentPlace ? ' Do not return to the routine agenda.' : ''
  }${floor}`;
}

export interface AssessEdSymptomResult {
  source: 'ed_knowledge_bank';
  tier: TierClassification['tier'];
  matchedConcepts: Array<{ concept: string; tier: string; sourceId: string }>;
  modifiersApplied: string[];
  assessmentQuestions: string[];
  /** For GREEN: the on-track / expected-course entries Heather may reassure from. */
  reassuranceEntries: Array<{ sourceId: string; text: string }>;
  instruction: string;
  /** Chest check only: asking (with the next question) or decided (with the rule that fired). */
  chestCheck?: { status: 'asking'; next: ChestQuestionKey | (string & {}) } | { status: 'decided'; rule: string };
}

/** Who is asking: the channel, whether it is the in-ED session, whether this call runs the chest check. */
export interface AssessCallContext {
  channel: 'voice' | 'sms' | 'web';
  inEdSession?: boolean;
  /** This call's assess_ed_symptom tool carries the chest fields (set by realtime on the router). */
  chestCheck?: boolean;
}

export type AssessOutcome = 'assessment_red' | 'assessment_yellow' | 'assessment_green' | 'assessment_unclear';

export interface AssessEdSymptomOutcome {
  result: AssessEdSymptomResult;
  /** Red flags count as cleared: GREEN, or UNCLEAR after the questions were answered. Never during a chest check. */
  cleared: boolean;
  /** A tier was decided (the activity row is written); false while the chest check is still asking. */
  decided: boolean;
  log: {
    text: string;
    outcome: AssessOutcome;
    redFlagTier: string | null;
    redFlagMatches: Array<{ id: string; concept: string; tier: string }>;
    sourceIds: string[];
    classifier: string;
    symptomTrend: 'WORSE' | 'SAME' | 'BETTER' | 'RESOLVED' | null;
  };
}

/**
 * At-home voice calls (Oct 15, 2026): understand the symptom with the questions
 * that fit, instead of reading all eight; after a YELLOW page, a few questions
 * can still raise the tier. SMS and the in-ED session keep today's wording.
 */
export function atHomeVoiceProbe(tier: TierClassification['tier'], call: AssessCallContext): string {
  if (call.channel === 'sms' || call.inEdSession) return '';
  if (tier === 'UNCLEAR') {
    return ' On this call: ask only the questions that fit what they told you, usually 2 to 4, one per turn, skipping anything they already said.';
  }
  if (tier === 'YELLOW') {
    return ' After you record it, unless they already told you, ask up to three of the assessment questions that fit, one per turn, then call assess_ed_symptom again with their answers; a higher tier always wins.';
  }
  return '';
}

const outcomeFor = (tier: TierClassification['tier']): AssessOutcome =>
  `assessment_${tier.toLowerCase()}` as AssessOutcome;

const matchedConceptsOf = (classification: TierClassification) =>
  classification.matches
    .filter((m) => m.kind !== 'on_track')
    .slice(0, 6)
    .map((m) => ({ concept: m.concept, tier: m.tier, sourceId: m.id }));

export async function assessEdSymptomCore(input: {
  args: Record<string, unknown>;
  bank: EdKnowledgeBank;
  conditions: KbCondition[];
  riskFactors?: RiskFactorKey[];
  call: AssessCallContext;
  /** Defaults to the lexical baseline. */
  classifier?: TierClassifier;
  /** Per-call chest-check state; required for the chest check to run. */
  chestState?: ChestCheckState;
  /**
   * ED pilot program (F13, 6.6.8): the patient's own paper warning list. Words
   * that hit it are at least YELLOW (the papers send them back to the
   * emergency department). Only ever raises a GREEN or UNCLEAR.
   */
  paperWarnings?: DischargeEntry[];
  /** ED_WHERE_TO_GO (WS-B): this conversation's where-to-go inputs, for the YELLOW line. */
  whereToGo?: WhereToGoConversation;
  /** FEATURE_SYMPTOM_CHECK (dark): the chest flags the symptom check owns (absent = today's RED concept list). */
  chestOwnedIds?: ReadonlySet<string>;
}): Promise<AssessEdSymptomOutcome | { error: string }> {
  const { args, bank, conditions, call } = input;
  const classifier = input.classifier ?? new KnowledgeBankTierClassifier();
  const riskFactors = input.riskFactors ?? [];
  const words = typeof args.patientWords === 'string' ? args.patientWords.trim() : '';
  const answers = typeof args.assessmentAnswers === 'string' ? args.assessmentAnswers.trim() : '';
  const text = [words, answers].filter(Boolean).join('. ');
  const trend = ['WORSE', 'SAME', 'BETTER', 'RESOLVED'].includes(String(args.trend))
    ? (String(args.trend) as 'WORSE' | 'SAME' | 'BETTER' | 'RESOLVED')
    : null;
  if (!text) return { error: "Pass the patient's own words in patientWords." };

  const classification = await classifier.classify({ text, conditions, global: bank.global, riskFactors });

  if (call.chestCheck && call.channel !== 'sms' && !call.inEdSession && input.chestState && edChestCheckEnabled()) {
    const config = loadEdChestCheck();
    if (config) {
      const chest = await runChestCheck({
        config,
        text,
        args,
        classification,
        classifier,
        bank,
        conditions,
        riskFactors,
        state: input.chestState,
        trend,
        whereToGo: input.whereToGo,
      });
      if (chest) return chest;
    }
  }

  // ED pilot program (F13, F10, 6.6.8): a symptom in the ER column of the
  // patient's where-to-go table, or on their own paper warning list, is never
  // reassured about. Raises GREEN/UNCLEAR (never lowers anything): a 911 sign to
  // RED, anything else to YELLOW with the table's own line. Then the paper list
  // from the knowledge context, for when the table is off or did not match.
  if (classification.tier === 'GREEN' || classification.tier === 'UNCLEAR') {
    const floor = whereToGoFloor(input.whereToGo, conditions, call, text, classification.tier);
    if (floor) {
      const red = floor.destination === 'call_911';
      const floorSourceId = floor.matched
        ? `where-to-go:${floor.matched.conditionId ?? 'all'}:${floor.matched.column}:${floor.matched.entryId}`
        : `where-to-go:${floor.source}`;
      const redText = tierInstruction('RED', redConceptsFor(conditions, bank.global, input.chestOwnedIds ? { chestOwnedIds: input.chestOwnedIds } : {}));
      const tier = red ? ('RED' as const) : ('YELLOW' as const);
      return {
        result: {
          source: 'ed_knowledge_bank',
          tier,
          matchedConcepts: [
            {
              concept: `A warning sign on their ${floor.source === 'paper' ? 'papers' : 'where-to-go list'} (go back to the emergency department)`,
              tier,
              sourceId: floorSourceId,
            },
          ],
          modifiersApplied: classification.modifiersApplied,
          assessmentQuestions: [],
          reassuranceEntries: [],
          instruction: red
            ? `${redText} Say it in these words: "${floor.spokenLine}"`
            : yellowWhereToGoInstruction('YELLOW (urgent, from their own warning list):', floor, ''),
        },
        cleared: false,
        decided: true,
        log: {
          text,
          outcome: red ? 'assessment_red' : 'assessment_yellow',
          redFlagTier: tier,
          redFlagMatches: [{ id: floorSourceId, concept: 'where-to-go floor', tier }],
          sourceIds: classification.matches.map((m) => m.id),
          classifier: `${classification.classifier}+where_to_go_floor`,
          symptomTrend: trend,
        },
      };
    }
    const paper = matchPaperWarning(text, input.paperWarnings, presentingTokensFor(conditions));
    if (paper) {
      return {
        result: {
          source: 'ed_knowledge_bank',
          tier: 'YELLOW',
          matchedConcepts: [{ concept: `On their discharge papers: ${paper.entry.text}`.slice(0, 200), tier: 'YELLOW', sourceId: paper.entry.id }],
          modifiersApplied: classification.modifiersApplied,
          assessmentQuestions: [],
          reassuranceEntries: [],
          instruction: paperWarningInstruction(paper.entry.text, {
            inEdSession: call.inEdSession,
            redConcepts: redConceptsFor(conditions, bank.global, input.chestOwnedIds ? { chestOwnedIds: input.chestOwnedIds } : {}),
          }),
        },
        cleared: false,
        decided: true,
        log: {
          text,
          outcome: 'assessment_yellow',
          redFlagTier: 'YELLOW',
          redFlagMatches: [{ id: paper.entry.id, concept: 'paper warning list', tier: 'YELLOW' }],
          sourceIds: [paper.entry.id, ...classification.matches.map((m) => m.id)],
          classifier: `${classification.classifier}+paper_warnings`,
          symptomTrend: trend,
        },
      };
    }
  }

  // Cleared only by evidence: GREEN, or nothing matched AFTER the questions were answered.
  const cleared = classification.tier === 'GREEN' || (classification.tier === 'UNCLEAR' && answers.length > 0);
  const matched = classification.matches.filter((m) => m.kind !== 'on_track');
  const yellowPlace =
    classification.tier === 'YELLOW' ? whereToGoForYellow(input.whereToGo, conditions, call, text, { symptomDefault: true }) : null;
  const tierText = tierInstruction(
    classification.tier,
    redConceptsFor(conditions, bank.global, input.chestOwnedIds ? { chestOwnedIds: input.chestOwnedIds } : {})
  );
  const result: AssessEdSymptomResult = {
    source: 'ed_knowledge_bank',
    tier: classification.tier,
    matchedConcepts: matchedConceptsOf(classification),
    modifiersApplied: classification.modifiersApplied,
    assessmentQuestions:
      classification.tier === 'RED' ? [] : conditions.flatMap((c) => c.assessmentQuestions.map((q) => kbQuestionText(q.text))).slice(0, 8),
    reassuranceEntries:
      classification.tier === 'GREEN'
        ? classification.matches.filter((m) => m.kind === 'on_track').slice(0, 3).map((m) => ({ sourceId: m.id, text: m.concept }))
        : [],
    instruction:
      (yellowPlace
        ? yellowWhereToGoInstruction(
            'YELLOW (urgent):',
            yellowPlace,
            tierText.includes(' FLOOR, NOT CEILING') ? tierText.slice(tierText.indexOf(' FLOOR, NOT CEILING')) : ''
          )
        : tierText) +
      (conditions.some((c) => c.reassuringButNotExclusionary.length)
        ? ' A reassuring feature (pain when pressing on the chest wall, burning after meals) never closes the conversation on its own.'
        : '') +
      atHomeVoiceProbe(classification.tier, call),
  };
  return {
    result,
    cleared,
    decided: true,
    log: {
      text,
      outcome: outcomeFor(classification.tier),
      redFlagTier: classification.tier === 'UNCLEAR' ? null : classification.tier,
      redFlagMatches: matched.map((m) => ({ id: m.id, concept: m.concept, tier: m.tier })),
      sourceIds: classification.matches.map((m) => m.id),
      classifier: classification.classifier,
      symptomTrend: trend,
    },
  };
}

/**
 * The chest layer. Null = not a chest mention, or the chest-pain cohort's
 * "leave it to the bank" branch: the caller takes the normal path.
 */
async function runChestCheck(input: {
  config: ChestCheckConfig;
  text: string;
  args: Record<string, unknown>;
  classification: TierClassification;
  classifier: TierClassifier;
  bank: EdKnowledgeBank;
  conditions: KbCondition[];
  riskFactors: RiskFactorKey[];
  state: ChestCheckState;
  trend: AssessEdSymptomOutcome['log']['symptomTrend'];
  whereToGo?: WhereToGoConversation;
}): Promise<AssessEdSymptomOutcome | null> {
  const { config, text, classification, bank, conditions, state } = input;
  // A RED that survives removing the chest from their words is not a chest
  // question: it stands, unprobed (vomiting blood, "worst pain of my life").
  const scrubbed = await input.classifier.classify({
    text: scrubChestMentions(config, text),
    conditions,
    global: bank.global,
    riskFactors: input.riskFactors,
  });
  const nonChestRed = scrubbed.matches.some((m) => m.tier === 'RED' && !config.chestOnlyKbFlagIds.has(m.id));
  let decision = decideChestCheck({
    config,
    text,
    answers: parseChestCheckArgs(input.args),
    conditionIds: conditions.map((c) => c.id),
    nonChestRed,
    asked: state.asked,
  });
  if (decision.kind === 'not_chest' || decision.kind === 'defer') return null;
  // A check that will not finish ends in the safe tier.
  if (decision.kind === 'ask' && state.questionsAsked >= config.maxQuestionsPerCheck) {
    decision = { kind: 'red', rule: 'check_not_finished', why: config.why.notFinished };
  }

  const base = {
    source: 'ed_knowledge_bank' as const,
    modifiersApplied: classification.modifiersApplied,
    reassuranceEntries: [],
  };
  const log = (outcome: AssessOutcome, tier: string | null, id: string) => ({
    text,
    outcome,
    redFlagTier: tier,
    redFlagMatches: [{ id: `chest-check:${id}`, concept: 'Chest check', tier: tier ?? 'UNCLEAR' }],
    sourceIds: classification.matches.map((m) => m.id),
    classifier: config.version,
    symptomTrend: input.trend,
  });

  if (decision.kind === 'ask') {
    state.asked.add(decision.question);
    state.questionsAsked += 1;
    const question = config.questions[decision.question].en;
    return {
      result: {
        ...base,
        tier: 'UNCLEAR',
        matchedConcepts: [],
        assessmentQuestions: [question],
        instruction: `CHEST CHECK, question ${state.questionsAsked}: ask exactly this one question next, in your own warm words: "${question}" Then call assess_ed_symptom again with their words and the chest fields filled from what they actually said (leave out anything they have not told you). While the check is running, do not mention 9-1-1, the emergency room, or how serious it could be. If they sound unwell, have trouble talking, or describe a new danger sign, stop asking and call assess_ed_symptom again right away.`,
        chestCheck: { status: 'asking', next: decision.question },
      },
      cleared: false,
      decided: false,
      log: log('assessment_unclear', null, `ask:${decision.question}`),
    };
  }

  if (decision.kind === 'red') {
    return {
      result: {
        ...base,
        tier: 'RED',
        matchedConcepts: matchedConceptsOf(classification),
        assessmentQuestions: [],
        instruction: `CHEST CHECK: RED. First say why, in one plain sentence: "${decision.why}" Then: ${tierInstruction('RED', redConceptsFor(conditions, bank.global))}`,
        chestCheck: { status: 'decided', rule: decision.rule },
      },
      cleared: false,
      decided: true,
      log: log('assessment_red', 'RED', decision.rule),
    };
  }

  // ED_WHERE_TO_GO (WS-B): a chest sign on the patient's own list (the chest-pain
  // row, or chest pain on abdominal paperwork) takes that row's action. The
  // check's tier and the urgent page are unchanged.
  const chestPlace = whereToGoForYellow(input.whereToGo, conditions, { channel: 'voice', chestCheck: true }, text);
  if (chestPlace) {
    return {
      result: {
        ...base,
        tier: 'YELLOW',
        matchedConcepts: [],
        assessmentQuestions: [],
        instruction: yellowWhereToGoInstruction('CHEST CHECK: YELLOW (urgent). This is on their own warning list, so', chestPlace, ''),
        chestCheck: { status: 'decided', rule: decision.rule },
      },
      cleared: false,
      decided: true,
      log: log('assessment_yellow', 'YELLOW', decision.rule),
    };
  }

  return {
    result: {
      ...base,
      tier: 'YELLOW',
      matchedConcepts: [],
      assessmentQuestions: [],
      // Polish round (R1 final misc, ED_WHERE_TO_GO): the label names the place (CLINICAL_DECISIONS 9 keeps the action).
      instruction: `CHEST CHECK: YELLOW (${isEdWhereToGoEnabled() ? "urgent; their doctor's office today, not 9-1-1" : 'urgent, same day; not 9-1-1'}). First say why, in one plain sentence: "${decision.why}" Tell them to call their doctor's office today about it, and help them find the number if they need it (if your instructions include an after-hours note, follow it). Never say anyone will call or reach out to them. Then give this safety line in these exact words: "${config.yellowSafetyLine.en}" Never add "now" or "right away" to it, and never tell them they do not need 9-1-1. Call create_escalation with level "urgent" and promptType "ed-red-flag", with their answers in the reason. Then go back to the call.`,
      chestCheck: { status: 'decided', rule: decision.rule },
    },
    cleared: false,
    decided: true,
    log: log('assessment_yellow', 'YELLOW', decision.rule),
  };
}
