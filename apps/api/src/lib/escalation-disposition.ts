/**
 * One-tap disposition confirm (Laura's units, Wave 4).
 *
 * The care team accepts Heather's recommended destination or overrides it with
 * another care-map entry. Records `actualDisposition` (+ the care-map row and
 * who/when) and leaves `recommendedDisposition` untouched — the divergence is
 * training data. With FEATURE_VERIFICATION_CALLBACK on, this also arms the
 * verification loop (verificationState none → action_window) through the
 * single chokepoint in packages/triage/src/escalation-verification.ts.
 *
 * Mounted by routes/dashboard.ts as
 *   PATCH /api/escalations/:id/disposition  (requireAuth + resolveOrgScope)
 * Body: { actualDisposition: care_setting_type, careSettingId?: uuid }
 *
 * Kept out of dashboard.ts so it can be unit-tested with fake req/res.
 */

import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { careSettingRepository } from '../../../../packages/storage/src/repositories/care-setting-repository';
import { CARE_SETTING_TYPES } from '../../../../packages/storage/src/repositories/care-setting-repository';
import type { CareSettingType } from '../../../../packages/storage/src/db';
import {
  confirmOutcome,
  enterActionWindow,
  isDispositionOutcome,
} from '../../../../packages/triage/src/escalation-verification';
import { patientVisibleInScope } from '../middleware/org-scope';

const logger = createLogger('escalation-disposition');

export async function confirmEscalationDispositionHandler(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const { actualDisposition, careSettingId } = (req.body ?? {}) as {
      actualDisposition?: unknown;
      careSettingId?: unknown;
    };
    if (
      typeof actualDisposition !== 'string' ||
      !(CARE_SETTING_TYPES as readonly string[]).includes(actualDisposition)
    ) {
      res.status(400).json({ error: `actualDisposition must be one of ${CARE_SETTING_TYPES.join(', ')}` });
      return;
    }
    if (careSettingId !== undefined && careSettingId !== null && typeof careSettingId !== 'string') {
      res.status(400).json({ error: 'careSettingId must be a string when provided' });
      return;
    }

    const existing = await escalationRepository.findById(id);
    if (!existing) {
      res.status(404).json({ error: 'Escalation not found' });
      return;
    }
    const patient = await patientRepository.findById(existing.patientId);
    if (!patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Escalation not found' });
      return;
    }

    // A care-map id, when given, must belong to the patient's org and match the type.
    let resolvedCareSettingId: string | null = null;
    if (typeof careSettingId === 'string') {
      const setting = await careSettingRepository.findById(careSettingId);
      if (
        !setting ||
        setting.settingType !== actualDisposition ||
        (patient?.organizationId && setting.organizationId !== patient.organizationId)
      ) {
        res.status(400).json({ error: 'careSettingId does not match the disposition or organization' });
        return;
      }
      resolvedCareSettingId = setting.id;
    }

    const updated = await escalationRepository.setActualDisposition(id, {
      actualDisposition: actualDisposition as CareSettingType,
      actualCareSettingId: resolvedCareSettingId,
      userId: req.user?.id ?? null,
    });
    if (!updated) {
      res.status(404).json({ error: 'Escalation not found' });
      return;
    }

    // Arm the verification loop (single chokepoint; no-op with the flag off).
    const verification = await enterActionWindow(updated, { userId: req.user?.id ?? null });
    const escalation = (await escalationRepository.findById(id)) ?? updated;
    res.json({
      ...escalation,
      accepted: existing.recommendedDisposition
        ? existing.recommendedDisposition === actualDisposition
        : null,
      verification,
    });
  } catch (error) {
    logger.error('Error confirming escalation disposition', error);
    res.status(500).json({ error: 'Failed to confirm escalation disposition' });
  }
}

/**
 * PATCH /api/escalations/:id/verify — care team records what happened at the
 * arranged destination (dispositionConfirmedVia='care_team'). Goes through the
 * verification chokepoint: → confirmed (linked items verified) or → exception
 * when the outcome contradicts the plan. Body: { outcome, note? }.
 * With FEATURE_VERIFICATION_CALLBACK off the loop was never armed, so this
 * reports `ignored` (state none) — the disposition outcome itself is still
 * recorded on the row so the pack can count it.
 */
export async function verifyEscalationOutcomeHandler(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const { outcome, note } = (req.body ?? {}) as { outcome?: unknown; note?: unknown };
    if (!isDispositionOutcome(outcome)) {
      res.status(400).json({
        error: 'outcome must be one of seen_same_day, treat_and_release, admitted, no_show, resolved_no_visit',
      });
      return;
    }
    if (note !== undefined && note !== null && typeof note !== 'string') {
      res.status(400).json({ error: 'note must be a string when provided' });
      return;
    }
    const existing = await escalationRepository.findById(id);
    if (!existing) {
      res.status(404).json({ error: 'Escalation not found' });
      return;
    }
    const patient = await patientRepository.findById(existing.patientId);
    if (!patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Escalation not found' });
      return;
    }

    let result: Awaited<ReturnType<typeof confirmOutcome>>;
    if (existing.verificationState === 'action_window' || existing.verificationState === 'confirmation_due') {
      result = await confirmOutcome(id, {
        outcome,
        via: 'care_team',
        note: typeof note === 'string' ? note.trim() || null : null,
      });
    } else {
      // Loop not armed (flag off) or already settled: still record the outcome.
      await escalationRepository.setDispositionOutcome(id, { outcome, confirmedVia: 'care_team' });
      result = { status: 'ignored', state: existing.verificationState, reason: `not_open:${existing.verificationState}` };
    }
    const escalation = (await escalationRepository.findById(id)) ?? existing;
    res.json({ ...escalation, verification: result });
  } catch (error) {
    logger.error('Error recording escalation outcome', error);
    res.status(500).json({ error: 'Failed to record escalation outcome' });
  }
}
