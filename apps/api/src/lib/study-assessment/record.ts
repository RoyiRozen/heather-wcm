/**
 * The ONE writer of `study_assessment_items` (WS-C, PLAN 6.3.4; ONE_WRITER_RULES
 * in scripts/__tests__/demo-dial-guard-coverage.test.ts). The live voice router
 * calls it for `record_study_assessment_item` on the in-ED session of a study
 * participant while ED_STUDY_ASSESSMENT is on.
 *
 * Validates synchronously, acknowledges at once and writes in the background
 * (a lost row costs the study one data point; a thrown error would cost the
 * patient the call). The patient's words are stored verbatim and never logged.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { studyAssessmentRepository } from '../../../../../packages/storage/src/repositories/study-assessment-repository';
import { isEdStudyAssessmentEnabled } from '../../../../../packages/triage/src/ed-pilot/settings';
import type { RecordStudyAssessmentItemArgs, StudyDomain, StudyItemKind, StudyLikert, StudyTimepoint } from './types';
import { STUDY_PROTOCOL_ID } from './types';
import { loadStudyInstrument } from './instrument';

const logger = createLogger('study-assessment');

const MAX_WORDS = 2000;

export interface StudyAssessmentWriteDeps {
  upsertItem?: typeof studyAssessmentRepository.upsertItem;
  /** The patient's organization when the caller does not know it (the export is org-scoped). */
  findOrganizationId?: (patientId: string) => Promise<string | null>;
}

async function defaultFindOrganizationId(patientId: string): Promise<string | null> {
  const { patientRepository } = await import('../../../../../packages/storage/src/repositories/patient-repository');
  const patient = await patientRepository.findById(patientId);
  return (patient as { organizationId?: string | null } | null | undefined)?.organizationId ?? null;
}

export type ParsedStudyItem = Omit<RecordStudyAssessmentItemArgs, 'likert'> & { likert: StudyLikert | null };

/** Parse and validate the tool arguments. Pure. */
export function parseStudyAssessmentArgs(raw: unknown): ParsedStudyItem | { error: string } {
  let args: Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      args = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return { error: 'invalid_json' };
    }
  } else if (raw && typeof raw === 'object') {
    args = raw as Record<string, unknown>;
  } else {
    return { error: 'invalid_arguments' };
  }
  const timepoint = args.timepoint;
  if (timepoint !== 'pre' && timepoint !== 'post') return { error: 'timepoint must be pre or post' };
  const domain = typeof args.domain === 'string' ? Number(args.domain) : args.domain;
  if (domain !== 1 && domain !== 2 && domain !== 3 && domain !== 4 && domain !== 5) return { error: 'domain must be 1 to 5' };
  const kind = args.kind;
  if (kind !== 'likert' && kind !== 'open') return { error: 'kind must be likert or open' };
  const words = typeof args.words === 'string' ? args.words.trim().slice(0, MAX_WORDS) : '';
  let likert: StudyLikert | null = null;
  if (kind === 'likert') {
    const v = typeof args.likert === 'string' && args.likert.trim().toLowerCase() !== 'na' ? Number(args.likert) : args.likert;
    if (v === 'na' || (typeof v === 'string' && v.trim().toLowerCase() === 'na')) likert = 'na';
    else if (v === 1 || v === 2 || v === 3 || v === 4 || v === 5) likert = v;
    else return { error: 'likert must be 1 to 5 or "na" for a confidence item' };
  }
  if (kind === 'open' && !words) return { error: 'words are required for an open item (their answer, verbatim)' };
  return { timepoint: timepoint as StudyTimepoint, domain: domain as StudyDomain, kind: kind as StudyItemKind, likert, words };
}

/** What Heather does next, by where this item sits in its block. */
function nextStepMessage(item: ParsedStudyItem): string {
  const last = item.kind === 'open' && item.domain === 5;
  if (last && item.timepoint === 'pre') {
    return 'Recorded. That was the last study question before the teaching: thank them, then teach by topic, shaped by their answers, as the plan says.';
  }
  if (last && item.timepoint === 'post') {
    return 'Recorded. That was the last study question: thank them, give one plain correction only if an answer was unsafe, then go to the close.';
  }
  return 'Recorded. Say a short "Thank you" and ask the next study question, word for word.';
}

/**
 * Record one answer. Returns the tool result Heather reads: never a teaching
 * cue, only "recorded, next question".
 */
export function startRecordStudyAssessmentItem(
  input: {
    patientId: string;
    organizationId?: string | null;
    transcriptId?: string | null;
    sessionId: string;
    args: unknown;
  },
  deps: StudyAssessmentWriteDeps = {}
): Record<string, unknown> {
  if (!isEdStudyAssessmentEnabled()) return { error: 'not_available', message: 'The study questions are not on for this call.' };
  if (!input.patientId) return { error: 'Missing patientId for the study item' };
  const parsed = parseStudyAssessmentArgs(input.args);
  if ('error' in parsed) return { status: 'error', error: parsed.error };
  const instrument = loadStudyInstrument();
  const upsert = deps.upsertItem ?? ((row: Parameters<typeof studyAssessmentRepository.upsertItem>[0]) => studyAssessmentRepository.upsertItem(row));
  const sessionKey = (input.transcriptId ?? input.sessionId).slice(0, 120);
  const findOrganizationId = deps.findOrganizationId ?? defaultFindOrganizationId;
  void Promise.resolve()
    .then(async () => {
      const organizationId =
        input.organizationId !== undefined ? input.organizationId : await findOrganizationId(input.patientId).catch(() => null);
      return upsert({
        patientId: input.patientId,
        organizationId,
        transcriptId: input.transcriptId ?? null,
        sessionKey,
        protocol: STUDY_PROTOCOL_ID,
        timepoint: parsed.timepoint,
        domain: parsed.domain,
        kind: parsed.kind,
        likert: typeof parsed.likert === 'number' ? parsed.likert : null,
        likertNa: parsed.likert === 'na',
        words: parsed.words || null,
        instrumentVersion: instrument?.instrumentVersion ?? '4.0',
      });
    })
    .catch((error) => {
      logger.error('Study assessment item not saved', error, {
        callflowEvent: 'study_assessment.item_failed',
        patientId: input.patientId,
        timepoint: parsed.timepoint,
        domain: parsed.domain,
        kind: parsed.kind,
      });
    });
  return {
    status: 'success',
    recorded: true,
    timepoint: parsed.timepoint,
    domain: parsed.domain,
    kind: parsed.kind,
    persistence: 'async',
    message: nextStepMessage(parsed),
    speakToPatient: 'Do not read this back, and do not teach or comment on their answer inside the study block.',
  };
}
