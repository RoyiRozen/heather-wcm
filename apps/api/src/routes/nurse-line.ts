/**
 * Nurse line routes (FEATURE_NURSE_LIVE_CALLS, 2026-11-08).
 *
 * Twilio callbacks, mounted at /api/voice/nurse-line (signature-checked like the
 * other voice webhooks). `callSid` in the query is always the PATIENT's call:
 *   POST /hold-wait     conference waitUrl: hold music (+ the restart backstop)
 *   POST /screen        a nurse answered: "MedComm patient call for Maria R. Press 1"
 *   POST /accept        the nurse's key press; the first "1" joins the patient
 *   POST /nurse-status  a nurse leg's status; all legs ended = Heather takes over
 *
 * Staff API, mounted at /api/nurse-line:
 *   GET  /status                   { enabled }
 *   GET  /patients/:patientId      switch + whether the org has numbers + last call
 *   PUT  /patients/:patientId      { on: boolean } (clinical staff, org-scoped)
 *   GET  /orgs/:orgId              the org's nurse numbers (admin)
 *   PUT  /orgs/:orgId              { numbers: [{ name, phone }] } (admin; [] clears)
 *
 * Handlers are exported so tests can call them with fake req/res. Logs ids and
 * counts only, never a phone number.
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { nurseLineRepository } from '../../../../packages/storage/src/repositories/nurse-line-repository';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import {
  systemSettingsRepository,
  type NurseLineNumber,
} from '../../../../packages/storage/src/repositories/system-settings-repository';
import type { NurseLineCall } from '../../../../packages/storage/src/schema';
import { isFeatureEnabled } from '../lib/feature-flags';
import {
  acceptNurseLeg,
  nurseScreen,
  onHoldWait,
  onNurseLegStatus,
} from '../lib/nurse-line/runner';
import { buildHangupTwiml, buildHoldWaitTwiml, nurseLineHoldSeconds } from '../lib/nurse-line/twiml';
import { requireAdmin, requireAuth, requireClinicalStaff } from '../middleware/auth';
import { patientVisibleInScope, patientWritableInScope, resolveOrgScope } from '../middleware/org-scope';
import { twilioWebhookRateLimit } from '../middleware/rate-limit';
import { requireTwilioSignature } from '../middleware/twilio-signature';

const logger = createLogger('nurse-line-routes');

const enabled = () => isFeatureEnabled('FEATURE_NURSE_LIVE_CALLS');
const field = (req: Request, key: string): string =>
  String((req.body && req.body[key]) ?? (req.query && req.query[key]) ?? '').trim();
const sendXml = (res: Response, xml: string) => res.type('text/xml').send(xml);

/* ------------------------------------------------------------------ */
/* Twilio callbacks                                                    */
/* ------------------------------------------------------------------ */

export async function holdWaitHandler(req: Request, res: Response): Promise<void> {
  const patientCallSid = String(req.query.callSid ?? '');
  if (patientCallSid) void onHoldWait(patientCallSid);
  sendXml(res, buildHoldWaitTwiml());
}

export async function screenHandler(req: Request, res: Response): Promise<void> {
  const patientCallSid = String(req.query.callSid ?? '');
  if (!enabled() || !patientCallSid) {
    sendXml(res, buildHangupTwiml());
    return;
  }
  sendXml(res, await nurseScreen(patientCallSid));
}

export async function acceptHandler(req: Request, res: Response): Promise<void> {
  const patientCallSid = String(req.query.callSid ?? '');
  if (!enabled() || !patientCallSid) {
    sendXml(res, buildHangupTwiml());
    return;
  }
  sendXml(
    res,
    await acceptNurseLeg({
      patientCallSid,
      nurseCallSid: field(req, 'CallSid') || null,
      digits: field(req, 'Digits') || null,
      nursePhone: field(req, 'To') || field(req, 'Called') || null,
    })
  );
}

export async function nurseStatusHandler(req: Request, res: Response): Promise<void> {
  const patientCallSid = String(req.query.callSid ?? '');
  if (enabled() && patientCallSid) {
    await onNurseLegStatus({
      patientCallSid,
      nurseCallSid: field(req, 'CallSid') || null,
      callStatus: field(req, 'CallStatus') || null,
    });
  }
  res.sendStatus(200);
}

export const nurseLineVoiceRoutes = express.Router();
nurseLineVoiceRoutes.post('/hold-wait', requireTwilioSignature, twilioWebhookRateLimit, holdWaitHandler);
nurseLineVoiceRoutes.post('/screen', requireTwilioSignature, twilioWebhookRateLimit, screenHandler);
nurseLineVoiceRoutes.post('/accept', requireTwilioSignature, twilioWebhookRateLimit, acceptHandler);
nurseLineVoiceRoutes.post('/nurse-status', requireTwilioSignature, twilioWebhookRateLimit, nurseStatusHandler);

/* ------------------------------------------------------------------ */
/* Staff API                                                           */
/* ------------------------------------------------------------------ */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_NURSE_LINE_NUMBERS = 10;

/** The last nurse-line call, as fixed words for the profile card. */
export interface NurseLineLastCall {
  outcome: 'ringing' | 'nurse' | 'heather' | 'patient_left' | 'voicemail';
  at: string;
  nurseLast4: string | null;
  secondsOnHold: number | null;
}

export function toLastCall(row: NurseLineCall | null): NurseLineLastCall | null {
  if (!row) return null;
  const outcome = row.state === 'connected' ? 'nurse' : row.state;
  const decidedAt = row.connectedAt ?? (row.state === 'ringing' ? null : row.updatedAt);
  return {
    outcome,
    at: row.createdAt.toISOString(),
    nurseLast4: row.connectedNurseLast4 ?? null,
    secondsOnHold: decidedAt ? Math.max(0, Math.round((decidedAt.getTime() - row.createdAt.getTime()) / 1000)) : null,
  };
}

/** Validate and normalize the org's nurse numbers. */
export function normalizeNurseNumbers(input: unknown): { numbers: NurseLineNumber[] } | { error: string } {
  if (!Array.isArray(input)) return { error: 'numbers must be a list (empty clears the nurse line)' };
  if (input.length > MAX_NURSE_LINE_NUMBERS) return { error: `At most ${MAX_NURSE_LINE_NUMBERS} numbers` };
  const numbers: NurseLineNumber[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    const n = (raw ?? {}) as Record<string, unknown>;
    if (typeof n.phone !== 'string' || !n.phone.trim()) return { error: 'Each nurse needs a phone number' };
    const digits = n.phone.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) return { error: 'Each phone number needs 10 to 15 digits' };
    const phone = digits.length === 10 ? `+1${digits}` : digits.length === 11 && digits.startsWith('1') ? `+${digits}` : `+${digits}`;
    if (seen.has(phone)) continue;
    seen.add(phone);
    numbers.push({ name: typeof n.name === 'string' ? n.name.trim().slice(0, 80) : '', phone });
  }
  return { numbers };
}

export function statusHandler(_req: Request, res: Response): void {
  res.json({ enabled: enabled(), holdSeconds: nurseLineHoldSeconds() });
}

export async function getPatientNurseLineHandler(req: Request, res: Response): Promise<void> {
  try {
    if (!enabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const patient = await patientRepository.findById(req.params.patientId);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    const [on, numbers, last] = await Promise.all([
      nurseLineRepository.isEnabledForPatient(patient.id),
      patient.organizationId ? systemSettingsRepository.getNurseLineForOrg(patient.organizationId) : Promise.resolve([]),
      nurseLineRepository.latestForPatient(patient.id),
    ]);
    res.json({
      enabled: true,
      on,
      orgHasNumbers: numbers.length > 0,
      numberCount: numbers.length,
      holdSeconds: nurseLineHoldSeconds(),
      lastCall: toLastCall(last),
    });
  } catch (error) {
    logger.error('Failed to read the nurse line for a patient', error);
    res.status(500).json({ error: 'Failed to read the nurse line' });
  }
}

export async function putPatientNurseLineHandler(req: Request, res: Response): Promise<void> {
  try {
    if (!enabled()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    if (typeof req.body?.on !== 'boolean') {
      res.status(400).json({ error: 'on must be true or false' });
      return;
    }
    const patient = await patientRepository.findById(req.params.patientId);
    if (!patient || !patientVisibleInScope(req, patient) || !patientWritableInScope(req.orgScope?.organizationIds, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    await nurseLineRepository.setForPatient(patient.id, req.body.on, req.user?.id ?? null);
    logger.info('Nurse line switch changed', {
      callflowEvent: 'nurse_line.switch',
      patientId: patient.id,
      on: req.body.on,
      changedBy: req.user?.id ?? null,
    });
    res.json({ success: true, on: req.body.on });
  } catch (error) {
    logger.error('Failed to change the nurse line switch', error);
    res.status(500).json({ error: 'Failed to change the nurse line switch' });
  }
}

async function knownOrgId(req: Request, res: Response): Promise<string | null> {
  const orgId = String(req.params.orgId ?? '');
  if (!UUID_RE.test(orgId)) {
    res.status(400).json({ error: 'Invalid organization id' });
    return null;
  }
  const org = await organizationRepository.getById(orgId);
  if (!org) {
    res.status(404).json({ error: 'Organization not found' });
    return null;
  }
  return orgId;
}

export async function getOrgNurseLineHandler(req: Request, res: Response): Promise<void> {
  try {
    const orgId = await knownOrgId(req, res);
    if (!orgId) return;
    res.json({ organizationId: orgId, enabled: enabled(), numbers: await systemSettingsRepository.getNurseLineForOrg(orgId) });
  } catch (error) {
    logger.error('Failed to read the nurse line numbers', error);
    res.status(500).json({ error: 'Failed to read the nurse line numbers' });
  }
}

export async function putOrgNurseLineHandler(req: Request, res: Response): Promise<void> {
  try {
    const orgId = await knownOrgId(req, res);
    if (!orgId) return;
    const parsed = normalizeNurseNumbers(req.body?.numbers);
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    await systemSettingsRepository.setNurseLineForOrg(orgId, parsed.numbers, req.user?.id);
    logger.info('Nurse line numbers updated', { organizationId: orgId, count: parsed.numbers.length, updatedBy: req.user?.id ?? null });
    res.json({ success: true, organizationId: orgId, numbers: parsed.numbers });
  } catch (error) {
    logger.error('Failed to update the nurse line numbers', error);
    res.status(500).json({ error: 'Failed to update the nurse line numbers' });
  }
}

export const nurseLineRoutes = express.Router();
nurseLineRoutes.get('/status', statusHandler);
nurseLineRoutes.get('/patients/:patientId', requireAuth, resolveOrgScope, requireClinicalStaff, getPatientNurseLineHandler);
nurseLineRoutes.put('/patients/:patientId', requireAuth, resolveOrgScope, requireClinicalStaff, putPatientNurseLineHandler);
nurseLineRoutes.get('/orgs/:orgId', requireAuth, requireAdmin, getOrgNurseLineHandler);
nurseLineRoutes.put('/orgs/:orgId', requireAuth, requireAdmin, putOrgNurseLineHandler);
