/**
 * The episode key for comprehension memory (FEATURE_ED_COMPREHENSION).
 *
 * "Episode" here is the patient's CURRENT protocol instance. That is the right
 * boundary because it is what a new ED visit creates: a second visit enrolls a
 * new `patient_protocols` row, so a `correct` recorded during the first visit
 * carries a different key and cannot suppress assessment in the second. Before
 * this, `getHistoryForPatient` keyed on `patientId` alone and did exactly that
 * -- while its own doc comment claimed to be scoped "in this protocol".
 *
 * ONE derivation, used by every writer and reader, so a row written under one
 * key can never be read under another. A missing key is NOT substituted with a
 * patient-wide fallback: an attempt that cannot be scoped is refused instead,
 * because a mis-scoped row is worse than a missing one -- it would silently
 * skip an assessment in a later episode.
 */
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { createLogger } from '../../../../packages/common/src/logger';

const logger = createLogger('comprehension-episode');

/** Stable prefix so a key is self-describing in the DB and the export. */
const EPISODE_KEY_PREFIX = 'protocol:';

export function episodeKeyForProtocol(protocolId: string): string {
  return `${EPISODE_KEY_PREFIX}${protocolId}`;
}

/**
 * Resolve the episode key for a patient, or null when none can be determined.
 *
 * Null is a real answer, not an error to paper over: with no active protocol
 * there is no episode to scope comprehension to, and the caller must refuse to
 * write rather than invent a scope.
 */
export async function resolveEpisodeKey(patientId: string): Promise<string | null> {
  if (!patientId) return null;
  try {
    const active = await patientProtocolRepository.findActiveByPatientId(patientId);
    if (active.length === 0) return null;
    // Deterministic when a patient somehow has more than one active protocol:
    // the oldest start date is the episode this contact belongs to, and
    // sorting means two callers never disagree about which one that is.
    const chosen = [...active].sort(
      (a, b) => new Date(a.startDate).getTime() - new Date(b.startDate).getTime()
    )[0];
    return episodeKeyForProtocol(chosen.id);
  } catch (error) {
    logger.warn('Failed to resolve the comprehension episode key', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
