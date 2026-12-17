/**
 * Reads ONE real patient's rows into the pure `buildEpisodeBillingCard` shape
 * (Part G, G10). The arithmetic lives in `episode-billing.ts`; this file only
 * decides which recorded row means which TCM fact, and refuses to invent one.
 *
 * Where each fact comes from:
 *
 *   pathway       the patient's protocol template's `escalationRules.tcm`
 *                 (`isTcmProtocol`) — the same test `tcm-documentation.ts` uses.
 *                 Every ED preset fails it, which is how "ED treat-and-release
 *                 never starts a TCM period" is enforced rather than narrated.
 *   discharge     `patients.discharge_date`, rendered in the patient's own time
 *                 zone. No discharge date → no card.
 *   contacts      `call_records` in the 30-day period. Every one of them is
 *                 Heather, so every one is `heather_ai`: the AI cannot become
 *                 staff time by passing through a loader. `reached` is the
 *                 call's own completed status.
 *   visit         the appointment follow-up loop's `attended` rows only —
 *                 the care team (or the patient's own confirmed answer) closed
 *                 the loop, so the visit is a fact. A booked, day-before or
 *                 unconfirmed appointment is not a visit and is not passed.
 *   med rec       Heather's medication walk is a DRAFT (`heather_draft`), which
 *                 the evaluator never auto-meets. There is no care-team
 *                 reconciliation row in this product, so `care_team` is never
 *                 produced here.
 */
import type { EscalationRules } from '../../../../packages/storage/src/schema';
import { isTcmProtocol } from '../../../../packages/storage/src/lib/tcm';
import { appointmentFollowupRepository } from '../../../../packages/storage/src/repositories/appointment-followup-repository';
import { callRecordRepository } from '../../../../packages/storage/src/repositories/call-record-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { createLogger } from '../../../../packages/common/src/logger';
import { patientTimeZone } from './ed-episode-loader';
import {
  callWasReached,
  localDateKey,
  type EpisodeBillingContact,
  type EpisodeBillingInput,
} from './episode-billing';

const logger = createLogger('episode-billing-loader');

/** 30-day TCM service period, in days, matching the catalog. */
const TCM_PERIOD_DAYS = 30;

/**
 * The card's input for one patient, or null when there is no TCM episode to
 * show (not a TCM pathway, no protocol, no discharge date). Never throws: a
 * read-only card must not be able to fail a patient page.
 */
export async function loadEpisodeBillingInput(
  patientId: string
): Promise<EpisodeBillingInput | null> {
  const patient = await patientRepository.findById(patientId);
  if (!patient) return null;

  const [activeProtocols, allProtocols] = await Promise.all([
    patientProtocolRepository.findActiveByPatientId(patientId).catch(() => []),
    patientProtocolRepository.findByPatientId(patientId).catch(() => []),
  ]);
  const protocol = activeProtocols[0] ?? allProtocols[0];
  if (!protocol) return null;

  const withTemplate = await patientProtocolRepository
    .findWithTemplate(protocol.id)
    .catch((error) => {
      logger.error('Failed to load the protocol template for the episode billing card', error, {
        patientId,
      });
      return null;
    });
  const rules = (withTemplate?.template?.escalationRules as EscalationRules | null) ?? null;
  const isTcmPathway = isTcmProtocol(rules);
  // Every ED preset fails isTcmProtocol, so this is where the card stops for
  // treat-and-release. Returning the shape (rather than null) keeps the pure
  // layer the single place that decides "no card".
  if (!isTcmPathway) {
    return {
      isTcmPathway: false,
      dischargeDate: null,
      dischargeSetting: null,
      dischargedToCommunity: null,
      contacts: [],
      faceToFaceVisit: null,
      medicationReconciliation: null,
    };
  }

  if (!patient.dischargeDate) return null;
  const timeZone = patientTimeZone(patient);
  const dischargeDate = localDateKey(patient.dischargeDate, timeZone);
  const periodEnd = new Date(
    patient.dischargeDate.getTime() + TCM_PERIOD_DAYS * 24 * 60 * 60 * 1000
  );

  const [callRecords, followups] = await Promise.all([
    callRecordRepository
      .findByPatientIdInPeriod(patientId, patient.dischargeDate, periodEnd)
      .catch(() => []),
    appointmentFollowupRepository.listForPatient(patientId).catch(() => []),
  ]);

  // Every call here is Heather's. `heather_ai` is not a label the loader picks
  // for convenience — it is the only honest one, and it is what keeps the
  // interactive-contact requirement at needs_attestation.
  const contacts: EpisodeBillingContact[] = callRecords.map((call) => ({
    date: localDateKey(call.createdAt, timeZone),
    actor: 'heather_ai' as const,
    reached: callWasReached(call.callStatus),
  }));

  // Only an ATTENDED loop is a visit. The loop's `attended` state is written by
  // `recordAttendanceOutcome` from the care team's own button or the patient's
  // confirmed answer, so it is the closest thing to a confirmed face-to-face.
  const attended = followups
    .filter((row) => row.state === 'attended')
    .sort((a, b) => a.appointmentAt.getTime() - b.appointmentAt.getTime())[0];

  return {
    isTcmPathway: true,
    dischargeDate,
    // Discharge SETTING is not a recorded column in this product. Null is the
    // honest answer; the evaluator surfaces it as an attestation rather than
    // assuming an inpatient stay.
    dischargeSetting: null,
    dischargedToCommunity: null,
    contacts,
    faceToFaceVisit: attended
      ? {
          date: localDateKey(attended.appointmentAt, timeZone),
          source:
            attended.outcomeSource === 'care_team' ? 'care_team_confirmed' : 'patient_reported',
        }
      : null,
    // No care-team reconciliation row exists; Heather's med walk is a draft.
    medicationReconciliation: null,
  };
}
