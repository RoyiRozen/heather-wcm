/**
 * Where to go (WS-B, ED_WHERE_TO_GO, on by default; `ED_WHERE_TO_GO=false` turns
 * it off). Plan: docs/ed-pilot-2026-10-16/PLAN.md 6.2. Pure core.
 */
export * from './types';
export {
  FALLBACK_ROW_IDS,
  WHERE_TO_GO_PATH,
  findColumnOverlaps,
  loadWhereToGoConfig,
  resetWhereToGoConfigCache,
  resolveWhereToGoRepoRoot,
  rowsFor,
  validateWhereToGoConfig,
  type WhereToGoValidation,
} from './config';
export { foldSymptom, keyMatches, anyKeyMatches, keysMatchText, paperLineMatches, stemWord } from './match';
export {
  isOfficeOpen,
  meetsTodayTier,
  resolveForConversation,
  resolveWhereToGo,
  whereToGoConditionIds,
  type TodayTier,
} from './resolve';
export {
  NUMBERS_RULE,
  NUMBERS_RULE_SMS,
  POISON_CONTROL_LINE,
  UNLISTED_NUMBER_REDACTION,
  UNLISTED_NUMBER_SAFE_TEXT,
  buildNumbersBlock,
  buildNumbersEntries,
  buildWhereToGoBlock,
  findUnlistedNumbers,
  formatSettingPhone,
  lineForResult,
  namesOverdose,
  phoneDigits,
  redactUnlistedNumbers,
  say911,
  signParts,
  textNamesUniversal911,
  whereToGoCoverage,
  type WhereToGoCoverage,
  type WhereToGoBlockInput,
} from './lines';
export { isEdWhereToGoEnabled } from '../ed-pilot/settings';
