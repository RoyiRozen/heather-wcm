import express, { type Request, type Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { hfPatientProfileRepository } from '../../../../packages/storage/src/repositories/hf-patient-profile-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';

const router = express.Router();
const logger = createLogger('dev-hf-import');

/**
 * DEV-ONLY: POST /api/dev/import-hf-profiles
 * Upsert HF profiles for existing patients from payload shaped like rows of HF_Patient_Profiles.csv.
 *
 * Each item should look like:
 * {
 *   profileId: string;
 *   mrn?: string;
 *   phone?: string;
 *   hfProfile: { ...fields matching hf_patient_profiles columns... }
 * }
 */
router.post('/dev/import-hf-profiles', async (req: Request, res: Response) => {
  if (process.env.NODE_ENV === 'production') {
    res.status(403).json({ error: 'This endpoint is disabled in production' });
    return;
  }

  try {
    const { rows } = req.body;

    if (!Array.isArray(rows) || rows.length === 0) {
      res.status(400).json({ error: 'rows array is required and must not be empty' });
      return;
    }

    const results: Array<{ profileId?: string; patientId?: string; success: boolean; error?: string }> = [];
    let imported = 0;
    let failed = 0;

    for (const row of rows) {
      const { profileId, mrn, phone, hfProfile } = row || {};

      try {
        if (!hfProfile || typeof hfProfile !== 'object') {
          results.push({ profileId, success: false, error: 'hfProfile object is required' });
          failed++;
          continue;
        }

        // Try to locate patient by MRN first, then by phone
        let patient = undefined;
        if (mrn) {
          patient = await patientRepository.findByMrn?.(mrn);
        }
        if (!patient && phone) {
          patient = await patientRepository.findByPhone(phone);
        }

        if (!patient) {
          results.push({
            profileId,
            success: false,
            error: 'No matching patient found for given MRN/phone',
          });
          failed++;
          continue;
        }

        const payload: any = {
          ...hfProfile,
          profileId: profileId ?? hfProfile.profileId ?? null,
        };

        await hfPatientProfileRepository.upsertForPatient(patient.id, payload);

        results.push({ profileId, patientId: patient.id, success: true });
        imported++;
      } catch (rowError) {
        logger.warn('Failed to import HF profile row', {
          profileId,
          error: rowError instanceof Error ? rowError.message : 'Unknown error',
        });
        results.push({
          profileId,
          success: false,
          error: rowError instanceof Error ? rowError.message : 'Unknown error',
        });
        failed++;
      }
    }

    res.json({
      imported,
      failed,
      total: rows.length,
      results,
    });
  } catch (error) {
    logger.error('Error importing HF profiles (dev)', error);
    res.status(500).json({ error: 'Failed to import HF profiles' });
  }
});

export default router;

