/**
 * Tester workflow (/try): the case a tester picks (Dec 2, 2026). An ED case
 * key is `<condition>.<quality>`; a heart failure case key is `hf.<case>`
 * (Dec 16, 2026). apps/api/src/lib/tester/catalog.ts is the list; the page
 * reads it from GET /api/tester/config. Pure.
 */
import type { TesterCaseOptions, TesterProgram } from './types';

export function joinCaseKey(condition: string, quality: string): string {
  return `${condition}.${quality}`;
}

/** True for a heart failure case the options offer. */
export function isHfCaseKey(key: string | null | undefined, options: TesterCaseOptions): boolean {
  return (options.hfCases ?? []).some((entry) => entry.key === key);
}

/** The condition and quality of a key the options offer, or null. */
export function splitCaseKey(key: string | null | undefined, options: TesterCaseOptions): { condition: string; quality: string } | null {
  const [condition, quality] = String(key ?? '').split('.');
  const known = options.conditions.some((c) => c.key === condition) && options.qualities.some((q) => q.key === quality);
  return known ? { condition, quality } : null;
}

/** The picker's starting choice: the given key when offered, else the default case. */
export function initialCaseChoice(key: string | null | undefined, options: TesterCaseOptions): { condition: string; quality: string } {
  return (
    splitCaseKey(key, options) ??
    splitCaseKey(options.defaultCaseKey, options) ?? { condition: options.conditions[0]?.key ?? '', quality: options.qualities[0]?.key ?? '' }
  );
}

export interface CasePickerChoice {
  program: TesterProgram;
  condition: string;
  quality: string;
  hfCase: string;
}

/** The whole picker state for a key: ED keys keep their condition and quality, HF keys their case. */
export function initialPickerChoice(key: string | null | undefined, options: TesterCaseOptions): CasePickerChoice {
  const ed = initialCaseChoice(key, options);
  const hfCases = options.hfCases ?? [];
  const hf = isHfCaseKey(key, options);
  return { program: hf ? 'hf' : 'ed', ...ed, hfCase: hf ? String(key) : (hfCases[0]?.key ?? '') };
}

/** The case key a picker choice names. */
export function pickerCaseKey(choice: CasePickerChoice): string {
  return choice.program === 'hf' && choice.hfCase ? choice.hfCase : joinCaseKey(choice.condition, choice.quality);
}
