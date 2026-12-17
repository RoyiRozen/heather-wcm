/**
 * ED pilot program (R1-14, R1 N-03): an ED patient's alert pages the ED roster
 * only (6.6.5, O3), and the ED roster is empty until an admin sets it. So on the
 * first deploy every org with ED patients pages nobody.
 *
 * - `warnOrgsWithoutEdRoster`: once per process at server start, one warning
 *   per such org (ids only), so ops sees it before the first alert. Changes
 *   nothing; never throws.
 * - `loadEdRosterGateSnapshot`: the snapshot the pure rule in ed-roster-gate.ts
 *   reads (org ids, names, usable-entry COUNTS; never a phone or patient data),
 *   for the Admin console banner and the deploy check.
 */
import { createLogger } from '../../../common/src/logger';
import { patientRepository } from '../../../storage/src/repositories/patient-repository';
import { systemSettingsRepository } from '../../../storage/src/repositories/system-settings-repository';
import {
  countUsableEdRosterEntries,
  evaluateEdRosterGate,
  type EdRosterGateSnapshot,
} from './ed-roster-gate';

const logger = createLogger('ed-roster-check');

let ran: Promise<string[]> | null = null;

/** Org ids with ED patients and no ED roster (logged once per process). */
export function warnOrgsWithoutEdRoster(): Promise<string[]> {
  if (!ran) ran = run();
  return ran;
}

async function run(): Promise<string[]> {
  try {
    const orgIds = await patientRepository.listOrganizationIdsWithEdPatients();
    const edRosterEntries: Record<string, number> = {};
    for (const organizationId of orgIds) {
      const roster = await systemSettingsRepository.getEdOnCallCliniciansForOrg(organizationId).catch(() => []);
      edRosterEntries[organizationId] = countUsableEdRosterEntries(roster);
    }
    const result = evaluateEdRosterGate({
      orgsWithEdPatients: orgIds.map((organizationId) => ({ organizationId, name: null })),
      edRosterEntries,
    });
    for (const org of result.missing) {
      logger.warn('ED patients but no ED roster: their alerts page nobody until one is set (Admin, ED on-call roster)', {
        callflowEvent: 'ed_roster.missing',
        organizationId: org.organizationId,
      });
    }
    logger.info('ED roster check done', {
      callflowEvent: 'ed_roster.check',
      orgsWithEdPatients: result.orgsWithEdPatients,
      missing: result.missing.length,
    });
    return result.missing.map((org) => org.organizationId);
  } catch (error) {
    logger.warn('ED roster check failed (non-blocking)', { error: error instanceof Error ? error.message : String(error) });
    return [];
  }
}

/** Tests only: run the check again. */
export function resetEdRosterCheckForTests(): void {
  ran = null;
}

/** Where the snapshot comes from (injectable for tests). */
export interface EdRosterGateDeps {
  listOrganizationIdsWithEdPatients(): Promise<string[]>;
  getOrganizationName(organizationId: string): Promise<string | null>;
  getEdRoster(organizationId: string): Promise<ReadonlyArray<{ phone?: unknown }>>;
}

function defaultDeps(): EdRosterGateDeps {
  return {
    listOrganizationIdsWithEdPatients: () => patientRepository.listOrganizationIdsWithEdPatients(),
    getOrganizationName: async (organizationId) => {
      const { organizationRepository } = await import('../../../storage/src/repositories/organization-repository');
      const org = await organizationRepository.getById(organizationId);
      return org?.name ?? null;
    },
    getEdRoster: (organizationId) => systemSettingsRepository.getEdOnCallCliniciansForOrg(organizationId),
  };
}

/**
 * Read the gate snapshot. The org list must load (a failure throws: the
 * caller says it could not check). A roster or name that fails to read counts
 * as empty or unnamed, which only makes the warning louder.
 */
export async function loadEdRosterGateSnapshot(deps: EdRosterGateDeps = defaultDeps()): Promise<EdRosterGateSnapshot> {
  const orgIds = [...new Set(await deps.listOrganizationIdsWithEdPatients())];
  const rows = await Promise.all(
    orgIds.map(async (organizationId) => {
      const [name, roster] = await Promise.all([
        deps.getOrganizationName(organizationId).catch(() => null),
        deps.getEdRoster(organizationId).catch(() => []),
      ]);
      return { organizationId, name, entries: countUsableEdRosterEntries(roster) };
    })
  );
  return {
    orgsWithEdPatients: rows.map(({ organizationId, name }) => ({ organizationId, name })),
    edRosterEntries: Object.fromEntries(rows.map(({ organizationId, entries }) => [organizationId, entries])),
  };
}
