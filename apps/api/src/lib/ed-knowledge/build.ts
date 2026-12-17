/**
 * Build the ED knowledge bank + medication reference from the committed source
 * text. Pure apart from the file reads the caller hands in, so the importer
 * script and the drift test produce the same bytes.
 */
import { createHash } from 'node:crypto';
import {
  DISCHARGE_FILE,
  MED_CLASSES_FILE,
  RED_FLAG_FILE,
  assembleConditions,
  parseDischargeInstructions,
  parseMedicationClasses,
  parseRedFlagGuide,
  parseReferences,
  type TierTable,
} from './parse-brock';
import { MEDICATION_FILE, parseMedicationCsv } from './parse-medications';
import type { EdKnowledgeBank, EdMedicationReference } from './types';

export const ED_KB_VERSION = 'ed-kb-2026-09-22';
export const ED_KB_REVIEWED_BY = 'Brock Daniels MD (author)';
export const TIER_TABLE_FILE = 'clinical/ed_red_flag_tiers.v1.json';

export interface EdKnowledgeSources {
  /** Keyed by path relative to knowledge/ed-discharge/source/. */
  files: Record<string, string>;
  tierTable: string;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function need(sources: EdKnowledgeSources, file: string): string {
  const text = sources.files[file];
  if (text === undefined) throw new Error(`ED knowledge source missing: ${file}`);
  return text;
}

export function buildEdKnowledge(sources: EdKnowledgeSources): {
  bank: EdKnowledgeBank;
  medications: EdMedicationReference;
} {
  const tiers = JSON.parse(sources.tierTable) as TierTable;
  const redFlagMd = need(sources, RED_FLAG_FILE);
  const dischargeMd = need(sources, DISCHARGE_FILE);
  const medClassesMd = need(sources, MED_CLASSES_FILE);
  const medCsv = need(sources, MEDICATION_FILE);

  const { conditions, global } = assembleConditions({
    version: ED_KB_VERSION,
    reviewedBy: ED_KB_REVIEWED_BY,
    redFlag: parseRedFlagGuide(redFlagMd, tiers),
    discharge: parseDischargeInstructions(dischargeMd),
    medClasses: parseMedicationClasses(medClassesMd),
  });

  const provenance = (files: string[]) => [
    ...files.map((file) => ({ file, sha256: sha256(need(sources, file)) })),
    { file: TIER_TABLE_FILE, sha256: sha256(sources.tierTable) },
  ];

  const bank: EdKnowledgeBank = {
    schema: 'ed_knowledge_bank',
    version: ED_KB_VERSION,
    generatedFrom: provenance([RED_FLAG_FILE, DISCHARGE_FILE, MED_CLASSES_FILE]),
    reviewedBy: ED_KB_REVIEWED_BY,
    edClinicianReview: 'pending',
    conditions,
    global,
    references: [
      ...parseReferences(redFlagMd, RED_FLAG_FILE),
      ...parseReferences(dischargeMd, DISCHARGE_FILE),
      ...parseReferences(medClassesMd, MED_CLASSES_FILE),
    ],
  };

  const medications: EdMedicationReference = {
    schema: 'ed_medication_reference',
    version: ED_KB_VERSION,
    generatedFrom: [{ file: MEDICATION_FILE, sha256: sha256(medCsv) }],
    reviewedBy: ED_KB_REVIEWED_BY,
    edClinicianReview: 'pending',
    medications: parseMedicationCsv(medCsv),
  };

  return { bank, medications };
}

export const ED_KB_SOURCE_FILES = [RED_FLAG_FILE, DISCHARGE_FILE, MED_CLASSES_FILE, MEDICATION_FILE];

/** Stable serialization: 2-space JSON + trailing newline. */
export function serialize(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
