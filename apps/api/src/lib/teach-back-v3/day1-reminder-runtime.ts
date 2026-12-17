/**
 * Teach-back v3, the Day 1 text's one reminder line for ONE patient (WS-C,
 * D13, 3.1). The protocol executor calls this when it sends the Day 1 ED text
 * and appends the line through WS-F's composer (`composeEdDay1Text`,
 * `extraLines`). Switch first (ED_TEACHBACK_ONE_PASS), ED records only, never
 * throws: null = the text goes out without a reminder.
 *
 * Reads: the per-item teach-back history and the episode's topic attempts (the
 * same sources the Day 2 reinforcement reads), the keyed module's topics, and
 * WHERE TO GO's one action for the patient's row (ED_WHERE_TO_GO on). Logs ids
 * and fixed codes only.
 */
import { createLogger } from '../../../../../packages/common/src/logger';
import { teachBackRepository } from '../../../../../packages/storage/src/repositories/teach-back-repository';
import { teachBackAttemptRepository } from '../../../../../packages/storage/src/repositories/teach-back-attempt-repository';
import {
  isEdTeachbackOnePassEnabled,
  isEdWhereToGoEnabled,
} from '../../../../../packages/triage/src/ed-pilot/settings';
import { loadWhereToGoConfig, rowsFor, whereToGoConditionIds } from '../../../../../packages/triage/src/where-to-go';
import { getEdDiagnosisModule, isEdDiagnosisKey, teachBackTopicsOfModule } from '../ed-diagnosis-modules';
import { isEdPatientRecord } from '../ed-discharge-context';
import { resolveEpisodeKey } from '../comprehension-episode';
import { isTeachBackTopic, isTopicScore, type TeachBackTopic, type TopicAttempt } from '../teach-back-v2/topics';
import { teachBackV3TopicStates } from './gaps';
import { buildDay1ReminderLine, selectDay1ReminderTopic } from './day1-reminder';

const logger = createLogger('teach-back-v3-day1');

export interface Day1ReminderPatient {
  id: string;
  edDiagnosis?: string | null;
  conditionRoute?: string | null;
  language?: string | null;
}

export interface Day1ReminderDeps {
  getHistory?: (patientId: string) => Promise<Record<string, string | undefined>>;
  getAttempts?: (patientId: string) => Promise<TopicAttempt[]>;
}

async function loadAttempts(patientId: string): Promise<TopicAttempt[]> {
  const episodeKey = await resolveEpisodeKey(patientId).catch(() => null);
  if (!episodeKey) return [];
  const rows = await teachBackAttemptRepository.listTopicAttemptsForEpisode(patientId, episodeKey).catch(() => []);
  return rows
    .filter((a) => isTeachBackTopic(a.topic))
    .map((a) => ({
      id: a.id,
      topic: a.topic as TeachBackTopic,
      stage: a.stage,
      score: isTopicScore(a.score) ? a.score : null,
      clinicianScore: isTopicScore(a.clinicianScore) ? a.clinicianScore : null,
      createdAt: a.createdAt,
    }));
}

/** WHERE TO GO's one action for the patient's keyed row, when the switch is on and the table loads. */
function whereToGoActionFor(edDiagnosis: string | null | undefined, language: 'en' | 'es'): string | null {
  if (!isEdWhereToGoEnabled()) return null;
  const config = loadWhereToGoConfig();
  if (!config) return null;
  const ids = whereToGoConditionIds({ edDiagnosis: edDiagnosis ?? null });
  const row = rowsFor(config, ids.teaching)[0];
  if (!row) return null;
  return language === 'es' ? row.er.action.es : row.er.action.en;
}

export async function buildEdDay1ReminderLineForPatient(
  patient: Day1ReminderPatient,
  deps: Day1ReminderDeps = {}
): Promise<string | null> {
  if (!isEdTeachbackOnePassEnabled() || !isEdPatientRecord(patient)) return null;
  try {
    const language = patient.language === 'es' ? 'es' : 'en';
    const [history, attempts] = await Promise.all([
      (deps.getHistory ?? ((id: string) => teachBackRepository.getHistoryForPatient(id)))(patient.id).catch(() => ({})),
      (deps.getAttempts ?? loadAttempts)(patient.id).catch(() => []),
    ]);
    // Every ED patient has warning signs; the required medicine only when the
    // keyed module teaches one.
    const moduleTopics = isEdDiagnosisKey(patient.edDiagnosis)
      ? teachBackTopicsOfModule(getEdDiagnosisModule(patient.edDiagnosis))
      : [];
    const available = [...new Set<TeachBackTopic>(['RETURN_PRECAUTIONS', ...moduleTopics])];
    const states = teachBackV3TopicStates({
      attempts: Array.isArray(attempts) ? attempts : [],
      history: (history && !Array.isArray(history) ? history : {}) as Record<string, never>,
    });
    const topic = selectDay1ReminderTopic({ available, states });
    const line = buildDay1ReminderLine({
      topic,
      language,
      whereToGoAction: topic === 'RETURN_PRECAUTIONS' ? whereToGoActionFor(patient.edDiagnosis, language) : null,
    });
    logger.info('Day 1 teach-back reminder chosen', {
      callflowEvent: 'ed_teachback.day1_reminder',
      patientId: patient.id,
      topic: topic ?? 'none',
      added: Boolean(line),
    });
    return line;
  } catch (error) {
    logger.warn('Day 1 teach-back reminder unavailable (the text still goes out)', {
      patientId: patient.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
