/**
 * The real floor net: the where-to-go universal 9-1-1 list (hypothetical
 * clauses skipped, "confused about ..." and "a faint ache" excluded), read on
 * the patient's own words. Kept out of decide.ts so the rules stay free of the
 * config loader.
 */
import { loadWhereToGoConfig } from '../where-to-go/config';
import { universal911Sign } from '../symptom-check/universal-911';
import type { FloorNet } from './decide';
import type { TriageSign } from './types';

export const universalFloorNet: FloorNet = (text) => universal911Sign(text);

/**
 * The triage decision's floor (Nov 26, 2026): the same list, except that plain
 * breathlessness on its own asks first, as Brock's bank grades it (see
 * universal-911.ts). Used by the live decision, its alert guard at home and the
 * education hand-off; the speech net, texts' keyword listener and every other
 * caller keep universalFloorNet.
 */
export const brockFloorNet: FloorNet = (text) => universal911Sign(text, { breathlessNeedsMore: true });

/** The signed list as { id, text } for the model and the ceiling. Empty when the table cannot be read. */
export function universal911Signs(language: 'en' | 'es' = 'en'): TriageSign[] {
  const config = loadWhereToGoConfig();
  return (config?.universal911 ?? []).map((sign) => ({ id: sign.id, text: sign.text[language] ?? sign.text.en }));
}
