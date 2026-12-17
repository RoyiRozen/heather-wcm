/**
 * Loads rows for the Heather Activity Report through repositories and hands
 * them to the pure assembly in heather-activity.ts. Both the dashboard routes
 * and the weekly evidence e-mail read from here, so they can never disagree.
 */

import { callRecordRepository } from '../../../../packages/storage/src/repositories/call-record-repository';
import { patientCallSummaryRepository } from '../../../../packages/storage/src/repositories/patient-call-summary-repository';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { pendingItemRepository } from '../../../../packages/storage/src/repositories/pending-item-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { systemSettingsRepository } from '../../../../packages/storage/src/repositories/system-settings-repository';
import { loadLauraUnits } from '../metrics/laura-units-loader';
import {
  assemblePatientTimeline,
  assembleWeeklyRollup,
  initialsOf,
  type PatientActivityTimeline,
  type WeeklyRollup,
} from './heather-activity';

export async function loadPatientActivityTimeline(params: {
  patientId: string;
  start: Date;
  end: Date;
}): Promise<PatientActivityTimeline> {
  const [calls, callSummaries, escalations, pendingItems] = await Promise.all([
    callRecordRepository.findByPatientIdInPeriod(params.patientId, params.start, params.end),
    patientCallSummaryRepository.listByPatientIdInPeriod(params.patientId, params.start, params.end),
    escalationRepository.findByPatientId(params.patientId),
    pendingItemRepository.findByPatientId(params.patientId),
  ]);
  return assemblePatientTimeline({ ...params, calls, callSummaries, escalations, pendingItems });
}

/** systemSettings key holding a human-edited "case of the week" narrative. */
export function weeklyNarrativeOverrideKey(organizationId: string, weekKey: string): string {
  return `weekly_evidence_case_override:${organizationId}:${weekKey}`;
}

/** Monday-anchored ISO-ish week key for a period end (YYYY-MM-DD of the period start). */
export function weekKeyFor(start: Date): string {
  return start.toISOString().slice(0, 10);
}

export async function loadWeeklyRollup(params: {
  start: Date;
  end: Date;
  organizationIds: string[] | undefined;
  now?: Date;
}): Promise<WeeklyRollup> {
  const lauraUnits = await loadLauraUnits({
    start: params.start,
    end: params.end,
    organizationIds: params.organizationIds,
    now: params.now,
  });
  const escalations = await escalationRepository.findInPeriod({
    start: params.start,
    end: params.end,
    organizationIds: params.organizationIds,
  });
  const candidateRows = escalations.filter((e) => e.verificationState === 'confirmed' || e.actualDisposition);
  const patientIds = Array.from(new Set(candidateRows.map((e) => e.patientId)));
  const patients = await Promise.all(patientIds.map((id) => patientRepository.findById(id).catch(() => undefined)));
  const initialsByPatient = new Map(
    patientIds.map((id, i) => [id, initialsOf(patients[i]?.firstName, patients[i]?.lastName)])
  );
  const candidates = candidateRows.map((escalation) => ({
    escalation,
    patientInitials: initialsByPatient.get(escalation.patientId) ?? 'Participant',
  }));

  let narrativeOverride: string | null = null;
  if (params.organizationIds && params.organizationIds.length === 1) {
    narrativeOverride = await systemSettingsRepository
      .get(weeklyNarrativeOverrideKey(params.organizationIds[0], weekKeyFor(params.start)))
      .catch(() => null);
  }

  return assembleWeeklyRollup({
    start: params.start,
    end: params.end,
    organizationIds: params.organizationIds ?? null,
    lauraUnits,
    candidates,
    narrativeOverride,
  });
}
