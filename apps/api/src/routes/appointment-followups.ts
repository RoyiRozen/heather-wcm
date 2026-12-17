/**
 * Appointment follow-up loop routes — mounted at /api/appointment-followups.
 *
 *   GET   /status            { enabled } — always answers, so the dashboard can
 *                            decide whether to show the tab (same contract as
 *                            /api/billing-simulation/status).
 *   GET   /                  the care-team board: every open / unconfirmed loop
 *                            plus loops from the last 30 days, with a summary
 *   GET   /patients/:id      one patient's loops (the profile's Appointments card)
 *   PATCH /:id/outcome       a care-team member closes the loop by hand
 *
 * FEATURE_APPOINTMENT_FOLLOWUP off → everything except /status is a 404.
 * Org-scoped: a scoped user only ever sees loops for patients in their orgs.
 * The PATCH goes through recordAttendanceOutcome — the state machine's single
 * writer — never around it.
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth, requireClinicalStaff } from '../middleware/auth';
import { patientVisibleInScope, resolveOrgScope } from '../middleware/org-scope';
import { isFeatureEnabled } from '../lib/feature-flags';
import { appointmentFollowupRepository } from '../../../../packages/storage/src/repositories/appointment-followup-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { pendingItemRepository } from '../../../../packages/storage/src/repositories/pending-item-repository';
import { recordAttendanceOutcome } from '../../../../packages/triage/src/appointment-followup';
import { resolveFollowupConfig } from '../../../../packages/triage/src/appointment-followup-plan';
import { APPOINTMENT_BARRIER_REASONS } from '../../../../packages/storage/src/repositories/appointment-status-history-repository';
import type { AppointmentFollowup, Patient } from '../../../../packages/storage/src/schema';
import { buildFollowupLoopView, summarizeFollowupBoard, type FollowupLoopView } from '../lib/appointment-followup-view';

const logger = createLogger('appointment-followup-routes');
const router = express.Router();

/** Closed loops stay on the board this long. */
const BOARD_LOOKBACK_DAYS = 30;

router.use(requireAuth);
router.use(resolveOrgScope);

router.get('/status', (_req: Request, res: Response) => {
  res.json({ enabled: isFeatureEnabled('FEATURE_APPOINTMENT_FOLLOWUP') });
});

router.use((_req: Request, res: Response, next) => {
  if (!isFeatureEnabled('FEATURE_APPOINTMENT_FOLLOWUP')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
});

function displayName(patient: Patient | undefined): string {
  return [patient?.firstName, patient?.lastName].filter(Boolean).join(' ').trim() || 'Name not recorded';
}

async function toViews(rows: AppointmentFollowup[], patients: Map<string, Patient>): Promise<FollowupLoopView[]> {
  const config = resolveFollowupConfig();
  return Promise.all(
    rows.map(async (row) => {
      const item = row.pendingItemId
        ? await pendingItemRepository.findById(row.pendingItemId).catch(() => undefined)
        : undefined;
      return buildFollowupLoopView(row, {
        patientName: displayName(patients.get(row.patientId)),
        hasOpenTask: Boolean(item && item.status !== 'completed'),
        config,
      });
    })
  );
}

router.get('/', async (req: Request, res: Response) => {
  try {
    const since = new Date(Date.now() - BOARD_LOOKBACK_DAYS * 86_400_000);
    const rows = await appointmentFollowupRepository.listForBoard(since);
    const patients = await patientRepository.findByIds([...new Set(rows.map((r) => r.patientId))]);
    const visible = rows.filter((row) => {
      const patient = patients.get(row.patientId);
      return patient && patientVisibleInScope(req, patient);
    });
    const loops = await toViews(visible, patients);
    res.json({ summary: summarizeFollowupBoard(loops), loops, lookbackDays: BOARD_LOOKBACK_DAYS });
  } catch (error) {
    logger.error('Failed to load appointment follow-up board', error);
    res.status(500).json({ error: 'Failed to load appointment follow-ups' });
  }
});

router.get('/patients/:id', async (req: Request, res: Response) => {
  try {
    const patient = await patientRepository.findById(req.params.id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    const rows = await appointmentFollowupRepository.listForPatient(patient.id);
    res.json({ loops: await toViews(rows, new Map([[patient.id, patient]])) });
  } catch (error) {
    logger.error('Failed to load patient appointment follow-ups', error, { patientId: req.params.id });
    res.status(500).json({ error: 'Failed to load appointment follow-ups' });
  }
});

router.patch('/:id/outcome', requireClinicalStaff, async (req: Request, res: Response) => {
  try {
    const { outcome, reason, note } = (req.body ?? {}) as { outcome?: string; reason?: string; note?: string };
    if (outcome !== 'attended' && outcome !== 'missed') {
      res.status(400).json({ error: 'outcome must be "attended" or "missed"' });
      return;
    }
    const row = await appointmentFollowupRepository.findById(req.params.id);
    const patient = row ? await patientRepository.findById(row.patientId) : undefined;
    if (!row || !patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Follow-up not found' });
      return;
    }

    const updated = await recordAttendanceOutcome({
      followupId: row.id,
      outcome,
      source: 'care_team',
      reason:
        outcome === 'missed' && (APPOINTMENT_BARRIER_REASONS as readonly string[]).includes(reason ?? '')
          ? reason
          : null,
      detail: typeof note === 'string' && note.trim() ? note.trim().slice(0, 300) : null,
      closedBy: req.user?.id ? `user:${req.user.id}` : 'care_team',
    });
    if (!updated) {
      // Already closed (or cancelled) — the state machine refused the edge.
      res.status(409).json({ error: 'This follow-up is already closed.' });
      return;
    }
    const [view] = await toViews([updated], new Map([[patient.id, patient]]));
    res.json({ loop: view });
  } catch (error) {
    logger.error('Failed to record appointment outcome', error, { followupId: req.params.id });
    res.status(500).json({ error: 'Failed to record the outcome' });
  }
});

export const appointmentFollowupRoutes = router;
