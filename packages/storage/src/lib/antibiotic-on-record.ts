import { createLogger } from '../../../common/src/logger';
import { medicationRepository } from '../repositories/medication-repository';

const logger = createLogger('antibiotic-on-record');

const ANTIBIOTIC_NAMES = [
  'amoxicillin',
  'amoxicillin-clavulanate',
  'augmentin',
  'cephalexin',
  'keflex',
  'cefdinir',
  'cefuroxime',
  'ciprofloxacin',
  'levofloxacin',
  'doxycycline',
  'azithromycin',
  'clarithromycin',
  'nitrofurantoin',
  'macrobid',
  'trimethoprim-sulfamethoxazole',
  'bactrim',
  'clindamycin',
  'metronidazole',
  'penicillin',
  'fosfomycin',
  'linezolid',
  'cefpodoxime',
] as const;

export interface AntibioticCheckMedication {
  medicationName?: string | null;
  medicationClass?: string | null;
}

export function isAntibioticMedication(med: AntibioticCheckMedication): boolean {
  const name = med.medicationName?.trim().toLowerCase() ?? '';
  if (name.includes('mupirocin')) return false;

  const medicationClass = med.medicationClass?.trim().toLowerCase() ?? '';
  return (
    medicationClass.includes('antibiotic') ||
    ANTIBIOTIC_NAMES.some((antibioticName) => name.includes(antibioticName))
  );
}

export async function hasAntibioticOnRecord(patientId: string): Promise<boolean> {
  try {
    const medications = await medicationRepository.findByPatientId(patientId, true);
    return medications.some(isAntibioticMedication);
  } catch (error) {
    // A lookup failure must never read as "no antibiotic is on the record": the Day-5
    // antibiotic-completion call is only skipped when we positively know there is none.
    // Fail open (return true) so the call is still placed.
    logger.warn('Failed to check active medications for an antibiotic; assuming one is on record', {
      patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}
