/**
 * ED active hours: the lookups (ED pilot program 2026-10-16, PLAN 6.6.1).
 * The rules are pure in ./hours.ts; this file only reads settings and rows.
 * Every function is ids-only in logs and never throws (a failed lookup uses
 * the default window and America/New_York, which keeps the hours on).
 *
 * Time zone, in order (CODE_MAP correction 15): caseContext `timeZone|timezone`
 * (the same fields patientTimeZone in apps/api ed-episode-loader.ts reads),
 * then the call rubric (`patient_call_rubrics.timezone`, the scheduler's
 * source), then America/New_York.
 */
import { createLogger } from '../../../common/src/logger';
import { systemSettingsRepository } from '../../../storage/src/repositories/system-settings-repository';
import { callRubricRepository } from '../../../storage/src/repositories/call-rubric-repository';
import { patientProtocolRepository } from '../../../storage/src/repositories/patient-protocol-repository';
import { formatSettingPhone } from '../where-to-go/lines';
import {
  ED_SAFETY_TEXT_PURPOSES,
  ED_SAFETY_TEXT_REPLY_WINDOW_MINUTES,
  edPatientTimeZoneFromCaseContext,
  isWithinEdActiveHours,
  parseEdActiveHours,
  pickEdTimeZone,
  type EdActiveHours,
} from './hours';

const logger = createLogger('ed-hours');

export interface EdHoursContext {
  timeZone: string;
  hours: EdActiveHours;
}

export async function resolveEdHoursContext(patient: {
  id: string;
  organizationId?: string | null;
  caseContext?: unknown;
}): Promise<EdHoursContext> {
  let rubricZone: string | null = null;
  const fromCase = edPatientTimeZoneFromCaseContext(patient.caseContext);
  if (!fromCase) {
    try {
      rubricZone = (await callRubricRepository.findByPatientId(patient.id))?.timezone ?? null;
    } catch (error) {
      logger.warn('ED hours: call rubric time zone lookup failed; using the default zone', {
        patientId: patient.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  let raw: string | null = null;
  if (patient.organizationId) {
    try {
      raw = await systemSettingsRepository.getEdActiveHoursRaw(patient.organizationId);
    } catch {
      raw = null;
    }
  }
  return { timeZone: pickEdTimeZone(fromCase, rubricZone), hours: parseEdActiveHours(raw) };
}

export async function isPatientWithinEdActiveHours(
  patient: { id: string; organizationId?: string | null; caseContext?: unknown },
  now: Date = new Date()
): Promise<{ within: boolean; context: EdHoursContext }> {
  const context = await resolveEdHoursContext(patient);
  return { within: isWithinEdActiveHours(now, context.timeZone, context.hours), context };
}

/**
 * The after-hours reply number (WS-B 6.2.3): the setting the admin writes
 * (`ed_after_hours_reply_number`, global), grouped the way it is said. Null when
 * unset, so L20 says "the number on your discharge papers". R1-10: this used to
 * read a per-org key nothing writes.
 */
export async function edAfterHoursReplyNumber(_organizationId?: string | null): Promise<string | null> {
  try {
    const value = await systemSettingsRepository.getEdAfterHoursReplyNumber();
    return value ? formatSettingPhone(value) : null;
  } catch {
    return null;
  }
}

function snapshotPurpose(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const purpose = (snapshot as { purpose?: unknown }).purpose;
  return typeof purpose === 'string' ? purpose.replace(/^manual_/, '') : null;
}

/**
 * Was a safety text (the post-emergency check, the symptom check's unresolved
 * text) sent to this patient in the last 60 minutes? Then a reply takes the
 * normal path even after hours. A failed lookup answers true (the normal path,
 * which is today's behavior), never false.
 */
export async function sentSafetyTextRecently(patientId: string, now: Date = new Date()): Promise<boolean> {
  try {
    const since = new Date(now.getTime() - ED_SAFETY_TEXT_REPLY_WINDOW_MINUTES * 60 * 1000);
    const rows = await patientProtocolRepository.findTouchpointsExecutedSinceForPatient(patientId, since);
    return rows.some((row) => {
      const purpose = snapshotPurpose(row.definitionSnapshot);
      return purpose !== null && ED_SAFETY_TEXT_PURPOSES.has(purpose);
    });
  } catch (error) {
    logger.warn('ED hours: recent safety text lookup failed; taking the normal path', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}
