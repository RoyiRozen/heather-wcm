/**
 * The IRB comprehension instrument (clinical/ed_study_assessment_instrument.v1.json),
 * loaded with validation and a dist-safe repo root (the same rule as
 * resolveEdKnowledgeRepoRoot). The words are verbatim from the Survey
 * Instruments Appendix v4 (the instrument's dashes rendered as commas); this
 * loader never rewrites them. Null when the file is missing or malformed: the
 * study block then never renders (the switch alone is not enough).
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { StudyDomain, StudyInstrument } from './types';
import { createLogger } from '../../../../../packages/common/src/logger';

const logger = createLogger('study-assessment');

export function resolveStudyAssessmentRepoRoot(dir: string, exists: (path: string) => boolean = existsSync): string {
  const fromSource = resolve(dir, '../../../../..');
  if (exists(resolve(fromSource, 'clinical/ed_study_assessment_instrument.v1.json'))) return fromSource;
  return resolve(fromSource, '..');
}

export const STUDY_INSTRUMENT_PATH = resolve(
  resolveStudyAssessmentRepoRoot(__dirname),
  'clinical/ed_study_assessment_instrument.v1.json'
);

const DOMAINS: readonly StudyDomain[] = [1, 2, 3, 4, 5];

/** Throws on any shape problem; the caller decides what a failure means. */
export function validateStudyInstrument(raw: unknown): StudyInstrument {
  const inst = raw as StudyInstrument;
  const isText = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
  if (!inst || inst.schema !== 'ed_study_assessment_instrument' || inst.version !== 1) throw new Error('study instrument: wrong schema');
  if (inst.language !== 'en') throw new Error('study instrument: English only');
  for (const key of ['instructions', 'confidencePreface', 'openPreface'] as const) {
    if (!isText(inst[key])) throw new Error(`study instrument: ${key} missing`);
  }
  for (const list of [inst.confidenceItems, inst.openItems]) {
    if (!Array.isArray(list) || list.length !== 5) throw new Error('study instrument: five items per part');
    list.forEach((item, i) => {
      if (item.domain !== DOMAINS[i] || !isText(item.text) || !isText(item.label)) throw new Error('study instrument: item out of order');
    });
  }
  if (!Array.isArray(inst.scale) || inst.scale.length !== 6) throw new Error('study instrument: scale must have 1 to 5 and N/A');
  for (const text of [inst.instructions, inst.confidencePreface, inst.openPreface, ...inst.confidenceItems.map((i) => i.text), ...inst.openItems.map((i) => i.text)]) {
    if (/[–—]/.test(text)) throw new Error('study instrument: dashes must be rendered as commas');
  }
  return inst;
}

let cached: StudyInstrument | null | undefined;

export function loadStudyInstrument(options: { path?: string; raw?: unknown } = {}): StudyInstrument | null {
  if (options.raw !== undefined) {
    try {
      return validateStudyInstrument(options.raw);
    } catch {
      return null;
    }
  }
  if (cached !== undefined && !options.path) return cached;
  let loaded: StudyInstrument | null = null;
  try {
    loaded = validateStudyInstrument(JSON.parse(readFileSync(options.path ?? STUDY_INSTRUMENT_PATH, 'utf8')));
  } catch (error) {
    loaded = null;
    // R2 P2-15: never silent. Once per process (the result is cached); the
    // reason only, never the file's text.
    logger.error('Study assessment instrument not loaded; the study block will not render', undefined, {
      callflowEvent: 'study_assessment.instrument_load_failed',
      reason: error instanceof SyntaxError ? 'invalid_json' : error instanceof Error && /study instrument:/.test(error.message) ? 'invalid_shape' : 'unreadable',
    });
  }
  if (!options.path) cached = loaded;
  return loaded;
}
