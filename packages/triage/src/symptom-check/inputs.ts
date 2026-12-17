/**
 * Assemble one decision's inputs from what the callers know: the patient's
 * words in this check, the floor hit, the knowledge-bank facts, the papers'
 * warning signs and the risk context. Pure.
 */
import { affirmedLegacy, isLowRiskChestCohort } from './chest-legacy';
import { prefillFromWords, wordFeatures } from './decide';
import type { FloorHit } from './detect';
import type { RiskContext } from './risk-context';
import { affirmedIn } from './text';
import type { AnswerValue, Answers, SymptomCheckConfig, SymptomFamily, SymptomLane } from './types';

export interface CheckFacts {
  family: SymptomFamily;
  lane: SymptomLane;
  /** Every patient word of this check (opening words plus later turns). */
  words: string;
  /** A floor sign of this family (or today's nets) in the patient's words. */
  floor?: FloorHit | null;
  /** The knowledge bank found a RED that survives removing the chest words. */
  nonChestRed?: boolean;
  /** Another family's check decided RED, or its floor fired, in this episode. */
  otherFamilyRed?: boolean;
  /** The patient's ED knowledge-bank conditions. */
  conditionIds?: readonly string[];
  /** Their own discharge warning signs ("their list"). */
  warningSigns?: readonly string[];
  /** STEP 3; unknown counts as high-risk. */
  risk?: RiskContext | null;
  /** Families mentioned in this turn or open on this patient. */
  mentionedFamilies?: readonly SymptomFamily[];
}

/** The decision's features: caller facts plus the family's word features. */
export function buildDecisionFeatures(config: SymptomCheckConfig, facts: CheckFacts): Record<string, boolean> {
  const family = config.families[facts.family];
  const chest = config.legacyChest;
  const isChest = facts.family === 'chest';
  const papersListChestPain =
    isChest && (facts.warningSigns ?? []).some((line) => affirmedIn(line, config.families.chest.mention));
  return {
    ...wordFeatures(family, facts.words),
    floorSign: Boolean(facts.floor),
    nonChestRed: facts.nonChestRed === true,
    otherFamilyRed: facts.otherFamilyRed === true,
    lowRiskCohort: isChest && facts.lane === 'ed' && isLowRiskChestCohort(chest, facts.conditionIds ?? []),
    papersBlockChestGreen: papersListChestPain && !config.settings.greenWhenPapersListChestPain,
    qualityBlocksYellow: isChest && chest.qualityWordsBlockYellow && affirmedLegacy(facts.words, chest.pressureQuality),
    highRisk: facts.risk ? facts.risk.highRisk : true,
    chestMentioned: facts.family !== 'chest' && (facts.mentionedFamilies ?? []).includes('chest'),
    breathingMentioned: facts.family !== 'breathing' && (facts.mentionedFamilies ?? []).includes('breathing'),
  };
}

/** Stored answers win over what the words prefill (a later "no" the check asked beats an earlier "still"). */
export function answersWithPrefill(config: SymptomCheckConfig, family: SymptomFamily, words: string, stored: Answers): Record<string, AnswerValue> {
  return { ...prefillFromWords(config.families[family], words), ...stored };
}
