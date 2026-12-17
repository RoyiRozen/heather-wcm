/**
 * Calls API Routes
 *
 * Call-SID lookup for the dashboard: paste a Twilio call SID (e.g. from a
 * Slack thread or the logs) and resolve it to the patient / transcript /
 * recording it belongs to. IDs only — no PHI in the response.
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth, requireClinicalStaff } from '../middleware/auth';
import { resolveOrgScope, patientVisibleInScope } from '../middleware/org-scope';
import { callRecordRepository } from '../../../../packages/storage/src/repositories/call-record-repository';
import { callRecordingRepository } from '../../../../packages/storage/src/repositories/call-recording-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';

const logger = createLogger('calls-api');

export interface CallSidResolution {
  callSid: string;
  patientId: string | null;
  transcriptId: string | null;
  recordingId: string | null;
}

export interface CallSidResolveDeps {
  findCallRecordBySid: (
    sid: string
  ) => Promise<{ patientId: string | null; transcriptId: string | null } | undefined>;
  findRecordingBySid: (
    sid: string
  ) => Promise<{ id: string; patientId: string | null } | undefined>;
}

/**
 * Loose shape check so obvious garbage never reaches the DB. Twilio call SIDs
 * are `CA` + 32 hex chars, but dev/test flows have used other alphanumeric
 * session-style IDs, so we only bound charset + length here.
 */
export function isLikelyCallSid(value: unknown): value is string {
  return (
    typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value.trim())
  );
}

/**
 * Resolve a call SID to its patient / transcript / recording IDs.
 * Pure lookup logic with injectable deps for unit tests; returns null when
 * the SID is unknown to both `call_records` and `call_recordings`.
 */
export async function resolveCallSid(
  sid: string,
  deps: CallSidResolveDeps = {
    findCallRecordBySid: (s) => callRecordRepository.findByCallSid(s),
    findRecordingBySid: (s) => callRecordingRepository.findByCallSid(s),
  }
): Promise<CallSidResolution | null> {
  const [record, recording] = await Promise.all([
    deps.findCallRecordBySid(sid),
    deps.findRecordingBySid(sid),
  ]);

  if (!record && !recording) return null;

  return {
    callSid: sid,
    patientId: record?.patientId ?? recording?.patientId ?? null,
    transcriptId: record?.transcriptId ?? null,
    recordingId: recording?.id ?? null,
  };
}

const router = express.Router();

// Same posture as the patients routes: authenticated clinical staff only,
// with org scoping so a SID from another org's patient 404s (not 403 — no
// existence oracle for cross-org probing).
router.use(requireAuth);
router.use(requireClinicalStaff);
router.use(resolveOrgScope);

/**
 * GET /api/calls/resolve/:sid
 * → { callSid, patientId, transcriptId, recordingId } (IDs only), 404 when unknown.
 */
router.get('/resolve/:sid', async (req: Request, res: Response) => {
  try {
    const sid = String(req.params.sid || '').trim();
    if (!isLikelyCallSid(sid)) {
      res.status(400).json({ error: 'Invalid call SID' });
      return;
    }

    const resolution = await resolveCallSid(sid);
    if (!resolution) {
      res.status(404).json({ error: 'Call not found' });
      return;
    }

    // Org isolation: a call belonging to an out-of-scope patient 404s.
    if (resolution.patientId) {
      const patient = await patientRepository.findById(resolution.patientId);
      if (!patientVisibleInScope(req, patient)) {
        res.status(404).json({ error: 'Call not found' });
        return;
      }
    }

    logger.info('Resolved call SID', {
      callSid: sid,
      patientId: resolution.patientId,
      transcriptId: resolution.transcriptId,
      userId: req.user?.id,
    });

    res.json(resolution);
  } catch (error) {
    logger.error('Error resolving call SID', error);
    res.status(500).json({ error: 'Failed to resolve call SID' });
  }
});

export const callsRoutes = router;
export default router;
