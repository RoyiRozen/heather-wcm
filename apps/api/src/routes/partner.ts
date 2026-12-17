/**
 * Partner API (PACE integration, e.g. IntusCare risk-flag enrollment feed).
 *
 * System-to-system JSON endpoints — replaces the manual CSV upload for partner
 * intake. Auth is a per-org API key (header `X-Partner-Api-Key`), mapped to an
 * organizationId via the PARTNER_API_KEYS env var:
 *
 *   PARTNER_API_KEYS='{"<random-key>":"<organizationId>", ...}'
 *
 * Every request is hard-scoped to the key's org: enrollments are stamped with
 * it, updates 404 outside it. Keys never live in the DB; rotating = editing
 * the env var. Endpoints:
 *
 *   POST  /api/partner/enrollments        — batch enroll (risk-flag mapping,
 *                                           TCPA consent attestation required,
 *                                           per-org phone dedup)
 *   PATCH /api/partner/enrollments/:id    — update risk flag / status / context
 *   GET   /api/partner/enrollments/:id    — enrollment status snapshot
 *
 * After each accepted batch, an `enrollment.batch_completed` webhook (HMAC-
 * signed, see lib/partner-webhook.ts) confirms results to the partner system.
 */

import express from 'express';
import { registerPatientParamScopeGuard } from '../middleware/org-scope';
import type { Request, Response, NextFunction } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { normalizePatientPhoneNumber } from '../../../../packages/common/src/phone';
import { db, patients } from '../../../../packages/storage/src/db';
import { and, eq, isNull } from 'drizzle-orm';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { consentRepository } from '../../../../packages/storage/src/repositories/consent-repository';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import {
  mapRiskFlag,
  validateEnrollmentRecord,
  type EnrollmentResult,
  type PartnerEnrollmentRecord,
} from '../lib/partner-enrollment';
import { sendPartnerWebhook } from '../lib/partner-webhook';

const logger = createLogger('partner-api');
const router = express.Router();
// Org isolation (doc 12): every :patientId route on this router 404s for
// scoped users when the patient is outside their organizations.
registerPatientParamScopeGuard(router);


const MAX_BATCH_SIZE = 500;

declare global {
  namespace Express {
    interface Request {
      partnerOrgId?: string;
    }
  }
}

function parsePartnerKeys(): Record<string, string> {
  const raw = process.env.PARTNER_API_KEYS;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  } catch {
    logger.error('PARTNER_API_KEYS is not valid JSON — partner API disabled');
    return {};
  }
}

/** API-key auth: resolves the calling partner's org, else 401/503. */
async function requirePartnerKey(req: Request, res: Response, next: NextFunction) {
  const keys = parsePartnerKeys();
  if (Object.keys(keys).length === 0) {
    res.status(503).json({ error: 'Partner API not configured' });
    return;
  }

  const presented = req.header('X-Partner-Api-Key');
  const orgId = presented ? keys[presented] : undefined;
  if (!orgId) {
    res.status(401).json({ error: 'Invalid partner API key' });
    return;
  }

  // The org must actually exist — a typo'd id in the env var should fail loudly
  // at request time, not silently create orphaned patients.
  const organization = await organizationRepository.getById(orgId);
  if (!organization) {
    logger.error('Partner API key maps to unknown organization', { orgId });
    res.status(503).json({ error: 'Partner API misconfigured' });
    return;
  }

  req.partnerOrgId = orgId;
  next();
}

router.use(express.json({ limit: '2mb' }));
router.use(requirePartnerKey);

/**
 * POST /api/partner/enrollments
 * Body: { enrollments: PartnerEnrollmentRecord[] }
 * Per-record results; the batch never all-or-nothing fails on one bad row.
 */
router.post('/enrollments', async (req: Request, res: Response) => {
  const orgId = req.partnerOrgId!;
  const enrollments = req.body?.enrollments;

  if (!Array.isArray(enrollments) || enrollments.length === 0) {
    res.status(400).json({ error: 'enrollments array is required' });
    return;
  }
  if (enrollments.length > MAX_BATCH_SIZE) {
    res.status(400).json({ error: `Batch too large (max ${MAX_BATCH_SIZE})` });
    return;
  }

  const results: EnrollmentResult[] = [];

  for (const raw of enrollments as PartnerEnrollmentRecord[]) {
    const phoneForEcho = String(raw?.phone ?? '');
    try {
      const validation = validateEnrollmentRecord(raw ?? {});
      if (!validation.ok) {
        results.push({
          externalId: raw?.externalId,
          phone: phoneForEcho,
          status: 'error',
          errors: validation.errors,
        });
        continue;
      }

      const phoneResult = normalizePatientPhoneNumber(raw.phone);
      if (!phoneResult.ok) {
        results.push({
          externalId: raw.externalId,
          phone: phoneForEcho,
          status: 'error',
          errors: [`invalid phone: ${phoneResult.reason}`],
        });
        continue;
      }

      // Per-org dedup: an active (not opted-out) patient with the same phone in
      // THIS org is a duplicate; other orgs' patients are invisible here.
      const existing = await db
        .select({ id: patients.id })
        .from(patients)
        .where(
          and(
            eq(patients.phone, phoneResult.e164),
            eq(patients.organizationId, orgId),
            isNull(patients.optOutAt)
          )
        )
        .limit(1);
      if (existing.length > 0) {
        results.push({
          externalId: raw.externalId,
          phone: phoneResult.e164,
          status: 'duplicate',
          patientId: existing[0].id,
        });
        continue;
      }

      const caseContextObject: Record<string, unknown> = {
        ...(raw.caseContext ?? {}),
        partnerExternalId: raw.externalId,
        enrollmentSource: 'partner_api',
      };

      const patient = await patientRepository.create({
        organizationId: orgId,
        phone: phoneResult.e164,
        firstName: raw.firstName || null,
        lastName: raw.lastName || null,
        email: raw.email || null,
        mrn: raw.mrn || null,
        language: (raw.language === 'es' ? 'es' : 'en') as 'en' | 'es',
        riskScore: mapRiskFlag(raw.riskFlag) as any,
        primaryDiagnosis: raw.primaryDiagnosis || null,
        conditionRoute: (raw.conditionRoute === 'hf' ? 'hf' : 'general') as any,
        baselineWeightLbs:
          raw.baselineWeightLbs !== undefined && raw.baselineWeightLbs !== null
            ? String(raw.baselineWeightLbs)
            : undefined,
        caseContext: JSON.stringify(caseContextObject),
        consentedAt: raw.consent?.grantedAt ? new Date(raw.consent.grantedAt) : new Date(),
      });

      // TCPA consent audit trail — the attestation that authorizes outbound
      // voice/SMS. Validation already required consent.tcpaVoiceSms === true.
      await consentRepository.record({
        patientId: patient.id,
        type: 'tcpa_voice_sms',
        version: 'v1',
        grantedAt: raw.consent?.grantedAt ? new Date(raw.consent.grantedAt) : new Date(),
        source: raw.consent?.source || 'import',
        metadata: { via: 'partner_api', organizationId: orgId, externalId: raw.externalId ?? null },
      });

      results.push({
        externalId: raw.externalId,
        phone: phoneResult.e164,
        status: 'created',
        patientId: patient.id,
      });
    } catch (error) {
      logger.error('Partner enrollment record failed', error, {
        orgId,
        externalId: raw?.externalId,
      });
      results.push({
        externalId: raw?.externalId,
        phone: phoneForEcho,
        status: 'error',
        errors: ['internal error creating enrollment'],
      });
    }
  }

  const summary = {
    total: results.length,
    created: results.filter((r) => r.status === 'created').length,
    duplicate: results.filter((r) => r.status === 'duplicate').length,
    error: results.filter((r) => r.status === 'error').length,
  };

  logger.info('Partner enrollment batch processed', { orgId, ...summary });

  // Enrollment-confirmation webhook (fire before responding so the delivery
  // outcome can be reported in the response; sender never throws).
  const webhook = await sendPartnerWebhook(orgId, 'enrollment.batch_completed', {
    summary,
    results,
  });

  res.status(summary.error === results.length ? 422 : 201).json({
    summary,
    results,
    webhook,
  });
});

/**
 * PATCH /api/partner/enrollments/:patientId
 * Update risk flag / diagnosis / caseContext / opt-out for an enrolled patient.
 */
router.patch('/enrollments/:patientId', async (req: Request, res: Response) => {
  const orgId = req.partnerOrgId!;
  const { patientId } = req.params;

  try {
    const patient = await patientRepository.findById(patientId);
    if (!patient || patient.organizationId !== orgId) {
      res.status(404).json({ error: 'Enrollment not found' });
      return;
    }

    const { riskFlag, primaryDiagnosis, caseContext, optOut } = req.body ?? {};
    const updates: Record<string, unknown> = { updatedAt: new Date() };

    if (riskFlag !== undefined) {
      const mapped = mapRiskFlag(riskFlag);
      if (!mapped) {
        res.status(400).json({ error: `unrecognized riskFlag '${riskFlag}'` });
        return;
      }
      updates.riskScore = mapped;
    }
    if (primaryDiagnosis !== undefined) updates.primaryDiagnosis = primaryDiagnosis || null;
    if (caseContext !== undefined && typeof caseContext === 'object') {
      let existingContext: Record<string, unknown> = {};
      if (patient.caseContext) {
        try {
          existingContext = JSON.parse(patient.caseContext);
        } catch {
          /* keep {} */
        }
      }
      updates.caseContext = JSON.stringify({ ...existingContext, ...caseContext });
    }
    if (optOut === true && !patient.optOutAt) {
      updates.optOutAt = new Date();
      updates.optOutChannel = 'partner_api'.slice(0, 20);
    }

    const rows = await db
      .update(patients)
      .set(updates as any)
      .where(eq(patients.id, patientId))
      .returning();

    const updated = rows[0];
    logger.info('Partner enrollment updated', {
      orgId,
      patientId,
      fields: Object.keys(updates),
    });

    const webhook = await sendPartnerWebhook(orgId, 'enrollment.patient_updated', {
      patientId,
      updatedFields: Object.keys(updates).filter((k) => k !== 'updatedAt'),
    });

    res.json({
      patientId: updated.id,
      riskScore: updated.riskScore,
      optedOut: !!updated.optOutAt,
      updatedAt: updated.updatedAt,
      webhook,
    });
  } catch (error) {
    logger.error('Partner enrollment update failed', error, { orgId, patientId });
    res.status(500).json({ error: 'Failed to update enrollment' });
  }
});

/**
 * GET /api/partner/enrollments/:patientId
 * Lightweight status snapshot (no clinical content).
 */
router.get('/enrollments/:patientId', async (req: Request, res: Response) => {
  const orgId = req.partnerOrgId!;
  const { patientId } = req.params;

  try {
    const patient = await patientRepository.findById(patientId);
    if (!patient || patient.organizationId !== orgId) {
      res.status(404).json({ error: 'Enrollment not found' });
      return;
    }

    res.json({
      patientId: patient.id,
      riskScore: patient.riskScore,
      onboardingStatus: patient.onboardingStatus,
      optedOut: !!patient.optOutAt,
      enrolledAt: patient.createdAt,
      updatedAt: patient.updatedAt,
    });
  } catch (error) {
    logger.error('Partner enrollment status failed', error, { orgId, patientId });
    res.status(500).json({ error: 'Failed to fetch enrollment' });
  }
});

export default router;
