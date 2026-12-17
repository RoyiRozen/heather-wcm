/**
 * HF Patient Profile Repository
 * Database operations for hf_patient_profiles table
 */

import { eq, inArray } from 'drizzle-orm';
import {
  db,
  hfPatientProfiles,
  patients,
  type HfPatientProfile,
  type NewHfPatientProfile,
} from '../db';
import { createLogger } from '../../../common/src/logger';

const logger = createLogger('hf-patient-profile-repository');

export class HfPatientProfileRepository {
  /**
   * Find HF profile by patient ID
   */
  async findByPatientId(patientId: string): Promise<HfPatientProfile | undefined> {
    const result = await db
      .select()
      .from(hfPatientProfiles)
      .where(eq(hfPatientProfiles.patientId, patientId))
      .limit(1);

    return result[0];
  }

  /**
   * Find HF profiles for multiple patients
   */
  async findByPatientIds(patientIds: string[]): Promise<Map<string, HfPatientProfile>> {
    if (patientIds.length === 0) return new Map();

    const uniqueIds = [...new Set(patientIds)];

    const rows = await db
      .select()
      .from(hfPatientProfiles)
      .where(inArray(hfPatientProfiles.patientId, uniqueIds));

    const map = new Map<string, HfPatientProfile>();
    for (const row of rows) {
      map.set(row.patientId, row);
    }
    return map;
  }

  /**
   * Create an HF profile for a patient
   */
  async createForPatient(patientId: string, data: Omit<NewHfPatientProfile, 'patientId'>): Promise<HfPatientProfile> {
    logger.info('Creating HF profile for patient', { patientId });

    // Ensure patient exists for safety in dev; in prod we rely on FK
    const patientRows = await db
      .select({ id: patients.id })
      .from(patients)
      .where(eq(patients.id, patientId))
      .limit(1);

    if (!patientRows[0]) {
      throw new Error(`Patient not found for HF profile: ${patientId}`);
    }

    const [created] = await db
      .insert(hfPatientProfiles)
      .values({
        ...data,
        patientId,
      })
      .returning();

    return created;
  }

  /**
   * Upsert HF profile for a patient
   * - If profile exists, update with partial data
   * - If not, create a new profile
   */
  async upsertForPatient(
    patientId: string,
    data: Partial<Omit<HfPatientProfile, 'patientId' | 'createdAt' | 'updatedAt'>>,
  ): Promise<HfPatientProfile> {
    const existing = await this.findByPatientId(patientId);

    if (!existing) {
      const createData: Omit<NewHfPatientProfile, 'patientId'> = {
        profileId: (data as any)?.profileId ?? null,
        age: (data as any)?.age ?? null,
        gender: (data as any)?.gender ?? null,
        race: (data as any)?.race ?? null,
        ethnicity: (data as any)?.ethnicity ?? null,
        primaryLanguage: (data as any)?.primaryLanguage ?? null,
        borough: (data as any)?.borough ?? null,
        neighborhood: (data as any)?.neighborhood ?? null,
        housingType: (data as any)?.housingType ?? null,
        livingSituation: (data as any)?.livingSituation ?? null,
        primaryCaregiver: (data as any)?.primaryCaregiver ?? null,
        hfType: (data as any)?.hfType ?? undefined,
        nyhaClass: (data as any)?.nyhaClass ?? undefined,
        lvefPercent: (data as any)?.lvefPercent ?? null,
        comorbidities: (data as any)?.comorbidities ?? null,
        educationLevel: (data as any)?.educationLevel ?? null,
        insurance: (data as any)?.insurance ?? null,
        incomeLevel: (data as any)?.incomeLevel ?? null,
        financialStrain: (data as any)?.financialStrain ?? undefined,
        sviLevel: (data as any)?.sviLevel ?? null,
        sdiLevel: (data as any)?.sdiLevel ?? null,
        foodSecurity: (data as any)?.foodSecurity ?? null,
        housingStability: (data as any)?.housingStability ?? null,
        transportationAccess: (data as any)?.transportationAccess ?? null,
        socialSupport: (data as any)?.socialSupport ?? null,
        healthLiteracy: (data as any)?.healthLiteracy ?? null,
        diureticMedication: (data as any)?.diureticMedication ?? null,
        diureticDose: (data as any)?.diureticDose ?? null,
        diureticFrequency: (data as any)?.diureticFrequency ?? null,
        additionalDiuretic: (data as any)?.additionalDiuretic ?? null,
        mraUse: (data as any)?.mraUse ?? null,
        numberHospitalizations2yr: (data as any)?.numberHospitalizations2yr ?? null,
        numberEdVisits2yr: (data as any)?.numberEdVisits2yr ?? null,
        stageOfChange: (data as any)?.stageOfChange ?? null,
        preferredContact: (data as any)?.preferredContact ?? null,
        medicationAdherence: (data as any)?.medicationAdherence ?? undefined,
        mainAdherenceBarrier: (data as any)?.mainAdherenceBarrier ?? null,
        weightMonitoringFrequency: (data as any)?.weightMonitoringFrequency ?? null,
        weightMonitoringBarrier: (data as any)?.weightMonitoringBarrier ?? null,
        fluidAdherence: (data as any)?.fluidAdherence ?? undefined,
        dietAdherence: (data as any)?.dietAdherence ?? undefined,
        dietBarrier: (data as any)?.dietBarrier ?? null,
        // 0072: personal restrictions, stored in clinical units and rendered to
        // the patient in cups.
        fluidTargetMl: (data as any)?.fluidTargetMl ?? null,
        sodiumTargetMg: (data as any)?.sodiumTargetMg ?? null,
        // 0075: "reviewed and deliberately not restricted", distinct from a gap.
        fluidRestrictionWaived: (data as any)?.fluidRestrictionWaived ?? false,
        symptomBurden: (data as any)?.symptomBurden ?? null,
        uclaLonelinessScore: (data as any)?.uclaLonelinessScore ?? null,
        depressionSeverity: (data as any)?.depressionSeverity ?? undefined,
        adlStatus: (data as any)?.adlStatus ?? null,
        cognitiveStatus: (data as any)?.cognitiveStatus ?? null,
        briefNarrative: (data as any)?.briefNarrative ?? null,
        dischargeInstructions: (data as any)?.dischargeInstructions ?? null,
      };

      return this.createForPatient(patientId, createData);
    }

    logger.info('Updating HF profile for patient', { patientId });

    const updateData: Partial<HfPatientProfile> = {
      ...data,
      updatedAt: new Date(),
    };

    const [updated] = await db
      .update(hfPatientProfiles)
      .set(updateData)
      .where(eq(hfPatientProfiles.patientId, patientId))
      .returning();

    return updated;
  }

  /**
   * Simple filtered finder for dashboard use (initial version)
   */
  async findManyByFilters(filters: {
    boroughs?: string[];
    nyhaClasses?: string[];
    hfTypes?: string[];
  }): Promise<HfPatientProfile[]> {
    const conditions: any[] = [];

    if (filters.boroughs && filters.boroughs.length > 0) {
      conditions.push(inArray(hfPatientProfiles.borough, filters.boroughs));
    }
    if (filters.nyhaClasses && filters.nyhaClasses.length > 0) {
      conditions.push(inArray(hfPatientProfiles.nyhaClass, filters.nyhaClasses as any));
    }
    if (filters.hfTypes && filters.hfTypes.length > 0) {
      conditions.push(inArray(hfPatientProfiles.hfType, filters.hfTypes as any));
    }

    if (conditions.length === 0) {
      return db.select().from(hfPatientProfiles);
    }

    return db
      .select()
      .from(hfPatientProfiles)
      .where(conditions.reduce((acc, cond) => (acc ? (acc as any).and(cond) : cond)));
  }
}

export const hfPatientProfileRepository = new HfPatientProfileRepository();

