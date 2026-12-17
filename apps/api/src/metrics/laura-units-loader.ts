/**
 * Loads the rows the Laura-units computation needs, through repositories, and
 * hands them to the pure module. This is the ONLY place the metric endpoint,
 * the weekly evidence pack and the population lens fetch from — so all three
 * see the same rows for the same period and scope.
 */

import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { pendingItemRepository } from '../../../../packages/storage/src/repositories/pending-item-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { aiInteractionRepository } from '../../../../packages/storage/src/repositories/ai-interaction-repository';
import { computeLauraUnits, type LauraUnits, type LauraUnitsInput } from './laura-units';

export interface LauraUnitsQuery {
  start: Date;
  end: Date;
  /** undefined = unscoped (platform staff); [] = deny; string[] = these orgs. */
  organizationIds?: string[];
  now?: Date;
}

export async function loadLauraUnitsInput(query: LauraUnitsQuery): Promise<LauraUnitsInput> {
  const scope = { start: query.start, end: query.end, organizationIds: query.organizationIds };
  const [escalations, closedItems, enrollments, contacts] = await Promise.all([
    escalationRepository.findInPeriod(scope),
    pendingItemRepository.closedItemsInPeriod(scope),
    patientProtocolRepository.findActiveEnrollmentsWithTouchpointsInPeriod(scope),
    aiInteractionRepository.contactCountsInPeriod(scope),
  ]);

  const touchpoints = enrollments.flatMap((e) => e.touchpoints);
  return {
    escalations,
    closedItems,
    enrollments,
    diagnostics: {
      contactAttempts: contacts.attempts,
      contactsCompleted: contacts.completed,
      contactsUnreachable: contacts.unreachable,
      touchpointsScheduled: touchpoints.length,
      touchpointsCompleted: touchpoints.filter((tp) => tp.status === 'completed').length,
      activePatients: new Set(enrollments.map((e) => e.patientId)).size,
    },
  };
}

export async function loadLauraUnits(query: LauraUnitsQuery): Promise<LauraUnits> {
  const input = await loadLauraUnitsInput(query);
  return computeLauraUnits(input, { start: query.start, end: query.end, now: query.now });
}
