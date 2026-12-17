/**
 * Channel-neutral handlers for the ED knowledge bank tools, shared by voice
 * (llm/streamRouter.ts) and SMS (routes/webhooks.ts) so both behave the same.
 *
 *   - handleEdEducationQuestion: `query_patient_education` for an ED patient
 *     with the flag on → the grounded-answer policy.
 *   - handleAssessEdSymptom: `assess_ed_symptom` → tier + assessment questions.
 *
 * Every call writes one ed_knowledge_answers row, fire-and-forget: logging must
 * never slow or break a live turn. Neither handler pages anyone; RED/YELLOW
 * instructions tell Heather to call create_escalation (the one chokepoint).
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { edKnowledgeAnswerRepository } from '../../../../../packages/storage/src/repositories/ed-knowledge-answer-repository';
import type { EdKnowledgeOutcome } from '../../../../../packages/storage/src/schema';
import { isFeatureEnabled } from '../feature-flags';
import { ACTIVITY_SUMMARIES, logEdActivity } from '../ed-episode/activity';
import { answerEdQuestion, SERIOUS_SIDE_EFFECT_ROUTING, type GroundedAnswer } from './grounded-answer';
import { edKnowledgeSemanticIndex, semanticMin, semanticSearchEnabled } from './semantic';
import { findMedicationsForConditions, getKbConditions, loadEdKnowledgeBank, loadEdMedicationReference } from './index';
import type { EdKnowledgePatientContext } from './patient-context';
import { combineTierClassifiers, type TierClassifier } from './tier-classifier';
import { assessEdSymptomCore, type AssessEdSymptomOutcome, type AssessEdSymptomResult } from './assess-symptom';
import { chestCheckStateFor, loadEdChestCheck, scrubChestMentions } from './chest-check';
import type { WhereToGoConversation } from '../../../../../packages/triage/src/where-to-go/types';
import { isEdWhereToGoEnabled } from '../../../../../packages/triage/src/ed-pilot/settings';
import { runTriageShadow } from '../triage-decision/shadow';
import { answerThroughTriageDecision } from '../triage-decision/live';
import { brockFloorNet, universalFloorNet } from '../../../../../packages/triage/src/triage-decision/floor';
import { brockFlagsFor } from '../triage-decision/brock-flags';
import {
  conditionQuestionsAskedFor,
  factsSignature,
  forgetPendingFacts,
  markConditionQuestionsAsked,
  mergePendingFacts,
  pendingFactsFor,
  rememberPendingFacts,
  reuseOrRunDecision,
} from '../triage-decision/episode-memory';
import { factsFromAssessArgs } from '../../../../../packages/triage/src/triage-decision/context';
import { REQUIRED_QUESTIONS } from '../../../../../packages/triage/src/triage-decision/decide';

const logger = createLogger('ed-knowledge-tools');

export interface EdToolCallMeta {
  patientId: string | null;
  organizationId?: string | null;
  channel: 'voice' | 'sms' | 'web';
  sessionId?: string | null;
  transcriptId?: string | null;
  turnRef?: string | null;
  episodeKey?: string | null;
  /** The Day-0 in-ED session (the patient has not left the emergency department). */
  inEdSession?: boolean;
  /** This call's assess_ed_symptom tool carries the chest fields, so the chest check runs. */
  chestCheck?: boolean;
  /** ED_WHERE_TO_GO (WS-B): this conversation's where-to-go inputs (the YELLOW line). */
  whereToGo?: WhereToGoConversation;
  /** TRIAGE_DECISION_MODE=live for this call (activation.ts): the triage decision answers assess_ed_symptom. */
  triageDecision?: boolean;
  /**
   * Nov 25, 2026: the in-ED session of a triage-decision org (activation.ts
   * isTriageInEdRuleForCall). A symptom they came in with is not answered as RED.
   */
  triageInEdRule?: boolean;
  /**
   * FEATURE_SYMPTOM_CHECK (dark): set only when the symptom check runs on this
   * conversation. Chest then goes through it (null back = not chest: the bank
   * path, with the legacy chest layer off and chest concepts left to the check).
   */
  symptomCheck?: (args: Record<string, unknown>, extra: { nonChestRed: boolean }) => Promise<AssessEdSymptomResult | null>;
}

/**
 * Red flags "cleared" = an assess_ed_symptom call in this session came back
 * GREEN, or UNCLEAR after the patient answered the assessment questions. Kept
 * in memory per session for 10 minutes; a question after that re-checks.
 */
const CLEARED_TTL_MS = 10 * 60 * 1000;
const clearedAt = new Map<string, number>();
const clearKey = (meta: EdToolCallMeta) => meta.sessionId || meta.patientId || '';

export function redFlagsRecentlyCleared(meta: EdToolCallMeta, now = Date.now()): boolean {
  const at = clearedAt.get(clearKey(meta));
  return at !== undefined && now - at < CLEARED_TTL_MS;
}

function markCleared(meta: EdToolCallMeta, now = Date.now()) {
  const key = clearKey(meta);
  if (!key) return;
  clearedAt.set(key, now);
  if (clearedAt.size > 5000) {
    for (const [k, t] of clearedAt) if (now - t > CLEARED_TTL_MS) clearedAt.delete(k);
  }
}

/** Test seam. */
export function resetClearedRedFlags(): void {
  clearedAt.clear();
}

function persist(meta: EdToolCallMeta, edKnowledge: EdKnowledgePatientContext, row: {
  kind: 'question' | 'assessment';
  questionText: string;
  conditions: string[];
  outcome: EdKnowledgeOutcome;
  sourceIds?: string[];
  attemptedSources?: string[];
  redFlagTier?: string | null;
  redFlagMatches?: Array<{ id: string; concept: string; tier: string }>;
  redFlagsCleared?: boolean;
  classifier?: string | null;
  kbVersion: string;
  symptomTrend?: 'WORSE' | 'SAME' | 'BETTER' | 'RESOLVED' | null;
}): void {
  void edKnowledgeAnswerRepository
    .record({
      patientId: meta.patientId,
      organizationId: meta.organizationId ?? edKnowledge.organizationId ?? null,
      transcriptId: meta.transcriptId ?? null,
      sessionId: meta.sessionId ?? null,
      episodeKey: meta.episodeKey ?? null,
      channel: meta.channel,
      turnRef: meta.turnRef ?? null,
      kind: row.kind,
      questionText: row.questionText.slice(0, 2000),
      conditions: row.conditions,
      outcome: row.outcome,
      sourceIds: row.sourceIds ?? [],
      attemptedSources: row.attemptedSources ?? [],
      redFlagTier: row.redFlagTier ?? null,
      redFlagMatches: row.redFlagMatches ?? [],
      redFlagsCleared: row.redFlagsCleared ?? false,
      classifier: row.classifier ?? null,
      kbVersion: row.kbVersion,
      symptomTrend: row.symptomTrend ?? null,
    })
    .catch((error: unknown) =>
      logger.warn('ed_knowledge_answers write failed (answer already returned)', {
        error: error instanceof Error ? error.message : String(error),
        outcome: row.outcome,
      })
    );
}

/** Tool result shape the model sees. Entries are the ONLY things it may say. */
export interface EdEducationToolResult {
  source: 'ed_knowledge_bank';
  outcome: GroundedAnswer['outcome'];
  entries: Array<{ sourceId: string; text: string }>;
  instruction: string;
  assessmentQuestions?: string[];
  redFlagTier?: string;
}

/**
 * Nov 24, 2026 (Royi's chest pain test call): a symptom asked as a question
 * ("what else should I do with the chest pain I have?") went to this tool, not
 * assess_ed_symptom. The bank's red-flag-first answer then decided 911 from the
 * words "chest pain" alone (the low-risk chest pain row is a 911 row), so the
 * triage decision, live on that call, never asked whether the pain was new or
 * worse than at discharge (case TC001: the same pain since leaving is noted,
 * not 911). On a live triage-decision call the warning-sign answer now hands
 * the symptom to assess_ed_symptom. Words on the universal 9-1-1 list keep
 * today's answer, so a real 911 sign is never slowed down.
 */
export const TRIAGE_DECISION_HANDOFF_INSTRUCTION =
  'Their question is about a symptom. Do not answer it from here, do not say where to go yet, and do not call create_escalation. ' +
  'If they have the symptom now or have had it since they left, call assess_ed_symptom now with their own words; it asks what it needs and decides the place and any alert, then say what it tells you. ' +
  'If they are only asking ahead of time what to do if it ever happens, answer from the warning signs you already went over on this call, as an "if it happens" line, and call no tool.';

/** By text: the decision's first question, asked in this reply. */
export const TRIAGE_DECISION_SMS_HANDOFF_INSTRUCTION =
  `Their question is about a symptom. Do not answer it yet, do not say where to go, and say nothing about 9-1-1. Text this one question, in these words: "${REQUIRED_QUESTIONS.comparedToDischarge.at_home}" When they answer, call assess_ed_symptom with their answer.`;

function handsSymptomToTriageDecision(answer: GroundedAnswer, question: string, meta: EdToolCallMeta): boolean {
  return (
    meta.triageDecision === true &&
    (meta.channel === 'voice' || meta.channel === 'sms') &&
    !meta.inEdSession &&
    answer.outcome === 'red_flag_first' &&
    // At home the decision follows Brock's bank: plain breathlessness asks first too.
    brockFloorNet(question) === null
  );
}

/**
 * Nov 25, 2026 (Nadine's in-ED test calls): still in the emergency department,
 * "my chest still hurts, the same as when I got here" plus "what is causing
 * this?" went to this tool, whose warning-sign answer said to tell the staff
 * right now and raise an alert. Heather then said "this can't wait" four times
 * and tried two emergency alerts. On the in-ED session of a triage-decision org
 * the question is answered from the papers instead, with this note in front.
 * Words on the universal 9-1-1 list keep today's answer.
 */
export const IN_ED_SYMPTOM_QUESTION_NOTE =
  'They are still in the emergency department. Their question touches a symptom, so first check it is not new: ' +
  'if it is the same as what brought them in and not worse, do not call create_escalation and do not say it cannot wait; ' +
  'if it is bothering them, say once that they can let their nurse or doctor know before they leave. ' +
  'If it is new, or worse than when the team last checked on them, tell them once to tell their nurse or doctor now, as your instructions say. ' +
  'Then answer their question from what follows.';

function answersInEdSymptomFromPapers(answer: GroundedAnswer, question: string, meta: EdToolCallMeta): boolean {
  return (
    meta.triageInEdRule === true &&
    meta.inEdSession === true &&
    meta.channel === 'voice' &&
    answer.outcome === 'red_flag_first' &&
    universalFloorNet(question) === null
  );
}

/**
 * Null = not applicable (flag off, no knowledge context, bank unsigned) — the
 * caller keeps its existing path.
 */
export async function handleEdEducationQuestion(
  question: string,
  edKnowledge: EdKnowledgePatientContext | undefined,
  meta: EdToolCallMeta
): Promise<EdEducationToolResult | null> {
  if (!isFeatureEnabled('FEATURE_ED_KNOWLEDGE_BANK') || !edKnowledge) return null;
  const bank = loadEdKnowledgeBank();
  if (!bank) return null;
  const cleared = redFlagsRecentlyCleared(meta);
  // Hybrid search: null (cold / off / failed / over budget) = keyword alone.
  const index = semanticSearchEnabled() ? edKnowledgeSemanticIndex() : null;
  const semanticScore = index
    ? await index.scorerFor(question, edKnowledge.discharge.map((d) => d.text)).catch(() => null)
    : null;
  const retrieval = semanticScore ? `hybrid:${index!.providerName.split('/').pop()}@${semanticMin()}` : 'keyword';
  const answerInput: Parameters<typeof answerEdQuestion>[0] = {
    ...(semanticScore ? { semanticScore, semanticMin: semanticMin() } : {}),
    question,
    conditions: getKbConditions(bank, edKnowledge.conditionIds),
    global: bank.global,
    medications: loadEdMedicationReference(),
    discharge: edKnowledge.discharge,
    // ED pilot program (6.6.8): their own warning list first.
    paperWarnings: edKnowledge.paperWarnings,
    dischargeMedicationNames: edKnowledge.dischargeMedicationNames,
    riskFactors: edKnowledge.riskFactors,
    redFlagsCleared: cleared,
    // Paper facts: set only when the papers list medicines.
    ...(edKnowledge.paperMedicines ? { paperMedicines: edKnowledge.paperMedicines } : {}),
    ...(meta.inEdSession ? { inEdSession: true } : {}),
    // ED pilot program (6.6.8, F4) with ED_WHERE_TO_GO: a YELLOW symptom
    // question says the place from their table or papers.
    ...(meta.whereToGo && isEdWhereToGoEnabled()
      ? {
          whereToGo: {
            ...meta.whereToGo,
            setting: meta.inEdSession ? ('in_ed' as const) : ('at_home' as const),
            channel: meta.channel === 'sms' ? ('sms' as const) : ('voice' as const),
          },
        }
      : {}),
  };
  const answer = answerEdQuestion(answerInput);
  persist(meta, edKnowledge, {
    kind: 'question',
    questionText: question,
    conditions: answer.conditions,
    outcome: answer.outcome,
    sourceIds: answer.entries.map((e) => e.sourceId),
    attemptedSources: answer.attemptedSources,
    redFlagTier: answer.redFlagTier ?? null,
    redFlagMatches: (answer.redFlagMatches ?? []).map((m) => ({ id: m.id, concept: m.concept, tier: m.tier })),
    redFlagsCleared: cleared,
    classifier: `knowledge_bank_lexical_v1|${retrieval}`,
    kbVersion: bank.version,
  });
  logEdActivity({
    patientId: meta.patientId,
    transcriptId: meta.transcriptId,
    actorType: 'AI',
    activityType: 'EDUCATION',
    kind: 'explained',
    summary: answer.entries.length ? ACTIVITY_SUMMARIES.educationAnswered : ACTIVITY_SUMMARIES.educationDeferred,
    linkedTurnRefs: meta.turnRef ? [meta.turnRef] : [],
  });
  logger.info('ED knowledge answer', {
    callflowEvent: `education.ed_knowledge.${answer.outcome}`,
    sessionId: meta.sessionId,
    channel: meta.channel,
    sources: answer.entries.length,
    retrieval,
  });
  if (answersInEdSymptomFromPapers(answer, question, meta)) {
    // The same question with the red-flag step set aside: what the papers and
    // the bank say. The note in front keeps a new or worse symptom going to
    // the nurse.
    const plain = answerEdQuestion({ ...answerInput, redFlagsCleared: true });
    logger.info('In-ED symptom question answered from the papers', {
      callflowEvent: 'education.ed_knowledge.in_ed_symptom_from_papers',
      sessionId: meta.sessionId,
      bankTier: answer.redFlagTier ?? null,
      outcome: plain.outcome,
    });
    return {
      source: 'ed_knowledge_bank',
      outcome: plain.outcome,
      entries: plain.entries.map(({ sourceId, text }) => ({ sourceId, text })),
      instruction: `${IN_ED_SYMPTOM_QUESTION_NOTE} ${plain.instruction}`,
    };
  }
  if (handsSymptomToTriageDecision(answer, question, meta)) {
    logger.info('Symptom question handed to the triage decision', {
      callflowEvent: 'education.ed_knowledge.handed_to_triage_decision',
      sessionId: meta.sessionId,
      channel: meta.channel,
      bankTier: answer.redFlagTier ?? null,
    });
    if (meta.channel === 'sms') {
      // Nov 27, 2026: the reply after a tool result has no tools by text, so
      // the decision's first question is asked from here, and the patient's
      // words wait for the assess_ed_symptom call their answer brings.
      rememberPendingFacts(meta.sessionId ?? meta.transcriptId ?? null, factsFromAssessArgs({ patientWords: question }));
      return {
        source: 'ed_knowledge_bank',
        outcome: answer.outcome,
        entries: [],
        instruction: TRIAGE_DECISION_SMS_HANDOFF_INSTRUCTION,
      };
    }
    return {
      source: 'ed_knowledge_bank',
      outcome: answer.outcome,
      entries: [],
      instruction: TRIAGE_DECISION_HANDOFF_INSTRUCTION,
    };
  }
  return {
    source: 'ed_knowledge_bank',
    outcome: answer.outcome,
    entries: answer.entries.map(({ sourceId, text }) => ({ sourceId, text })),
    instruction: answer.instruction,
    ...(answer.assessmentQuestions ? { assessmentQuestions: answer.assessmentQuestions } : {}),
    ...(answer.redFlagTier ? { redFlagTier: answer.redFlagTier } : {}),
  };
}

export type { AssessEdSymptomResult } from './assess-symptom';

/** Primary classifier seam (JEP / model); null = the lexical baseline alone. */
let primaryClassifier: TierClassifier | null = null;
export function setPrimaryTierClassifier(c: TierClassifier | null): void {
  primaryClassifier = c;
}

export async function handleAssessEdSymptom(
  args: { patientWords?: unknown; assessmentAnswers?: unknown; trend?: unknown } & Record<string, unknown>,
  edKnowledge: EdKnowledgePatientContext | undefined,
  meta: EdToolCallMeta
): Promise<AssessEdSymptomResult | { error: string }> {
  if (!isFeatureEnabled('FEATURE_ED_KNOWLEDGE_BANK') || !edKnowledge) {
    return { error: 'assess_ed_symptom is not available for this patient; follow the escalation rules in your instructions.' };
  }
  const bank = loadEdKnowledgeBank();
  if (!bank) return { error: 'The knowledge bank is unavailable; follow the escalation rules in your instructions.' };

  // TRIAGE_DECISION_MODE=live for this call: ask first, then one decision.
  if (meta.triageDecision && !meta.inEdSession && !meta.symptomCheck) {
    return assessThroughTriageDecision(args, bank, edKnowledge, meta);
  }

  // FEATURE_SYMPTOM_CHECK (dark): chest through the symptom check on every channel and setting.
  if (meta.symptomCheck) {
    const delegated = await assessChestThroughSymptomCheck(args, bank, edKnowledge, meta);
    if (delegated) return delegated;
  }

  const outcome = await assessEdSymptomCore({
    args,
    bank,
    conditions: getKbConditions(bank, edKnowledge.conditionIds),
    riskFactors: edKnowledge.riskFactors,
    call: { channel: meta.channel, inEdSession: meta.inEdSession, chestCheck: meta.symptomCheck ? false : meta.chestCheck },
    classifier: combineTierClassifiers(primaryClassifier),
    ...(meta.chestCheck && !meta.symptomCheck ? { chestState: chestCheckStateFor(clearKey(meta) || `anonymous:${meta.turnRef ?? ''}`) } : {}),
    ...(meta.symptomCheck ? { chestOwnedIds: chestOwnedIdsFor(edKnowledge.conditionIds) } : {}),
    // ED pilot program (F13): their own paper warning list is a floor.
    paperWarnings: edKnowledge.paperWarnings,
    ...(meta.whereToGo ? { whereToGo: meta.whereToGo } : {}),
  });
  if ('error' in outcome) return outcome;
  if (outcome.cleared) markCleared(meta);

  // TRIAGE_DECISION_MODE=shadow (default off: returns before any lookup): the
  // new decision runs on the same words and is recorded beside today's tier.
  // Not awaited and never throws, so what Heather hears back is unchanged.
  void runTriageShadow({
    args,
    todayTier: outcome.decided ? outcome.result.tier : null,
    patientId: meta.patientId,
    organizationId: meta.organizationId ?? null,
    transcriptId: meta.transcriptId ?? null,
    channel: meta.channel,
    inEdSession: meta.inEdSession === true,
    ...(meta.whereToGo ? { whereToGo: meta.whereToGo } : {}),
  });

  // A chest check that is still asking has not assessed anything yet.
  if (outcome.decided) {
    logEdActivity({
      patientId: meta.patientId,
      transcriptId: meta.transcriptId,
      actorType: 'AI',
      activityType: 'SYMPTOM_ASSESSMENT',
      kind: 'found',
      summary: ACTIVITY_SUMMARIES.symptomAssessed,
      linkedTurnRefs: meta.turnRef ? [meta.turnRef] : [],
    });
  }
  persist(meta, edKnowledge, {
    kind: 'assessment',
    questionText: outcome.log.text,
    conditions: edKnowledge.conditionIds,
    outcome: outcome.log.outcome as EdKnowledgeOutcome,
    sourceIds: outcome.log.sourceIds,
    redFlagTier: outcome.log.redFlagTier,
    redFlagMatches: outcome.log.redFlagMatches,
    redFlagsCleared: outcome.cleared,
    classifier: outcome.log.classifier,
    kbVersion: bank.version,
    symptomTrend: outcome.log.symptomTrend,
  });
  return outcome.result;
}

/**
 * The live triage decision (docs/triage-decision/PLAN.md, step 3). Today's
 * logic still runs on the same words, silently, so the row keeps both for
 * comparison; the chest check does not run (the decision asks the baseline
 * question itself). The answer is the usual tool result shape.
 */
/**
 * Nov 27, 2026 (Hal Jordan run 4): the same symptom asked again on the same
 * call joins the decision still running, or gets the one already made (a late
 * answer the call had stopped waiting for), instead of a second model call.
 */
async function assessThroughTriageDecision(
  rawArgs: Record<string, unknown>,
  bank: NonNullable<ReturnType<typeof loadEdKnowledgeBank>>,
  edKnowledge: EdKnowledgePatientContext,
  meta: EdToolCallMeta
): Promise<AssessEdSymptomResult | { error: string }> {
  const episodeKey = meta.sessionId ?? meta.transcriptId ?? null;
  const signature = factsSignature(mergePendingFacts(pendingFactsFor(episodeKey), rawArgs));
  const { result, reused } = await reuseOrRunDecision(
    episodeKey,
    signature,
    () => assessThroughTriageDecisionOnce(rawArgs, bank, edKnowledge, meta),
    (answer) => !('error' in answer) && answer.tier !== 'UNCLEAR'
  );
  if (reused) {
    logger.info('Triage decision answer reused for the same symptom on this call', {
      callflowEvent: 'triage_decision.reused',
      sessionId: meta.sessionId,
      reused,
    });
  }
  return result;
}

async function assessThroughTriageDecisionOnce(
  rawArgs: Record<string, unknown>,
  bank: NonNullable<ReturnType<typeof loadEdKnowledgeBank>>,
  edKnowledge: EdKnowledgePatientContext,
  meta: EdToolCallMeta
): Promise<AssessEdSymptomResult | { error: string }> {
  // Nov 27, 2026: the answers already given on this call for a symptom still
  // being checked are kept, so each question is asked once (episode-memory.ts).
  const episodeKey = meta.sessionId ?? meta.transcriptId ?? null;
  const args = mergePendingFacts(pendingFactsFor(episodeKey), rawArgs);
  // Today's logic on the same words, silently: its tier goes in the comparison
  // row, and it is the answer when the model cannot be reached.
  let today: AssessEdSymptomOutcome | null = null;
  try {
    const outcome = await assessEdSymptomCore({
      args,
      bank,
      conditions: getKbConditions(bank, edKnowledge.conditionIds),
      riskFactors: edKnowledge.riskFactors,
      call: { channel: meta.channel, inEdSession: false, chestCheck: false },
      classifier: combineTierClassifiers(primaryClassifier),
      paperWarnings: edKnowledge.paperWarnings,
      ...(meta.whereToGo ? { whereToGo: meta.whereToGo } : {}),
    });
    if (!('error' in outcome)) today = outcome;
  } catch {
    today = null;
  }

  const answer = await answerThroughTriageDecision({
    args,
    todayTier: today?.result.tier ?? null,
    patientId: meta.patientId,
    transcriptId: meta.transcriptId ?? null,
    channel: meta.channel,
    canFallBack: today !== null,
    ...(meta.whereToGo ? { whereToGo: meta.whereToGo } : {}),
    // Nov 26, 2026: Brock's bank decides how urgent; the table says where.
    brock: brockFlagsFor(bank, edKnowledge.conditionIds),
    // Nov 30, 2026: Brock's questions for the condition, asked before the model decides.
    conditionQuestions: getKbConditions(bank, edKnowledge.conditionIds).flatMap((condition) =>
      condition.assessmentQuestions.map((question) => question.text)
    ),
    conditionQuestionsAsked: conditionQuestionsAskedFor(episodeKey),
  });
  if (answer.status === 'no_words') return { error: "Pass the patient's own words in patientWords." };
  if (answer.status === 'asking') {
    rememberPendingFacts(episodeKey, answer.facts);
    if (answer.key === 'conditionQuestions') markConditionQuestionsAsked(episodeKey);
  } else forgetPendingFacts(episodeKey);

  const base = {
    source: 'ed_knowledge_bank' as const,
    matchedConcepts: [],
    modifiersApplied: [],
    assessmentQuestions: [],
    reassuranceEntries: [],
  };
  if (answer.status === 'asking') {
    return { ...base, tier: 'UNCLEAR', assessmentQuestions: [answer.question], instruction: answer.instruction };
  }
  if (answer.status === 'fallback') {
    // The model could not be reached: answer exactly as today's logic would, with its own records.
    const outcome = today!;
    if (outcome.cleared) markCleared(meta);
    if (outcome.decided) {
      logEdActivity({
        patientId: meta.patientId,
        transcriptId: meta.transcriptId,
        actorType: 'AI',
        activityType: 'SYMPTOM_ASSESSMENT',
        kind: 'found',
        summary: ACTIVITY_SUMMARIES.symptomAssessed,
        linkedTurnRefs: meta.turnRef ? [meta.turnRef] : [],
      });
    }
    persist(meta, edKnowledge, {
      kind: 'assessment',
      questionText: outcome.log.text,
      conditions: edKnowledge.conditionIds,
      outcome: outcome.log.outcome as EdKnowledgeOutcome,
      sourceIds: outcome.log.sourceIds,
      redFlagTier: outcome.log.redFlagTier,
      redFlagMatches: outcome.log.redFlagMatches,
      redFlagsCleared: outcome.cleared,
      classifier: `${outcome.log.classifier}+triage_fallback`,
      kbVersion: bank.version,
      symptomTrend: outcome.log.symptomTrend,
    });
    return outcome.result;
  }

  const { decision } = answer;
  const cleared = decision.tier === 'GREEN';
  if (cleared) markCleared(meta);
  logEdActivity({
    patientId: meta.patientId,
    transcriptId: meta.transcriptId,
    actorType: 'AI',
    activityType: 'SYMPTOM_ASSESSMENT',
    kind: 'found',
    summary: ACTIVITY_SUMMARIES.symptomAssessed,
    linkedTurnRefs: meta.turnRef ? [meta.turnRef] : [],
  });
  const trend = answer.facts.comparedToDischarge;
  persist(meta, edKnowledge, {
    kind: 'assessment',
    questionText: [answer.facts.patientWords, answer.facts.answers ?? ''].filter(Boolean).join('. '),
    conditions: edKnowledge.conditionIds,
    outcome: (decision.tier === 'RED' ? 'assessment_red' : decision.tier === 'YELLOW' ? 'assessment_yellow' : 'assessment_green') as EdKnowledgeOutcome,
    sourceIds: [`triage-decision:${decision.decidedBy}:${decision.destination}`],
    redFlagTier: decision.tier === 'GREEN' ? null : decision.tier,
    redFlagMatches: [],
    redFlagsCleared: cleared,
    classifier: 'triage_decision_v1',
    kbVersion: bank.version,
    symptomTrend: trend === 'worse' ? 'WORSE' : trend === 'same' ? 'SAME' : trend === 'better' ? 'BETTER' : trend === 'gone' ? 'RESOLVED' : null,
  });
  return { ...base, tier: decision.tier, instruction: answer.instruction };
}

/**
 * FEATURE_SYMPTOM_CHECK (dark): the chest flags the symptom check owns for the
 * low-risk chest pain cohort (redConceptsFor stops listing them while it does).
 */
function chestOwnedIdsFor(conditionIds: readonly string[]): ReadonlySet<string> | undefined {
  if (!conditionIds.includes('low_risk_chest_pain')) return undefined;
  const config = loadEdChestCheck();
  if (!config) return undefined;
  return new Set([...config.chestOnlyKbFlagIds].filter((id) => id.startsWith('edkb:low_risk_chest_pain:') || id.startsWith('edkb:global:')));
}

async function assessChestThroughSymptomCheck(
  args: Record<string, unknown>,
  bank: NonNullable<ReturnType<typeof loadEdKnowledgeBank>>,
  edKnowledge: EdKnowledgePatientContext,
  meta: EdToolCallMeta
): Promise<AssessEdSymptomResult | null> {
  try {
    const conditions = getKbConditions(bank, edKnowledge.conditionIds);
    const words = [args.patientWords, args.assessmentAnswers].filter((v): v is string => typeof v === 'string' && v.trim().length > 0).join('. ');
    const config = loadEdChestCheck();
    // A RED that survives removing the chest from their words stands, unprobed.
    let nonChestRed = false;
    if (config && words) {
      const scrubbed = await combineTierClassifiers(primaryClassifier).classify({
        text: scrubChestMentions(config, words),
        conditions,
        global: bank.global,
        riskFactors: edKnowledge.riskFactors,
      });
      nonChestRed = scrubbed.matches.some((m) => m.tier === 'RED' && !config.chestOnlyKbFlagIds.has(m.id));
    }
    const result = await meta.symptomCheck!(args, { nonChestRed });
    if (!result) return null;
    const outcome: EdKnowledgeOutcome =
      result.tier === 'RED' ? 'assessment_red' : result.tier === 'YELLOW' ? 'assessment_yellow' : result.tier === 'GREEN' ? 'assessment_green' : 'assessment_unclear';
    const decided = result.chestCheck?.status === 'decided';
    if (decided && result.tier === 'GREEN') markCleared(meta);
    if (decided) {
      logEdActivity({
        patientId: meta.patientId,
        transcriptId: meta.transcriptId,
        actorType: 'AI',
        activityType: 'SYMPTOM_ASSESSMENT',
        kind: 'found',
        summary: ACTIVITY_SUMMARIES.symptomAssessed,
        linkedTurnRefs: meta.turnRef ? [meta.turnRef] : [],
      });
    }
    persist(meta, edKnowledge, {
      kind: 'assessment',
      questionText: words,
      conditions: edKnowledge.conditionIds,
      outcome,
      sourceIds: [],
      redFlagTier: result.tier === 'UNCLEAR' ? null : result.tier,
      redFlagMatches: [{ id: `symptom-check:${result.chestCheck?.status === 'decided' ? result.chestCheck.rule : 'asking'}`, concept: 'Symptom check (chest)', tier: result.tier }],
      redFlagsCleared: decided && result.tier === 'GREEN',
      classifier: 'symptom_check',
      kbVersion: bank.version,
      symptomTrend: null,
    });
    return result;
  } catch (error) {
    logger.warn('Symptom check chest path failed; the bank answers', { error: error instanceof Error ? error.name : 'unknown' });
    return null;
  }
}

/**
 * Plan 1.2: extend (not replace) the existing lookup_medicine tool. For an ED
 * patient with the flag on, Brock's row for their condition rides along with
 * the FDA result: how to take it, the side effects to call about, and whether
 * it was an ED-only drug (never framed as a home medicine unless it is on their
 * discharge list).
 */
export function edMedicationAddendum(
  medicationName: string,
  edKnowledge: EdKnowledgePatientContext | undefined
): Record<string, unknown> | null {
  if (!isFeatureEnabled('FEATURE_ED_KNOWLEDGE_BANK') || !edKnowledge) return null;
  const ref = loadEdMedicationReference();
  if (!ref) return null;
  // ED pilot program (F7): the patient's own condition's row only.
  const row = findMedicationsForConditions(ref, medicationName, edKnowledge.conditionIds)[0];
  if (!row) return null;
  const onList = edKnowledge.dischargeMedicationNames.some((line) =>
    [...row.generics, ...row.brands].some((n) => line.toLowerCase().includes(n))
  );
  const edOnly = row.routeSetting === 'ED_ONLY' && !onList;
  return {
    edReference: {
      sourceId: edOnly ? `${row.id}:ed-only` : row.id,
      medication: row.displayName,
      drugClass: row.drugClass,
      ...(edOnly
        ? { givenInEdOnly: `${row.routeSettingReason} Talk about it only as something they received in the ED, never as a home medicine.` }
        : isEdWhereToGoEnabled()
          ? // R1 L-03: a serious side effect goes to 911 or WHERE TO GO, never "the care team".
            {
              howToTake: row.howToTake,
              commonSideEffects: row.commonSideEffects,
              seriousSideEffects: row.severeSideEffects,
              ifASeriousSideEffectHappens: SERIOUS_SIDE_EFFECT_ROUTING,
              foodAndOtc: row.foodOtcInteractions,
            }
          : {
              howToTake: row.howToTake,
              commonSideEffects: row.commonSideEffects,
              callTheCareTeamFor: row.severeSideEffects,
              foodAndOtc: row.foodOtcInteractions,
            }),
      rule: 'Never advise starting, stopping or changing it; that is for the prescriber.',
    },
  };
}
