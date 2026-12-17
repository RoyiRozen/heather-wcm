/**
 * Paper facts (PAPER_FACTS, on by default): the public names of the pure core.
 * Side effects (the model call, the case-context reader) live in
 * apps/api/src/lib/paper-facts/.
 */
export * from './types';
export { isPaperFactsEnabled } from './settings';
export { PAPER_FACTS_SYSTEM_PROMPT, parsePaperFactsReply } from './prompt';
export { verifyPaperFacts } from './verify';
export type { VerifyPaperFactsOptions } from './verify';
export { applyEditsToPaperFacts } from './edits';
export type { PaperFactsEdits } from './edits';
export { buildPaperFactsBlock } from './render';
export type { PaperFactsBlockInput } from './render';
export {
  medicineNameKey,
  canonicalMedicineKey,
  findPaperMedicine,
  withPapersFirst,
  PAPERS_GUIDANCE_PREFIX,
  FROM_YOUR_PAPERS_GUIDANCE,
  KEEP_TAKING_FROM_YOUR_PAPERS_GUIDANCE,
  MEDICINE_UNIT_WORDS,
} from './lookup';
export type { FromYourPapers, LookupMedicineResultLike } from './lookup';
