/**
 * Which patient an inbound text belongs to (routes/webhooks.ts, the normal
 * reply path after the STOP / START / HELP / YES branches).
 *
 *   1. A patient row on that phone (findBestByPhoneForInbound: with several,
 *      the one we texted last). Real patients always win.
 *   2. Dec 16, 2026: else, with FEATURE_TESTER_WORKFLOW on, the test patient of
 *      the newest /try run on that number (the same rule as a tester calling
 *      back, inbound-caller-resolution.ts). A tester's test patient carries a
 *      placeholder phone, so a reply to a heads-up or an in-call text from the
 *      tester's own phone used to match nobody and make a new patient.
 *   3. Else a new patient row for the number (findOrCreate), as before.
 */
import type { Patient } from '../../../../packages/storage/src/schema';
import type { InboundPhoneMatch } from '../../../../packages/storage/src/repositories/patient-repository';

export interface InboundSmsPatientDeps {
  findBestByPhoneForInbound(phone: string): Promise<InboundPhoneMatch | undefined>;
  /** Null when the switch is off or no run matches. Never throws. */
  findTesterRunPatient(phone: string): Promise<Patient | null>;
  findOrCreate(phone: string): Promise<Patient>;
}

export interface InboundSmsPatient {
  patient: Patient;
  inboundMatch: InboundPhoneMatch | undefined;
  testerRun: boolean;
}

export async function resolveInboundSmsPatient(from: string, deps: InboundSmsPatientDeps): Promise<InboundSmsPatient> {
  const inboundMatch = await deps.findBestByPhoneForInbound(from);
  if (inboundMatch) return { patient: inboundMatch.patient, inboundMatch, testerRun: false };
  const tester = await deps.findTesterRunPatient(from).catch(() => null);
  if (tester) return { patient: tester, inboundMatch: undefined, testerRun: true };
  return { patient: await deps.findOrCreate(from), inboundMatch: undefined, testerRun: false };
}

/** The real lookups (lazy imports). */
export function realInboundSmsPatientDeps(): InboundSmsPatientDeps {
  return {
    async findBestByPhoneForInbound(phone) {
      const { patientRepository } = await import('../../../../packages/storage/src/repositories/patient-repository');
      return patientRepository.findBestByPhoneForInbound(phone);
    },
    async findTesterRunPatient(phone) {
      const { phoneMatchCandidates, resolveTesterCallback } = await import(
        '../../../../packages/storage/src/lib/inbound-caller-resolution'
      );
      return resolveTesterCallback(phoneMatchCandidates(phone));
    },
    async findOrCreate(phone) {
      const { patientRepository } = await import('../../../../packages/storage/src/repositories/patient-repository');
      return patientRepository.findOrCreate(phone);
    },
  };
}
