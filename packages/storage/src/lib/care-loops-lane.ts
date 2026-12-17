/**
 * The care-loops lane check (close the loop, FEATURE_CARE_LOOPS). Lives at
 * storage level for the same reason as ed-transitions-lane.ts: apps/api,
 * packages/triage and packages/scheduler all ask it, and packages cannot
 * import apps/api.
 *
 * A patient is on the lane when, in this order (cheapest first, so a flag-off
 * deployment does zero I/O):
 *   1. FEATURE_CARE_LOOPS is on (a synchronous env parse)
 *   2. the patient row exists and has not opted out
 *   3. the patient's org is enabled: systemSettings `care_loops_enabled:<orgId>` = "true"
 *   4. the patient has at least one care loop
 *
 * Never throws: a lookup failure reads as "not on the lane", the conservative
 * answer everywhere it is used (no new prompt text, no new tool, no new row).
 */
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('care-loops-lane');

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

export function isCareLoopsFlagOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.FEATURE_CARE_LOOPS;
  return !!raw && TRUE_VALUES.has(raw.trim().toLowerCase());
}

export function careLoopsEnabledKey(organizationId: string): string {
  return `care_loops_enabled:${organizationId}`;
}

export interface CareLoopsLaneDeps {
  isFlagOn?: () => boolean;
  getSetting?: (key: string) => Promise<string | null>;
  getPatient?: (patientId: string) => Promise<{ organizationId: string | null; optOutAt: Date | null } | undefined>;
  countLoops?: (patientId: string) => Promise<number>;
}

/** Is care-loop work enabled for this org? (flag + per-org setting). */
export async function isCareLoopsOrg(organizationId: string | null | undefined, deps: CareLoopsLaneDeps = {}): Promise<boolean> {
  if (!(deps.isFlagOn ?? isCareLoopsFlagOn)()) return false;
  if (!organizationId) return false;
  try {
    const getSetting =
      deps.getSetting ??
      (async (key: string) => (await import('../repositories/system-settings-repository')).systemSettingsRepository.get(key));
    const value = await getSetting(careLoopsEnabledKey(organizationId));
    return !!value && TRUE_VALUES.has(value.trim().toLowerCase());
  } catch (error) {
    logger.warn('Failed to read care loops org setting', { organizationId, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/** Is this patient on the care-loops lane? (flag → enrolled → org enabled → has loops). */
export async function isCareLoopsLanePatient(patientId: string, deps: CareLoopsLaneDeps = {}): Promise<boolean> {
  if (!(deps.isFlagOn ?? isCareLoopsFlagOn)()) return false;
  if (!patientId) return false;
  try {
    const getPatient =
      deps.getPatient ??
      (async (id: string) => (await import('../repositories/patient-repository')).patientRepository.findById(id));
    const patient = await getPatient(patientId);
    if (!patient || patient.optOutAt) return false;
    if (!(await isCareLoopsOrg(patient.organizationId, deps))) return false;
    const countLoops =
      deps.countLoops ??
      (async (id: string) => (await import('../repositories/care-loop-repository')).careLoopRepository.countForPatient(id));
    return (await countLoops(patientId)) > 0;
  } catch (error) {
    logger.warn('Failed to resolve the care loops lane for a patient', { patientId, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}
