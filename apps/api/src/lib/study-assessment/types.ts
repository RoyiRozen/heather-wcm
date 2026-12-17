/**
 * The study assessment (WS-C 6.3.4, ED_STUDY_ASSESSMENT, OFF by default until O1):
 * the IRB v5 10-item comprehension block, delivered by Heather before any teaching
 * (pre) and right after the teach-back (post), for WCM ED study participants only,
 * English only. Contract written by the program lead in Wave 0.
 *
 * The instrument text is data: clinical/ed_study_assessment_instrument.v1.json
 * (verbatim from the Survey Instruments Appendix v4, Appendix C; the instrument's
 * dashes rendered as commas per the house rule; words unchanged).
 *
 * Storage: table `study_assessment_items` (migration 0120). ONE writer:
 * apps/api/src/lib/study-assessment/record.ts (WS-C) through
 * `studyAssessmentRepository.upsertItem`; registered in ONE_WRITER_RULES.
 */

export const STUDY_PROTOCOL_ID = 'wcm-ed-heather-2026' as const;

/** `caseContext.study` for a participant (set by the enrollment checkbox, default checked for WCM ED). */
export interface CaseContextStudy {
  protocol: typeof STUDY_PROTOCOL_ID;
  participant: boolean;
}

export type StudyTimepoint = 'pre' | 'post';
export type StudyDomain = 1 | 2 | 3 | 4 | 5;
export type StudyItemKind = 'likert' | 'open';
export type StudyLikert = 1 | 2 | 3 | 4 | 5 | 'na';

/** `record_study_assessment_item` arguments. `words` is the patient's answer, verbatim. */
export interface RecordStudyAssessmentItemArgs {
  timepoint: StudyTimepoint;
  domain: StudyDomain;
  kind: StudyItemKind;
  /** Required when kind is `likert`. */
  likert?: StudyLikert;
  words: string;
}

/**
 * Tool schema (OpenAI function format, like the other ED tools). Registered only on
 * the in-ED session for a participant while ED_STUDY_ASSESSMENT is on; never added
 * to `getPatientFacingAITools()`, so every pinned tool hash stays unchanged when off.
 */
export const RECORD_STUDY_ASSESSMENT_ITEM_TOOL = {
  type: 'function' as const,
  name: 'record_study_assessment_item',
  description:
    'Study block only. Record ONE answer to ONE study question, right after the patient answers it. ' +
    'Ask the questions word for word, one per turn, in order. Do not teach, correct or comment inside the block. ' +
    'For a confidence question, record the number they chose (1 to 5) or "na". For an open question, record their words exactly.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      timepoint: { type: 'string', enum: ['pre', 'post'] },
      domain: { type: 'integer', enum: [1, 2, 3, 4, 5], description: '1 diagnosis, 2 ED evaluation, 3 home care, 4 follow-up, 5 warning signs.' },
      kind: { type: 'string', enum: ['likert', 'open'] },
      likert: { type: ['integer', 'string'], enum: [1, 2, 3, 4, 5, 'na'] },
      words: { type: 'string', description: "The patient's answer, verbatim, from this call only." },
    },
    required: ['timepoint', 'domain', 'kind', 'words'],
  },
} as const;

/** The instrument file shape. */
export interface StudyInstrument {
  schema: 'ed_study_assessment_instrument';
  version: 1;
  source: string;
  instrumentVersion: string;
  language: 'en';
  instructions: string;
  confidencePreface: string;
  scale: Array<{ value: StudyLikert; label: string }>;
  confidenceItems: Array<{ domain: StudyDomain; label: string; text: string }>;
  openPreface: string;
  openItems: Array<{ domain: StudyDomain; label: string; text: string }>;
}

/** Export row for study staff (CSV by participant id, timepoint and domain; no names or numbers). */
export interface StudyAssessmentExportRow {
  participantId: string;
  timepoint: StudyTimepoint;
  domain: StudyDomain;
  kind: StudyItemKind;
  likert: StudyLikert | '';
  words: string;
  recordedAt: string;
}
