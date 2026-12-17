/**
 * Medication Reconciliation Intelligence
 * Helper functions for detecting medication conflicts and tracking history
 */

import type { Medication } from '../api';

export interface MedicationChange {
  id: string;
  patientId: string;
  medicationId: string;
  changeType: 'added' | 'removed' | 'dosage_changed' | 'frequency_changed' | 'reconciled';
  oldValue?: string;
  newValue?: string;
  changedBy: string;
  changeReason?: string;
  changedAt: string;
}

// Common drug interactions (simplified for MVP)
const DRUG_INTERACTIONS: Record<string, string[]> = {
  'Warfarin': ['Aspirin', 'Ibuprofen', 'Naproxen'],
  'Lisinopril': ['Spironolactone', 'Potassium'],
  'Digoxin': ['Amiodarone', 'Verapamil'],
  'Metoprolol': ['Diltiazem', 'Verapamil'],
  'Furosemide': ['Ibuprofen', 'Naproxen'],
  // Add more as needed
};

// Medication classes for conflict detection
const MEDICATION_CLASSES: Record<string, string> = {
  'Lisinopril': 'ACE Inhibitor',
  'Enalapril': 'ACE Inhibitor',
  'Ramipril': 'ACE Inhibitor',
  'Losartan': 'ARB',
  'Valsartan': 'ARB',
  'Metoprolol': 'Beta Blocker',
  'Carvedilol': 'Beta Blocker',
  'Bisoprolol': 'Beta Blocker',
  'Furosemide': 'Loop Diuretic',
  'Torsemide': 'Loop Diuretic',
  'Bumetanide': 'Loop Diuretic',
  'Spironolactone': 'MRA',
  'Eplerenone': 'MRA',
  // Add more as needed
};

export interface MedicationConflict {
  type: 'interaction' | 'duplicate_class' | 'missing_core_therapy';
  severity: 'high' | 'moderate' | 'low';
  description: string;
  medications: string[];
}

/**
 * Analyze medications for conflicts and issues
 */
export function analyzeMedications(medications: Medication[], condition = 'heart_failure'): MedicationConflict[] {
  const conflicts: MedicationConflict[] = [];
  const activeMeds = medications.filter(m => m.isActive);
  const activeMedNames = activeMeds.map(m => m.medicationName);
  
  // 1. Check for interactions
  for (const med of activeMeds) {
    const interactions = DRUG_INTERACTIONS[med.medicationName];
    if (interactions) {
      for (const interactingDrug of interactions) {
        if (activeMedNames.includes(interactingDrug)) {
          conflicts.push({
            type: 'interaction',
            severity: 'high',
            description: `Potential interaction between ${med.medicationName} and ${interactingDrug}`,
            medications: [med.medicationName, interactingDrug]
          });
        }
      }
    }
  }

  // 2. Check for duplicate classes (e.g., two Beta Blockers)
  const classesFound: Record<string, string[]> = {};
  for (const med of activeMeds) {
    const medClass = MEDICATION_CLASSES[med.medicationName] || med.medicationClass;
    if (medClass) {
      if (!classesFound[medClass]) {
        classesFound[medClass] = [];
      }
      classesFound[medClass].push(med.medicationName);
    }
  }

  for (const [medClass, meds] of Object.entries(classesFound)) {
    if (meds.length > 1) {
      conflicts.push({
        type: 'duplicate_class',
        severity: 'moderate',
        description: `Multiple medications from class ${medClass}: ${meds.join(', ')}`,
        medications: meds
      });
    }
  }

  // 3. Check for missing core therapies (GDMT for HF)
  if (condition === 'heart_failure') {
    const hasBetaBlocker = activeMeds.some(m => 
      MEDICATION_CLASSES[m.medicationName] === 'Beta Blocker' || m.medicationClass === 'Beta Blocker'
    );
    const hasAceArbArni = activeMeds.some(m => 
      ['ACE Inhibitor', 'ARB', 'ARNI'].includes(MEDICATION_CLASSES[m.medicationName] || m.medicationClass || '')
    );
    const hasMra = activeMeds.some(m => 
      MEDICATION_CLASSES[m.medicationName] === 'MRA' || m.medicationClass === 'MRA'
    );
    const hasSglt2 = activeMeds.some(m => 
      MEDICATION_CLASSES[m.medicationName] === 'SGLT2 Inhibitor' || m.medicationClass === 'SGLT2 Inhibitor'
    );

    if (!hasBetaBlocker) {
      conflicts.push({
        type: 'missing_core_therapy',
        severity: 'moderate',
        description: 'Missing Beta Blocker (GDMT)',
        medications: []
      });
    }
    if (!hasAceArbArni) {
      conflicts.push({
        type: 'missing_core_therapy',
        severity: 'moderate',
        description: 'Missing ACE/ARB/ARNI (GDMT)',
        medications: []
      });
    }
  }

  return conflicts;
}

/**
 * Calculate pill burden score
 */
export function calculatePillBurden(medications: Medication[]): { dailyPills: number, complexityScore: number } {
  let dailyPills = 0;
  let distinctTimes = 0;
  const times = new Set<string>();

  for (const med of medications) {
    if (!med.isActive) continue;

    // Estimate daily pills based on frequency
    let pillsPerDay = 1;
    if (med.frequency?.toLowerCase().includes('twice')) pillsPerDay = 2;
    if (med.frequency?.toLowerCase().includes('three')) pillsPerDay = 3;
    if (med.frequency?.toLowerCase().includes('four')) pillsPerDay = 4;
    
    dailyPills += pillsPerDay;

    // Track distinct times (morning, evening, etc.)
    if (med.frequency) times.add(med.frequency);
  }

  distinctTimes = times.size;
  
  // Simple complexity score: pills + (times * 2)
  const complexityScore = dailyPills + (distinctTimes * 2);

  return { dailyPills, complexityScore };
}


