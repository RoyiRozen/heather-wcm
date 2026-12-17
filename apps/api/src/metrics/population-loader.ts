/**
 * Population conductor loader (Wave 7): every enrolled participant in scope,
 * with the rows derivePopulationStatus needs, fetched through repositories.
 * Same period feeds as the Laura-unit metrics (findActiveEnrollmentsWith
 * TouchpointsInPeriod, findInPeriod, openItems) so the lens and the numbers
 * never disagree.
 */

import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { pendingItemRepository } from '../../../../packages/storage/src/repositories/pending-item-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { derivePopulationStatus, type PopulationDerivation, type PopulationStatus } from './population-status';

export interface PopulationParticipant extends PopulationDerivation {
  patientId: string;
  displayName: string;
  protocolName: string | null;
  protocolStartDate: string | null;
  escalations: Array<{
    id: string;
    level: string;
    status: string;
    createdAt: string;
    actualDisposition: string | null;
    dispositionOutcome: string;
    verificationState: string;
  }>;
}

export interface PopulationView {
  period: { start: string; end: string };
  counts: Record<PopulationStatus, number> & { total: number };
  participants: PopulationParticipant[];
}

const STATUS_ORDER: Record<PopulationStatus, number> = { failing: 0, attention: 1, on_track: 2 };

export async function loadPopulationView(params: {
  start: Date;
  end: Date;
  organizationIds?: string[];
  now?: Date;
}): Promise<PopulationView> {
  const now = params.now ?? new Date();
  const scope = { start: params.start, end: params.end, organizationIds: params.organizationIds };
  const [enrollments, escalations, openItems] = await Promise.all([
    patientProtocolRepository.findActiveEnrollmentsWithTouchpointsInPeriod(scope),
    escalationRepository.findInPeriod(scope),
    pendingItemRepository.openItems({ organizationIds: params.organizationIds }),
  ]);

  // One participant per patient (a patient can hold more than one active enrollment).
  const byPatient = new Map<string, typeof enrollments>();
  for (const e of enrollments) {
    const list = byPatient.get(e.patientId) ?? [];
    list.push(e);
    byPatient.set(e.patientId, list);
  }
  const patientIds = Array.from(byPatient.keys());
  const patients = patientIds.length ? await patientRepository.findByIds(patientIds) : new Map();

  const escalationsByPatient = new Map<string, typeof escalations>();
  for (const e of escalations) {
    const list = escalationsByPatient.get(e.patientId) ?? [];
    list.push(e);
    escalationsByPatient.set(e.patientId, list);
  }
  const openByPatient = new Map<string, typeof openItems>();
  for (const item of openItems) {
    const list = openByPatient.get(item.patientId) ?? [];
    list.push(item);
    openByPatient.set(item.patientId, list);
  }

  const participants: PopulationParticipant[] = patientIds.map((patientId) => {
    const rows = byPatient.get(patientId) ?? [];
    const touchpoints = rows.flatMap((r) => r.touchpoints);
    const patientEscalations = escalationsByPatient.get(patientId) ?? [];
    const lastContactAt = touchpoints
      .filter((tp) => tp.executedAt)
      .map((tp) => new Date(tp.executedAt as Date).getTime())
      .reduce<number | null>((max, t) => (max === null || t > max ? t : max), null);
    const derived = derivePopulationStatus(
      {
        patientId,
        touchpoints,
        escalations: patientEscalations,
        openItems: openByPatient.get(patientId) ?? [],
        lastContactAt: lastContactAt === null ? null : new Date(lastContactAt),
      },
      now
    );
    const patient = patients.get(patientId);
    const primary = rows[0];
    return {
      ...derived,
      displayName:
        [patient?.firstName, patient?.lastName].filter(Boolean).join(' ') || `Participant ${patientId.slice(0, 8)}`,
      protocolName: primary?.templateName ?? null,
      protocolStartDate: primary?.startDate ? new Date(primary.startDate).toISOString() : null,
      escalations: patientEscalations
        .filter((e) => e.status !== 'resolved')
        .map((e) => ({
          id: e.id,
          level: e.level,
          status: e.status,
          createdAt: new Date(e.createdAt).toISOString(),
          actualDisposition: e.actualDisposition ?? null,
          dispositionOutcome: e.dispositionOutcome ?? 'pending',
          verificationState: e.verificationState ?? 'none',
        })),
    };
  });

  participants.sort((a, b) => {
    const diff = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
    if (diff !== 0) return diff;
    return a.displayName.localeCompare(b.displayName);
  });

  const counts = { failing: 0, attention: 0, on_track: 0, total: participants.length };
  for (const p of participants) counts[p.status] += 1;

  return { period: { start: params.start.toISOString(), end: params.end.toISOString() }, counts, participants };
}
