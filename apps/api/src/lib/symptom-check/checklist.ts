/**
 * The HF cascade's after-call keyword scan with the symptom check active
 * (webhooks.ts /twilio/outbound-call-status -> checkAndEscalateSymptoms).
 * Flag first: null with FEATURE_SYMPTOM_CHECK off, for an inactive patient,
 * or on any error, and the scan reads what it reads today.
 */
import type { Patient } from '../../../../../packages/storage/src/schema';
import { checklistKeywordFilter, type ChecklistKeywordFilter } from '../../../../../packages/triage/src/symptom-check/checklist-scan';
import { DETECTOR_FLOOR_NET, RUBRIC_FLOOR_NET } from '../../../../../packages/triage/src/symptom-check/floor-nets';
import { resolveSymptomCheckLane } from '../../../../../packages/triage/src/symptom-check/lane';
import type { SymptomCheckPorts } from '../../../../../packages/triage/src/symptom-check/runner';
import type { SymptomFamily } from '../../../../../packages/triage/src/symptom-check/types';
import { isEdDischargeProtocolEnabled, isFeatureEnabled } from '../feature-flags';
import { activeSymptomCheckFamilies, type ActivationDeps } from './activation';

export async function symptomCheckChecklistScan(
  i: {
    patient: Pick<Patient, 'id' | 'organizationId' | 'language' | 'caseContext' | 'conditionRoute' | 'edDiagnosis'>;
    messages: unknown;
    transcriptId: string | null | undefined;
    callStartedAt: Date | null | undefined;
  },
  deps: { ports?: SymptomCheckPorts; activation?: ActivationDeps } = {}
): Promise<ChecklistKeywordFilter | null> {
  if (!isFeatureEnabled('FEATURE_SYMPTOM_CHECK')) return null;
  try {
    const lane = resolveSymptomCheckLane({
      edDischargeProtocolEnabled: isEdDischargeProtocolEnabled(),
      conditionRoute: i.patient.conditionRoute,
      edDiagnosis: i.patient.edDiagnosis,
    });
    // The cascade presets are HF; an ED patient keeps today's scan.
    if (lane !== 'non_ed') return null;
    const ports = deps.ports ?? (await import('./ports')).createSymptomCheckPorts();
    const config = ports.config();
    if (!config) return null;
    const families = await activeSymptomCheckFamilies(
      i.patient,
      { lane, surface: 'voice_realtime', language: i.patient.language },
      config,
      deps.activation
    );
    if (!families.length) return null;
    const since = i.callStartedAt ? i.callStartedAt.getTime() : null;
    const rows = await ports.checks.listSymptomChecksForPatient(i.patient.id, 25);
    const decidedFamilies = rows
      .filter(
        (r) =>
          r.decision &&
          (r.status === 'decided' || r.status === 'closed') &&
          (families as string[]).includes(r.family) &&
          ((i.transcriptId && r.transcriptId === i.transcriptId) || (r.channel === 'voice' && since !== null && r.createdAt.getTime() >= since))
      )
      .map((r) => r.family as SymptomFamily);
    const patientTurns = (Array.isArray(i.messages) ? (i.messages as Array<{ role?: string; content?: unknown }>) : [])
      .filter((m) => m?.role === 'user' && typeof m.content === 'string')
      .map((m) => m.content as string);
    return checklistKeywordFilter(config, { lane, patientTurns, decidedFamilies, floorNets: [RUBRIC_FLOOR_NET, DETECTOR_FLOOR_NET] });
  } catch {
    return null;
  }
}
