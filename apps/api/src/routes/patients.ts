/**
 * Patients API Routes
 * Public API endpoints for patient management
 */

import express from 'express';
import patientNavigationRoutes from './patient-navigation';
import type { Request, Response } from 'express';
import multer from 'multer';
import { createLogger } from '../../../../packages/common/src/logger';
import { normalizePatientPhoneNumber } from '../../../../packages/common/src/phone';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { hfPatientProfileRepository } from '../../../../packages/storage/src/repositories/hf-patient-profile-repository';
import { messageRepository } from '../../../../packages/storage/src/repositories/message-repository';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { clinicalConcernRepository } from '../../../../packages/storage/src/repositories/clinical-concern-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { aiInteractionRepository } from '../../../../packages/storage/src/repositories/ai-interaction-repository';
import { callRecordRepository } from '../../../../packages/storage/src/repositories/call-record-repository';
import { patientStatusSummaryRepository } from '../../../../packages/storage/src/repositories/patient-status-summary-repository';
import { patientCallSummaryRepository } from '../../../../packages/storage/src/repositories/patient-call-summary-repository';
import {
  isValidBillingMonth,
  patientBillingRepository,
} from '../../../../packages/storage/src/repositories/patient-billing-repository';
import { currentBillingMonth, generatePatientBillingMonth } from '../lib/ccm-billing';
import { getPilotOrgSlug, isFeatureEnabled } from '../lib/feature-flags';
import { assignDefaultJourneyForOrg, type DefaultJourneyResult } from '../lib/default-journey';
import { ED_DIAGNOSIS_KEYS, isEdDiagnosisKey, scoreCallComprehension } from '../lib/ed-diagnosis-modules';
import { validateWoundDetailsInput } from '../lib/wound-care/wound-details';
import { teachBackRepository } from '../../../../packages/storage/src/repositories/teach-back-repository';
import { systemSettingsRepository } from '../../../../packages/storage/src/repositories/system-settings-repository';
import { createEmailClient } from '../../../../packages/transport/src/email-client';
import { isPatientStatusSummaryEnabled } from '../../../../packages/triage/src/patient-status-summary';
import { requireAdmin, requireAuth, requireClinicalStaff } from '../middleware/auth';
import { resolveOrgScope, patientVisibleInScope, registerPatientParamScopeGuard, isPlatformRole, scopeOrgIds } from '../middleware/org-scope';
import { eq, like, ilike, or, and, sql, desc, asc, min, inArray } from 'drizzle-orm';
import { db, patients, patientProtocols, scheduledProtocolTouchpoints, phoneNumberChanges } from '../../../../packages/storage/src/db';
import { parseDischargeSummaryWithSuggestions } from '../lib/discharge-parser';
import { findScopedDischargeMatches } from '../lib/discharge-matches';
import { syncDischargeMedicationsBestEffort } from '../lib/discharge-medication-sync';
import { carryOwnedKeysForPatch, caseContextObject } from '../lib/discharge-summary-apply';
import { gatherMedicineReferenceBestEffort } from '../lib/medicine-reference';
import posthog from '../lib/posthog';
import { payerOfRecordFor, validateCoverageUpdate } from '../lib/coverage-update-validation';
import { PILOT_PAYERS } from './dashboard';
import { patientDischargeDocumentHandler } from './patient-discharge-document';
import {
  RESTART_JOURNEY_CONFIRMATION,
  RESTART_JOURNEY_REASON_MAX,
  restartPatientJourney,
} from '../lib/restart-journey';
import { patientJourneyRestartRepository } from '../../../../packages/storage/src/repositories/patient-journey-restart-repository';
import {
  OUTREACH_STOP_CONFIRMATION,
  OUTREACH_STOP_REASON_MAX,
  getPatientOutreachStop,
  resumePatientOutreach,
  stopPatientOutreach,
} from '../lib/patient-outreach-stop';
import { sendIfOutreachStopped } from '../lib/contact-refusal';

const logger = createLogger('patients-api');
const router = express.Router();
// Org isolation (doc 12): every :patientId route on this router 404s for
// scoped users when the patient is outside their organizations.
registerPatientParamScopeGuard(router);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
});

let emailClient: ReturnType<typeof createEmailClient> | undefined;
try {
  emailClient = createEmailClient();
} catch (error) {
  logger.warn('Failed to initialize email client', {
    error: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
  });
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Shadow-billing refresh is bounded — pilot scale is ~50 patients; this is a
// guard against unbounded recompute loops, not a pagination scheme.
const MAX_BILLING_REFRESH_PATIENTS = 200;

function normalizeEmailAddress(
  value: unknown,
  fieldName = 'email'
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;

  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return null;

  if (!EMAIL_REGEX.test(normalized)) {
    throw new Error(`Invalid ${fieldName} address`);
  }

  return normalized;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildMedCommEmailHtml({
  patientName,
  subject,
  body,
  senderDisplay,
}: {
  patientName: string;
  subject: string;
  body: string;
  senderDisplay: string;
}): string {
  const safeSubject = escapeHtml(subject);
  const safePatientName = escapeHtml(patientName);
  const safeSenderDisplay = escapeHtml(senderDisplay);
  const bodyBlocks = body
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map(
      (paragraph) =>
        `<p style="margin:0 0 16px;line-height:1.6;color:#1f2937;">${escapeHtml(paragraph).replace(/\n/g, '<br />')}</p>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
  <body style="margin:0;padding:32px;background:#f5f3ff;font-family:Arial,sans-serif;">
    <div style="max-width:640px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:20px;overflow:hidden;">
      <div style="padding:24px 28px;background:linear-gradient(135deg,#6a7ec9 0%,#d9a7b0 100%);color:#ffffff;">
        <div style="font-size:12px;letter-spacing:0.18em;text-transform:uppercase;opacity:0.9;">MedComm</div>
        <h1 style="margin:12px 0 0;font-size:24px;line-height:1.3;">${safeSubject}</h1>
      </div>
      <div style="padding:28px;">
        <p style="margin:0 0 16px;line-height:1.6;color:#1f2937;">Hello ${safePatientName},</p>
        ${bodyBlocks}
        <div style="margin-top:24px;padding-top:20px;border-top:1px solid #e5e7eb;color:#6b7280;font-size:13px;line-height:1.6;">
          Sent by ${safeSenderDisplay} via MedComm.
        </div>
      </div>
    </div>
  </body>
</html>`;
}

function computeAgeFromDob(dob?: string): number | undefined {
  if (!dob) return undefined;

  const parsed = new Date(dob);
  if (Number.isNaN(parsed.getTime())) return undefined;

  const today = new Date();
  let age = today.getFullYear() - parsed.getFullYear();
  const monthDiff = today.getMonth() - parsed.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < parsed.getDate())) {
    age -= 1;
  }

  if (age < 0 || age > 120) return undefined;
  return age;
}

/** Feature visibility probe for the dashboard. Always answers; disabled is inert UI. */
router.get('/ed-transitions-status', (_req: Request, res: Response) => {
  res.json({ enabled: isFeatureEnabled('FEATURE_ED_TRANSITIONS') });
});

/**
 * Wound care ED protocol probe (FEATURE_WOUND_CARE_PROTOCOL). Shows the
 * "Wound care" variant on the enrollment ED tile. Which sites may actually
 * use it is enforced at assignment (config/wound-care-sites.json).
 */
router.get('/wound-care-status', (_req: Request, res: Response) => {
  res.json({ enabled: isFeatureEnabled('FEATURE_WOUND_CARE_PROTOCOL') });
});

// Apply authentication to all routes.
// requireClinicalStaff (P1): B2C 'patient'/'caregiver' accounts from self-serve
// signup must never reach the clinician patient APIs — they use /api/signup.
router.use(requireAuth);
router.use(requireClinicalStaff);
// Org isolation (PACE tenancy): staff with org memberships only see their
// orgs' patients; legacy org-less staff remain unscoped (see org-scope.ts).
router.use(resolveOrgScope);
router.use('/:id/navigation-outcomes', patientNavigationRoutes);

/**
 * POST /api/patients/discharge-preview
 * Parse an uploaded discharge file before patient creation and return suggested fields.
 */
router.post('/discharge-preview', upload.single('file'), async (req: Request & { file?: Express.Multer.File }, res: Response) => {
  try {
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'A discharge summary file is required' });
      return;
    }

    const { parsed, suggestions, extraction } = await parseDischargeSummaryWithSuggestions(file);
    // Org isolation (PLAN 3.13): duplicate matches stay inside the user's orgs.
    const matches = await findScopedDischargeMatches(parsed, scopeOrgIds(req));

    res.json({
      success: true,
      parsed,
      suggestions,
      matches,
      // Non-fatal extraction diagnostics (e.g. "OCR unavailable", OpenAI auth
      // failures). The enrollment page shows these instead of a silent empty
      // form when nothing could be auto-filled.
      extraction,
    });
  } catch (error) {
    logger.error('Error previewing discharge summary', error);
    res.status(500).json({
      error: 'Failed to parse discharge summary',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
    });
  }
});

/**
 * GET /api/patients
 * List all patients with pagination, search, and filtering
 */
router.get('/', async (req: Request, res: Response) => {
  try {
    // Parse query parameters
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string) || 100));
    const offset = (page - 1) * limit;

    // Search parameters
    const search = (req.query.search as string)?.trim() || '';
    const phone = (req.query.phone as string)?.trim() || '';
    const mrn = (req.query.mrn as string)?.trim() || '';

    // Filter parameters
    const diseasePhase = req.query.diseasePhase as string;
    const riskScore = req.query.riskScore as string;
    const onboardingStatus = req.query.onboardingStatus as string;
    const language = req.query.language as string;
    // active = opted-in (no opt-out on file); inactive = opted out.
    // (There is no isActive column; opt-out state is the meaningful active flag.)
    const status = req.query.status as string;

    // Sort parameters
    const sortBy = (req.query.sortBy as string) || 'createdAt';
    const sortOrder = (req.query.sortOrder as string)?.toLowerCase() === 'asc' ? 'asc' : 'desc';

    logger.info('Listing patients', {
      page,
      limit,
      search,
      diseasePhase,
      riskScore,
      sortBy,
      sortOrder,
      userId: req.user?.id
    });

    // Build WHERE conditions
    const conditions: any[] = [];

    // Search by name or phone. Case-insensitive, and the full name matches too
    // ("oliver twist" used to find nothing: each name field was compared alone,
    // case-sensitively).
    if (search) {
      const pattern = `%${search}%`;
      conditions.push(
        or(
          ilike(patients.firstName, pattern),
          ilike(patients.lastName, pattern),
          sql`(coalesce(${patients.firstName}, '') || ' ' || coalesce(${patients.lastName}, '')) ILIKE ${pattern}`,
          like(patients.phone, pattern),
          ilike(patients.email, pattern),
          ilike(patients.mrn, pattern)
        )
      );
    }

    // Specific filters
    if (phone) {
      conditions.push(like(patients.phone, `%${phone}%`));
    }
    if (mrn) {
      conditions.push(eq(patients.mrn, mrn));
    }
    if (diseasePhase) {
      conditions.push(eq(patients.diseasePhase, diseasePhase as any));
    }
    if (riskScore) {
      conditions.push(eq(patients.riskScore, riskScore as any));
    }
    if (onboardingStatus) {
      conditions.push(eq(patients.onboardingStatus, onboardingStatus as any));
    }
    if (language) {
      conditions.push(eq(patients.language, language as any));
    }
    if (status === 'active') {
      conditions.push(sql`${patients.optOutAt} IS NULL`);
    } else if (status === 'inactive') {
      conditions.push(sql`${patients.optOutAt} IS NOT NULL`);
    }

    // Org isolation: scoped users only see their orgs' patients. Applied in
    // BOTH the page query and the count query (same conditions array).
    // Empty scope (isolation on, user unassigned) matches nothing.
    const scopedOrgIds = req.orgScope?.organizationIds;
    if (scopedOrgIds) {
      conditions.push(
        scopedOrgIds.length === 0 ? sql`false` : inArray(patients.organizationId, scopedOrgIds)
      );
    }

    // Apply sorting
    const sortColumn = {
      createdAt: patients.createdAt,
      firstName: patients.firstName,
      lastName: patients.lastName,
      dischargeDate: patients.dischargeDate,
      riskScore: patients.riskScore,
      trustLevel: patients.trustLevel,
    }[sortBy] || patients.createdAt;

    const orderByClause = sortOrder === 'asc' ? asc(sortColumn) : desc(sortColumn);

    // Build and execute queries
    const baseQuery = db.select().from(patients);
    const queryWithFilters = conditions.length > 0
      ? baseQuery.where(sql.join(conditions, sql` AND `))
      : baseQuery;

    const countQueryBase = db
      .select({ count: sql<number>`count(*)` })
      .from(patients);

    const countQueryWithFilters = conditions.length > 0
      ? countQueryBase.where(sql.join(conditions, sql` AND `))
      : countQueryBase;

    const [patientsResult, countResult] = await Promise.all([
      queryWithFilters.orderBy(orderByClause).limit(limit).offset(offset),
      countQueryWithFilters
    ]);

    const total = Number(countResult[0]?.count || 0);
    const totalPages = Math.ceil(total / limit);

    logger.info('Retrieved patients', {
      count: patientsResult.length,
      total,
      page,
      totalPages
    });

    // Get next scheduled touchpoint date for each patient
    // For patients with active protocols: show next pending touchpoint
    // For patients with completed protocols: show when protocol started (most recent)
    const patientIds = patientsResult.map(p => p.id);
    const nextScheduledMap = new Map<string, Date>();
    if (patientIds.length > 0) {
      try {
        // Next pending touchpoint per patient (active protocols)
        const pendingResults = await db
          .select({
            patientId: patientProtocols.patientId,
            nextAt: min(scheduledProtocolTouchpoints.scheduledAt),
          })
          .from(scheduledProtocolTouchpoints)
          .innerJoin(patientProtocols, eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id))
          .where(
            and(
              eq(scheduledProtocolTouchpoints.status, 'pending'),
              eq(patientProtocols.status, 'active'),
              inArray(patientProtocols.patientId, patientIds)
            )
          )
          .groupBy(patientProtocols.patientId);

        for (const row of pendingResults) {
          if (row.patientId && row.nextAt) {
            nextScheduledMap.set(row.patientId, row.nextAt as Date);
          }
        }

        // For patients without pending touchpoints, use most recent active/paused protocol start date
        const remainingIds = patientIds.filter(id => !nextScheduledMap.has(id));
        if (remainingIds.length > 0) {
          const recentProtocols = await db
            .select({
              patientId: patientProtocols.patientId,
              startDate: sql<Date>`MAX(${patientProtocols.startDate})`,
            })
            .from(patientProtocols)
            .where(
              and(
                inArray(patientProtocols.patientId, remainingIds),
                sql`${patientProtocols.status} != 'cancelled'`
              )
            )
            .groupBy(patientProtocols.patientId);

          for (const row of recentProtocols) {
            if (row.patientId && row.startDate) {
              nextScheduledMap.set(row.patientId, row.startDate as Date);
            }
          }
        }
      } catch (err) {
        logger.error('Failed to fetch next scheduled touchpoints', err);
      }
    }

    // Map patients data
    const patientsData = patientsResult.map(p => ({
      id: p.id,
      firstName: p.firstName,
      lastName: p.lastName,
      phone: p.phone,
      email: p.email,
      mrn: p.mrn,
      language: p.language,
      diseasePhase: p.diseasePhase,
      dischargeDate: p.dischargeDate,
      baselineWeightLbs: p.baselineWeightLbs,
      riskScore: p.riskScore,
      onboardingStatus: p.onboardingStatus,
      trustLevel: p.trustLevel,
      status: p.status,
      nextScheduledAt: nextScheduledMap.get(p.id) || null,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      consentedAt: p.consentedAt,
    }));

    // For backward compatibility: if no query params, return array directly (legacy format)
    const hasQueryParams = req.query.page || req.query.limit || search || phone || mrn ||
                          diseasePhase || riskScore || onboardingStatus || language || status ||
                          req.query.sortBy || req.query.sortOrder;

    if (!hasQueryParams) {
      // Legacy format: return array directly for backward compatibility with existing frontend
      res.json(patientsData);
    } else {
      // New format: return object with pagination metadata
      res.json({
        patients: patientsData,
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasNext: page < totalPages,
          hasPrev: page > 1,
        },
      });
    }
  } catch (error) {
    logger.error('Error listing patients', error);
    res.status(500).json({
      error: 'Failed to list patients',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined
    });
  }
});

/**
 * GET /api/patients/billing-summaries?month=YYYY-MM&refresh=true
 *
 * CCM/RPM shadow-billing list for the month (Brock call Jul 1 2026).
 * Registered BEFORE the '/:id' routes so 'billing-summaries' is not captured
 * as a patient id. With refresh=true, recomputes every org-visible patient
 * that had completed-call activity in the month (pilot scale — bounded), then
 * returns the persisted rows. Deterministic; safe to call repeatedly.
 */
router.get('/billing-summaries', async (req: Request, res: Response) => {
  try {
    const month =
      typeof req.query.month === 'string' && req.query.month.trim()
        ? req.query.month.trim()
        : currentBillingMonth();
    if (!isValidBillingMonth(month)) {
      res.status(400).json({ error: 'Invalid month — expected YYYY-MM' });
      return;
    }

    if (req.query.refresh === 'true') {
      const candidateIds = (await patientBillingRepository.findPatientsWithActivity(month)).slice(
        0,
        MAX_BILLING_REFRESH_PATIENTS
      );
      for (const patientId of candidateIds) {
        const patient = await patientRepository.findById(patientId);
        if (!patient || !patientVisibleInScope(req, patient)) continue;
        await generatePatientBillingMonth(patient, month);
      }
    }

    const rows = (await patientBillingRepository.listForMonth(month)).filter(({ patient }) =>
      patientVisibleInScope(req, patient)
    );

    res.json({
      month,
      summaries: rows.map(({ row, patient }) => ({
        patientId: patient.id,
        patientName:
          [patient.firstName, patient.lastName].filter(Boolean).join(' ').trim() || 'Not recorded',
        mrn: patient.mrn,
        interactiveMinutes: Number(row.interactiveMinutes),
        interactiveContacts: row.interactiveContacts,
        smsTouches: row.smsTouches,
        weightReadingDays: row.weightReadingDays,
        readyCptCodes: row.readyCptCodes,
        estShadowDollars: Number(row.estShadowDollars),
        catalogVersion: row.catalogVersion,
        generatedAt: row.generatedAt,
      })),
    });
  } catch (error) {
    logger.error('Failed to list billing summaries', error);
    res.status(500).json({ error: 'Failed to list billing summaries' });
  }
});

/**
 * GET /api/patients/:id/billing-summary?month=YYYY-MM&refresh=true
 * One patient-month in full: per-CPT readiness evaluation + the
 * Epic-pasteable note. Generates (and persists) on first read or refresh.
 */
router.get('/:id/billing-summary', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const patient = await patientRepository.findById(id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      // Out-of-scope reads 404 (not 403) so cross-org probing can't confirm
      // that a patient id exists.
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const month =
      typeof req.query.month === 'string' && req.query.month.trim()
        ? req.query.month.trim()
        : currentBillingMonth();
    if (!isValidBillingMonth(month)) {
      res.status(400).json({ error: 'Invalid month — expected YYYY-MM' });
      return;
    }

    let row =
      req.query.refresh === 'true'
        ? null
        : await patientBillingRepository.findByPatientAndMonth(id, month);
    if (!row) {
      row = (await generatePatientBillingMonth(patient, month)).row;
    }

    res.json({
      patientId: patient.id,
      month,
      interactiveMinutes: Number(row.interactiveMinutes),
      interactiveContacts: row.interactiveContacts,
      smsTouches: row.smsTouches,
      weightReadingDays: row.weightReadingDays,
      evaluation: row.evaluation,
      readyCptCodes: row.readyCptCodes,
      estShadowDollars: Number(row.estShadowDollars),
      note: row.note,
      catalogVersion: row.catalogVersion,
      generatedAt: row.generatedAt,
    });
  } catch (error) {
    logger.error('Failed to build billing summary', error);
    res.status(500).json({ error: 'Failed to build billing summary' });
  }
});

/**
 * GET /api/patients/:id/status-summary
 * Get the latest generated patient status summary snapshot and transcript highlights.
 */
/**
 * GET /api/patients/:id/teach-back
 *
 * ED pilot: this patient's comprehension results, newest first, plus the
 * per-call score (share of REQUIRED items the patient got right) that the study
 * treats as its primary process outcome.
 *
 * Same flat patient-access ACL as every other sub-resource here — out-of-scope
 * reads 404 rather than 403 so a patient id cannot be confirmed by probing.
 */
router.get('/:id/teach-back', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const patient = await patientRepository.findById(id);

    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const results = await teachBackRepository.listForPatient(id);
    const diagnosis = isEdDiagnosisKey(patient.edDiagnosis) ? patient.edDiagnosis : null;

    // Score per call. Grouped by transcript so the card can show "2/2 required
    // items correct" against the call it belongs to.
    const byTranscript = new Map<string, Record<string, 'correct' | 'partial' | 'incorrect'>>();
    for (const row of results) {
      const key = row.transcriptId ?? 'unlinked';
      const bucket = byTranscript.get(key) ?? {};
      // listForPatient is newest-first, so only take the first sighting.
      if (bucket[row.itemKey] === undefined) {
        bucket[row.itemKey] = row.outcome as 'correct' | 'partial' | 'incorrect';
      }
      byTranscript.set(key, bucket);
    }

    const callScores = diagnosis
      ? [...byTranscript.entries()].map(([transcriptId, outcomes]) => ({
          transcriptId: transcriptId === 'unlinked' ? null : transcriptId,
          ...scoreCallComprehension(diagnosis, outcomes),
        }))
      : [];

    // W2-B (dark): the second-reader rollup. Computed regardless of a KEYED
    // diagnosis — generic-module patients (the whole transitions lane) have
    // none, and gating on `diagnosis` would have made the rollup permanently
    // null for exactly the cohort it was built for. The flag is the only gate;
    // with it off the key is absent and the response is unchanged.
    const rollup = isFeatureEnabled('FEATURE_ED_TRANSITIONS')
      ? await teachBackRepository.comprehensionRollupForPatient(id).catch(() => null)
      : null;

    res.json({ results, diagnosis, callScores, ...(rollup ? { rollup } : {}) });
  } catch (error) {
    logger.error('Error retrieving teach-back results', error, { patientId: req.params.id });
    res.status(500).json({ error: 'Failed to retrieve teach-back results' });
  }
});

/**
 * GET /api/patients/:patientId/discharge-document
 *
 * The discharge document on file (raw text + the parsed diagnosis, workup,
 * medicines, follow-ups and return precautions) for the profile's "Discharge
 * document" card. Keyed by `:patientId` so registerPatientParamScopeGuard
 * covers it; see routes/patient-discharge-document.ts.
 */
router.get('/:patientId/discharge-document', patientDischargeDocumentHandler);

router.get('/:id/status-summary', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const patient = await patientRepository.findById(id);

    if (!patient || !patientVisibleInScope(req, patient)) {
      // Out-of-scope reads 404 (not 403) so cross-org probing can't confirm
      // that a patient id exists.
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const enabled = isPatientStatusSummaryEnabled();
    if (!enabled) {
      res.json({
        enabled: false,
        state: 'missing',
        snapshot: null,
        summaryRun: null,
        latestEligibleTranscript: null,
        latestRun: null,
        highlightsByTranscriptId: {},
      });
      return;
    }

    const [latestCompleted, latestRun, latestEligibleTranscript, completedRuns] = await Promise.all([
      patientStatusSummaryRepository.findLatestCompletedByPatientId(id),
      patientStatusSummaryRepository.findLatestRunByPatientId(id),
      patientStatusSummaryRepository.findLatestEligibleTranscriptByPatientId(id),
      patientStatusSummaryRepository.findCompletedRunsByPatientId(id, 50),
    ]);

    let state: 'current' | 'updating' | 'failed' | 'missing' = latestCompleted?.snapshotJson
      ? 'current'
      : 'missing';

    if (!latestCompleted?.snapshotJson) {
      state = latestRun?.status === 'failed' ? 'failed' : 'missing';
    } else if (
      latestEligibleTranscript &&
      latestEligibleTranscript.id !== latestCompleted.sourceTranscriptId
    ) {
      const latestTranscriptRun =
        await patientStatusSummaryRepository.findRunBySourceTranscriptId(latestEligibleTranscript.id);
      state = latestTranscriptRun?.status === 'failed' ? 'failed' : 'updating';
    }

    const highlightsByTranscriptId = Object.fromEntries(
      completedRuns
        .filter((run) => Array.isArray(run.conversationHighlightsJson))
        .map((run) => [run.sourceTranscriptId, run.conversationHighlightsJson])
    );

    res.json({
      enabled,
      state,
      snapshot: latestCompleted?.snapshotJson || null,
      summaryRun: latestCompleted
        ? {
            id: latestCompleted.id,
            sourceTranscriptId: latestCompleted.sourceTranscriptId,
            conversationId: latestCompleted.conversationId,
            channel: latestCompleted.channel,
            status: latestCompleted.status,
            model: latestCompleted.model,
            configVersion: latestCompleted.configVersion,
            completedAt: latestCompleted.completedAt,
            updatedAt: latestCompleted.updatedAt,
            careTeamRecommendation: latestCompleted.careTeamRecommendation ?? null,
          }
        : null,
      latestEligibleTranscript: latestEligibleTranscript
        ? {
            id: latestEligibleTranscript.id,
            conversationId: latestEligibleTranscript.conversationId,
            channel: latestEligibleTranscript.channel,
            startedAt: latestEligibleTranscript.startedAt,
            updatedAt: latestEligibleTranscript.updatedAt,
          }
        : null,
      latestRun: latestRun
        ? {
            id: latestRun.id,
            sourceTranscriptId: latestRun.sourceTranscriptId,
            status: latestRun.status,
            errorMessage: latestRun.errorMessage,
            updatedAt: latestRun.updatedAt,
          }
        : null,
      highlightsByTranscriptId,
    });
  } catch (error) {
    logger.error('Error retrieving patient status summary', error, { patientId: req.params.id });
    res.status(500).json({
      error: 'Failed to retrieve patient status summary',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined
    });
  }
});

/**
 * GET /api/patients/:id/call-summaries
 *
 * The per-call summaries Heather wrote — the same note the Test Lab shows for a
 * checkpoint — one row per call, tagged with a day number so the dashboard can
 * offer a day-selector. Day 0 is the patient's FIRST call (see below); protocolDay
 * is null only when the patient has no summaries at all.
 */
router.get('/:id/call-summaries', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const patient = await patientRepository.findById(id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const summaries = await patientCallSummaryRepository.listByPatientId(id, 200);

    // Prefer the summary's effectiveDay (captured from the patient's clock at
    // write time, correct even under the test-lab dev clock); fall back to the
    // generatedAt date for pre-0068 rows.
    const utcMidnight = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const dayDateOf = (effectiveDay: string | null, generatedAt: Date) =>
      effectiveDay ? new Date(`${effectiveDay}T00:00:00Z`) : new Date(generatedAt);

    // Anchor Day 0 on the patient's FIRST call, NOT the discharge date. A stale or
    // backdated discharge/protocol date — common on test patients — would otherwise
    // produce nonsense like "Day 375". Day numbers are relative to the first call.
    const dayMsValues = summaries
      .map((s) => utcMidnight(dayDateOf(s.effectiveDay ?? null, s.generatedAt)))
      .filter((n) => Number.isFinite(n));
    const anchorMs = dayMsValues.length ? Math.min(...dayMsValues) : null;
    const protocolDayFor = (effectiveDay: string | null, generatedAt: Date): number | null => {
      if (anchorMs == null) return null;
      const d = dayDateOf(effectiveDay, generatedAt);
      if (Number.isNaN(d.getTime())) return null;
      return Math.max(0, Math.round((utcMidnight(d) - anchorMs) / 86_400_000));
    };

    const items = summaries.map((s) => ({
      transcriptId: s.sourceTranscriptId ?? null,
      summary: s.summary,
      structured: s.structured ?? null,
      effectiveDay: s.effectiveDay ?? null,
      generatedAt: s.generatedAt,
      model: s.model ?? null,
      protocolDay: protocolDayFor(s.effectiveDay ?? null, s.generatedAt),
    }));

    res.json({ summaries: items });
  } catch (error) {
    logger.error('Error retrieving patient call summaries', error, { patientId: req.params.id });
    res.status(500).json({ error: 'Failed to retrieve patient call summaries' });
  }
});

/**
 * GET /api/patients/:id
 * Get a single patient by ID
 */
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const patient = await patientRepository.findById(id);

    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    logger.info('Retrieved patient', { patientId: id, userId: req.user?.id });

    // Parse case context if it exists
    let parsedCaseContext = null;
    if (patient.caseContext) {
      try {
        parsedCaseContext = JSON.parse(patient.caseContext);
      } catch (e) {
        logger.warn('Failed to parse case context', { patientId: id });
      }
    }

    const [hfProfile, messages, escalations, concerns, transcripts, aiInteractions, callRecords] =
      await Promise.all([
        hfPatientProfileRepository.findByPatientId(id),
        messageRepository.findByPatientId(id),
        escalationRepository.findByPatientId(id),
        clinicalConcernRepository.findByPatientIdWithRecentObservations(id, {
          includeResolved: false,
          observationsPerConcern: 20,
        }),
        transcriptRepository.findByPatientId(id),
        aiInteractionRepository.findByPatientId(id),
        // CC-4: join Twilio call SIDs onto voice transcripts so the dashboard
        // can show a copyable call ID next to each transcript.
        callRecordRepository.findByPatientId(id, 200).catch(() => []),
      ]);

    const callSidByTranscriptId = new Map<string, string>();
    for (const record of callRecords) {
      if (record.transcriptId && !callSidByTranscriptId.has(record.transcriptId)) {
        callSidByTranscriptId.set(record.transcriptId, record.twilioCallSid);
      }
    }

    res.json({
      patient: {
        id: patient.id,
        firstName: patient.firstName,
        lastName: patient.lastName,
        phone: patient.phone,
        email: patient.email,
        payer: patient.payer,
        mrn: patient.mrn,
        language: patient.language,
        diseasePhase: patient.diseasePhase,
        diseasePhaseSince: patient.diseasePhaseSince,
        dischargeDate: patient.dischargeDate,
        baselineWeightLbs: patient.baselineWeightLbs,
        riskScore: patient.riskScore,
        onboardingStatus: patient.onboardingStatus,
        trustLevel: patient.trustLevel,
        lastReconciliationDate: patient.lastReconciliationDate,
        reconciliationNotes: patient.reconciliationNotes,
        status: patient.status,
        lastStatusUpdate: patient.lastStatusUpdate,
        caseContext: parsedCaseContext,
        patientProfile: hfProfile || undefined,
        createdAt: patient.createdAt,
        updatedAt: patient.updatedAt,
        consentedAt: patient.consentedAt,
      },
      messages,
      escalations,
      concerns,
      transcripts: transcripts.map((transcript) => ({
        ...transcript,
        callSid: callSidByTranscriptId.get(transcript.id) ?? null,
      })),
      aiInteractions,
    });
  } catch (error) {
    logger.error('Error retrieving patient', error, { patientId: req.params.id });
    res.status(500).json({
      error: 'Failed to retrieve patient',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined
    });
  }
});

/**
 * POST /api/patients
 * Create a new patient
 */
router.post('/', async (req: Request, res: Response) => {
  try {
    const {
      firstName,
      lastName,
      phone,
      email,
      mrn,
      language,
      dob,
      diagnosis,
      diseasePhase,
      dischargeDate,
      baselineWeightLbs,
      baselineWeightAsOf,
      baselineWeightPending,
      riskScore,
      onboardingStatus,
      trustLevel,
      status,
      caseContext,
      hfProfile,
      conditionRoute,
      edDiagnosis,
      payer,
      skipDefaultJourney,
      // Block 1.4 (CTP #3): the enroller ticked "number confirmed with
      // patient", so Heather never has to interrupt a clinical alert to ask.
      phoneConfirmedWithPatient,
    } = req.body;

    // Validation
    if (!phone) {
      res.status(400).json({ error: 'phone is required' });
      return;
    }

    const phoneResult = normalizePatientPhoneNumber(phone);
    if (!phoneResult.ok) {
      res.status(400).json({
        error: 'Invalid phone number format',
        message: phoneResult.reason,
      });
      return;
    }
    const cleanPhone = phoneResult.e164;

    // Condition route drives protocol selection at call time
    // (`resolveVoiceProtocol`): 'hf' → the HF/CTP protocol, 'general' → the ED
    // discharge protocol once ED_DISCHARGE_PROTOCOL_ENABLED is on. The column
    // DEFAULTS to 'general', so leaving it unset here would silently flip every
    // dashboard-enrolled patient (CTP included) onto ED prompts the day the flag
    // lands. Callers therefore state it explicitly; we only fall back to the
    // column default when the field is absent (legacy/API callers).
    const validConditionRoutes = ['hf', 'general'];
    if (conditionRoute !== undefined && !validConditionRoutes.includes(conditionRoute)) {
      res.status(400).json({
        error: 'conditionRoute must be one of: hf, general',
        field: 'conditionRoute',
      });
      return;
    }
    const isEdRoute = conditionRoute === 'general';

    // Department gate (ED pilot): a 'ctp' care manager cannot enroll onto the ED
    // lane, and an 'ed' research assistant cannot enroll onto CTP. NULL
    // department (every legacy user) and platform roles are unscoped. Enforced
    // server-side so the enrollment page's tile filter is a convenience, not the
    // control. Only applies when the caller states a route.
    const creatorDepartment = req.user?.department ?? null;
    if (conditionRoute !== undefined && creatorDepartment && !isPlatformRole(req.user?.role)) {
      const wantedDepartment = isEdRoute ? 'ed' : 'ctp';
      if (wantedDepartment !== creatorDepartment) {
        res.status(403).json({
          error: `Your department (${creatorDepartment}) cannot enroll patients on this protocol lane.`,
        });
        return;
      }
    }

    // ED pilot diagnosis (one of the three study diagnoses). Only meaningful on
    // the ED route; validated against the module registry so a typo can never
    // reach the prompt layer as a silent "no module".
    if (edDiagnosis !== undefined && edDiagnosis !== null && !isEdDiagnosisKey(edDiagnosis)) {
      res.status(400).json({
        error: `edDiagnosis must be one of: ${ED_DIAGNOSIS_KEYS.join(', ')}`,
        field: 'edDiagnosis',
      });
      return;
    }

    // Wound care ED variant: the enrollment page's "Wound details". Strict
    // shape, and never alongside a study diagnosis.
    const woundInput = validateWoundDetailsInput(caseContext, edDiagnosis);
    if (!woundInput.ok) {
      res.status(400).json({ error: woundInput.error, field: woundInput.field });
      return;
    }

    if (
      payer !== undefined &&
      payer !== null &&
      payer !== '' &&
      !PILOT_PAYERS.includes(payer)
    ) {
      res.status(400).json({
        error: 'payer must be one of: ' + PILOT_PAYERS.join(', '),
        field: 'payer',
      });
      return;
    }

    // MED-17: a patient enrolled without a baseline weight has no reference for
    // any weight the protocol later collects — every gain calculation silently
    // degrades. Refuse the enrollment unless the care manager explicitly says
    // the weight is coming later (baselineWeightPending), which keeps the
    // "chart not to hand right now" path open without making the omission
    // invisible.
    //
    // ED-route patients are exempt: the ED protocol never weighs anyone (no
    // daily weights, no gain calculation), so demanding a charted weight would
    // block ED enrollment on a value the lane has no use for.
    if (!isEdRoute && !baselineWeightLbs && baselineWeightPending !== true) {
      res.status(422).json({
        error: 'baselineWeightLbs is required',
        message:
          'Enter the patient\'s last charted weight and the date it was taken. Without a baseline, weight-gain alerts cannot be calculated. If the weight is not available yet, resubmit with baselineWeightPending: true.',
        field: 'baselineWeightLbs',
      });
      return;
    }

    if (baselineWeightAsOf && Number.isNaN(new Date(baselineWeightAsOf).getTime())) {
      res.status(400).json({
        error: 'baselineWeightAsOf must be a valid date',
        field: 'baselineWeightAsOf',
      });
      return;
    }

    let normalizedEmail: string | null | undefined;
    try {
      normalizedEmail = normalizeEmailAddress(email);
    } catch (error) {
      res.status(400).json({
        error: 'Invalid email address',
        message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
      });
      return;
    }

    // NOTE: The duplicate-phone guard was intentionally removed. Enrollment no
    // longer rejects a phone number that already exists — the same number can be
    // reused (shared household lines, re-enrollment, demo cohorts). The
    // "Possible existing patients" panel on the enrollment page still surfaces
    // likely matches so the care manager can avoid an accidental duplicate.

    // Validate enums
    const validLanguages = ['en', 'es'];
    const langCode = validLanguages.includes(language) ? language : 'en';

    const validDiseasePhases = ['post-acute-followup', 'active-disease', 'preventive-wellness', 'unknown'];
    const diseasePhaseValue = validDiseasePhases.includes(diseasePhase) ? diseasePhase : 'unknown';

    const validRiskScores = ['red', 'yellow', 'green'];
    const riskScoreValue = validRiskScores.includes(riskScore) ? riskScore : null;

    const validOnboardingStatuses = ['not_started', 'intro_sent', 'sms_only', 'calls_enabled', 'fully_onboarded'];
    const onboardingStatusValue = validOnboardingStatuses.includes(onboardingStatus) ? onboardingStatus : 'not_started';

    // Build case context
    let caseContextString: string | undefined;
    let caseContextObject: Record<string, unknown> | null = null;

    if (caseContext && typeof caseContext === 'object') {
      caseContextObject = { ...(caseContext as Record<string, unknown>) };
    } else if (typeof caseContext === 'string' && caseContext.trim()) {
      try {
        caseContextObject = JSON.parse(caseContext) as Record<string, unknown>;
      } catch {
        caseContextString = caseContext;
      }
    }

    if (diagnosis !== undefined || dob !== undefined) {
      caseContextObject = caseContextObject || {};
      if (diagnosis) caseContextObject.diagnosis = diagnosis;
      if (dob) caseContextObject.dob = dob;
    }

    if (caseContextObject) {
      caseContextString = JSON.stringify(caseContextObject);
    }

    // Org stamping: a scoped user's new patients belong to their org (single-org
    // users only; multi-org users must enroll via the partner API which is
    // explicit about the org). Unscoped legacy staff keep organizationId NULL.
    const creatorOrgIds = req.orgScope?.organizationIds;
    let organizationId = creatorOrgIds && creatorOrgIds.length === 1 ? creatorOrgIds[0] : undefined;

    // Pilot enrollment routing (CC-2): when PILOT_ORG_SLUG is set (e.g.
    // "wcm-ctp", seeded by scripts/seed-wcm-ctp-org.ts), patients enrolled by
    // org-UNSCOPED staff attach to that org so their escalations page the
    // org's tiered on-call roster. An org-scoped creator's own org always
    // wins (the slug never overrides membership). Unset slug → unchanged.
    if (!organizationId) {
      const pilotOrgSlug = getPilotOrgSlug();
      if (pilotOrgSlug) {
        const pilotOrgId = await systemSettingsRepository.getOrganizationIdBySlug(pilotOrgSlug);
        if (pilotOrgId) {
          organizationId = pilotOrgId;
        } else {
          // Misconfiguration: don't block enrollment — the patient is still
          // created and escalations fall back to the global on-call page
          // (never a dead end) — but log loudly so pilot setup catches it.
          logger.error(
            'PILOT_ORG_SLUG is set but no organization is mapped to that slug — enrolling without org; run scripts/seed-wcm-ctp-org.ts',
            { pilotOrgSlug }
          );
        }
      }
    }

    // Create patient
    const patient = await patientRepository.create({
      organizationId,
      phone: cleanPhone,
      email: normalizedEmail ?? null,
      firstName: firstName || null,
      lastName: lastName || null,
      mrn: mrn || null,
      language: langCode as 'en' | 'es',
      diseasePhase: diseasePhaseValue as any,
      dischargeDate: dischargeDate ? new Date(dischargeDate) : undefined,
      baselineWeightLbs: baselineWeightLbs ? String(baselineWeightLbs) : undefined,
      baselineWeightAsOf: baselineWeightAsOf ? new Date(baselineWeightAsOf) : undefined,
      // 4.1 / 0087: an enrollment-form baseline is clinician-entered.
      baselineWeightSource: baselineWeightLbs ? 'clinician' : undefined,
      riskScore: riskScoreValue as any,
      onboardingStatus: onboardingStatusValue as any,
      trustLevel: trustLevel ? Number(trustLevel) : 50,
      status: status || null,
      caseContext: caseContextString,
      consentedAt: new Date(),
      // Stamped only when the enroller explicitly confirmed the number with
      // the patient; otherwise Heather asks once on the first escalation.
      phoneVerifiedAt: phoneConfirmedWithPatient === true ? new Date() : undefined,
      ...(conditionRoute !== undefined ? { conditionRoute: conditionRoute as 'hf' | 'general' } : {}),
      ...(edDiagnosis ? { edDiagnosis: edDiagnosis as string } : {}),
      ...(payer ? { payer: payer as (typeof PILOT_PAYERS)[number] } : {}),
    });

    if (hfProfile && typeof hfProfile === 'object') {
      const rawHfProfile = hfProfile as Record<string, unknown>;
      const profileAge = typeof rawHfProfile.age === 'number' ? rawHfProfile.age : computeAgeFromDob(dob);
      const profilePrimaryLanguage =
        typeof rawHfProfile.primaryLanguage === 'string' && rawHfProfile.primaryLanguage
          ? rawHfProfile.primaryLanguage
          : langCode === 'es'
            ? 'Spanish'
            : 'English';

      await hfPatientProfileRepository.upsertForPatient(patient.id, {
        ...rawHfProfile,
        age: profileAge,
        primaryLanguage: profilePrimaryLanguage,
      } as any);
    }

    // Promote the discharge medication list out of caseContext into real rows.
    // The Medications tab and all call context read the medications table, so
    // without this a freshly enrolled patient reads "No active medications on
    // file" while their enrolment report lists a full regimen. Best-effort:
    // enrolment must not fail because reconciliation did.
    syncDischargeMedicationsBestEffort(patient.id);

    // Gather US FDA drug-label data for this patient's medicines and cache it
    // (FEATURE_MEDICINE_REFERENCE, dark by default). Best-effort and never on
    // the enrolment critical path — the cache is what Heather reads later.
    gatherMedicineReferenceBestEffort(patient.id);

    // Close the loop (C3.4, FEATURE_EHR_FHIR): a discharge the EHR already sent
    // for this person (same MRN, same org) was held unlinked until now — the
    // person is enrolled, so finish its ingest. Fire-and-forget; never fails
    // enrollment. Flag off = no import, no I/O.
    if (isFeatureEnabled('FEATURE_EHR_FHIR')) {
      void import('../lib/ehr/ingest')
        .then(({ completeIngestOnEnrollment }) => completeIngestOnEnrollment(patient.id))
        .catch((error) => logger.error('EHR ingest on enrollment failed', error, { patientId: patient.id }));
    }

    logger.info('Created patient', {
      patientId: patient.id,
      phone: cleanPhone,
      userId: req.user?.id,
      createdBy: req.user?.email
    });

    // Org default journey (e.g. WCM → ED Discharge 3-Day Follow-Up). Never
    // fails the enrollment; the response tells the client whether it happened
    // so the enrollment UI can skip its own fallback assignment.
    //
    // `skipDefaultJourney` exists because the org default and an explicitly
    // chosen protocol used to race: the default was assigned here at create,
    // and the enrollment page assigned the RA's actual choice immediately
    // after — two active protocols for one enrollment. (Today that is masked
    // only because the ed_discharge_3day rows are deactivated in the DB.)
    // A client that is about to assign a specific preset says so, and the
    // explicit choice wins. The org default stays the safety net for the
    // API/CSV paths that pick nothing.
    const defaultJourney: DefaultJourneyResult =
      skipDefaultJourney === true
        ? { outcome: 'skipped_explicit_preset' }
        : await assignDefaultJourneyForOrg(patient);
    // Block 27: enrollment-time needs assessment + first cadence decision (ED only).
    void import('../../../../packages/scheduler/src/ed-cadence-scheduler')
      .then((m) => m.runEdNeedsAssessmentAtEnrollment({ patientId: patient.id }))
      .catch((error) =>
        logger.warn('ED enrollment needs assessment failed', {
          patientId: patient.id,
          error: error instanceof Error ? error.message : String(error),
        })
      );

    if (req.user?.id) {
      posthog.capture({
        distinctId: req.user.id,
        event: 'patient_created',
        properties: {
          patient_id: patient.id,
          language: patient.language,
          disease_phase: patient.diseasePhase,
          risk_score: patient.riskScore,
          onboarding_status: patient.onboardingStatus,
        },
      });
    }

    res.status(201).json({
      patient: {
        id: patient.id,
        firstName: patient.firstName,
        lastName: patient.lastName,
        phone: patient.phone,
        email: patient.email,
        payer: patient.payer,
        mrn: patient.mrn,
        language: patient.language,
        diseasePhase: patient.diseasePhase,
        dischargeDate: patient.dischargeDate,
        baselineWeightLbs: patient.baselineWeightLbs,
        riskScore: patient.riskScore,
        onboardingStatus: patient.onboardingStatus,
        trustLevel: patient.trustLevel,
        status: patient.status,
        createdAt: patient.createdAt,
      },
      defaultJourney: {
        assigned: defaultJourney.outcome === 'assigned',
        outcome: defaultJourney.outcome,
        presetKey: defaultJourney.presetKey ?? null,
        templateName: defaultJourney.templateName ?? null,
        firstScheduledAt: defaultJourney.firstScheduledAt ?? null,
      },
      message: 'Patient created successfully'
    });
  } catch (error) {
    logger.error('Error creating patient', error);
    res.status(500).json({
      error: 'Failed to create patient',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined
    });
  }
});

/**
 * PATCH /api/patients/:id
 * Update an existing patient
 */
router.patch('/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const updates = req.body;

    // Check if patient exists (and is visible under this user's org scope)
    const existing = await patientRepository.findById(id);
    if (!existing || !patientVisibleInScope(req, existing)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    // Store patient phone numbers in canonical E.164 form so downstream SMS and
    // voice calls do not reinterpret US area codes as international prefixes.
    if (updates.phone) {
      const phoneResult = normalizePatientPhoneNumber(updates.phone);
      if (!phoneResult.ok) {
        res.status(400).json({
          error: 'Invalid phone number format',
          message: phoneResult.reason,
        });
        return;
      }
      updates.phone = phoneResult.e164;
    }

    if (updates.email !== undefined) {
      try {
        updates.email = normalizeEmailAddress(updates.email);
      } catch (error) {
        res.status(400).json({
          error: 'Invalid email address',
          message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
        });
        return;
      }
    }

    if (
      updates.payer !== undefined &&
      updates.payer !== null &&
      updates.payer !== '' &&
      !PILOT_PAYERS.includes(updates.payer)
    ) {
      res.status(400).json({
        error: 'payer must be one of: ' + PILOT_PAYERS.join(', '),
        field: 'payer',
      });
      return;
    }
    if (updates.payer === '') updates.payer = null;

    // Update patient
    const updateData: any = {
      updatedAt: new Date(),
    };

    // Map allowed fields
    const allowedFields = [
      'firstName', 'lastName', 'phone', 'email', 'mrn', 'language',
      'diseasePhase', 'dischargeDate', 'baselineWeightLbs',
      'riskScore', 'onboardingStatus', 'trustLevel', 'status',
      'reconciliationNotes', 'lastReconciliationDate', 'payer'
    ];

    for (const field of allowedFields) {
      if (updates[field] !== undefined) {
        updateData[field] = updates[field];
      }
    }

    // 4.1 / 0087: an explicit baseline edit from the dashboard is
    // clinician-entered; clearing it clears the source too.
    if (updates.baselineWeightLbs !== undefined) {
      updateData.baselineWeightSource = updates.baselineWeightLbs == null ? null : 'clinician';
    }

    // baselineWeightAsOf (0071) arrives as an ISO string and the column is a
    // timestamp, so it is converted here rather than copied through the plain
    // allow-list above. An explicit null clears it back to the legacy fallback.
    if (updates.baselineWeightAsOf !== undefined) {
      if (updates.baselineWeightAsOf === null) {
        updateData.baselineWeightAsOf = null;
      } else {
        const asOf = new Date(String(updates.baselineWeightAsOf));
        if (Number.isNaN(asOf.getTime())) {
          res.status(400).json({
            error: 'baselineWeightAsOf must be a valid date',
            field: 'baselineWeightAsOf',
          });
          return;
        }
        updateData.baselineWeightAsOf = asOf;
      }
    }

    // Handle case context
    if (updates.caseContext !== undefined) {
      let ctxObject: Record<string, unknown> | null = null;
      if (typeof updates.caseContext === 'object' && updates.caseContext !== null) {
        ctxObject = updates.caseContext as Record<string, unknown>;
        updateData.caseContext = JSON.stringify(updates.caseContext);
      } else {
        updateData.caseContext = updates.caseContext;
        if (typeof updates.caseContext === 'string') {
          try {
            ctxObject = JSON.parse(updates.caseContext) as Record<string, unknown>;
          } catch {
            ctxObject = null;
          }
        }
      }

      // Mirror the MRN from caseContext into the real `mrn` column so it stays
      // consistent with the list/search/detail views (the dashboard edits MRN as
      // caseContext.medicalRecordNumber, but list search queries the column).
      // Only when the caller didn't already set mrn explicitly above.
      if (updateData.mrn === undefined && ctxObject && typeof ctxObject.medicalRecordNumber === 'string') {
        const mrnFromContext = ctxObject.medicalRecordNumber.trim();
        if (mrnFromContext) updateData.mrn = mrnFromContext;
      }
    }

    // Contact-timing capture: the patient's requested call time is stored inside
    // caseContext (no dedicated column) under the `contactTiming` key, merged so
    // nothing else in caseContext is lost. Accepts "HH:MM" (24h).
    if (updates.preferredCallTime !== undefined || updates.preferredCallNote !== undefined) {
      const time =
        typeof updates.preferredCallTime === 'string' ? updates.preferredCallTime.trim() : '';
      if (time && !/^\d{1,2}:\d{2}$/.test(time)) {
        res.status(400).json({
          error: 'Invalid preferredCallTime',
          message: 'Expected a 24-hour "HH:MM" time.',
        });
        return;
      }
      const { writeContactTimingPrefs } = await import(
        '../../../../packages/scheduler/src/scheduling-preferences'
      );
      const baseCaseContext =
        updateData.caseContext !== undefined ? updateData.caseContext : existing.caseContext;
      updateData.caseContext = writeContactTimingPrefs(baseCaseContext, {
        preferredCallTime: time || undefined,
        note:
          typeof updates.preferredCallNote === 'string' && updates.preferredCallNote.trim()
            ? updates.preferredCallNote.trim()
            : undefined,
      });
      if (time) {
        try {
          const { appendContactEvent } = await import(
            '../../../../packages/scheduler/src/contact-outcome-log'
          );
          await appendContactEvent({
            patientId: id,
            event: 'preference',
            preferredTime: time,
            note: 'set via patient edit',
          });
        } catch {
          // logging is best-effort
        }
      }
    }

    // Fluid / sodium targets (0072) and the explicit "no restriction" flag
    // (0075) live on hf_patient_profiles, not on `patients`, so they cannot go
    // through the allow-list above. Without this branch these fields were
    // enrollment-only: miss them once and no UI could ever add them, which is
    // why Heather kept saying "I don't have your specific target".
    const hfProfileUpdates: Record<string, unknown> = {};
    for (const field of ['fluidTargetMl', 'sodiumTargetMg'] as const) {
      if (updates[field] === undefined) continue;
      if (updates[field] === null || updates[field] === '') {
        hfProfileUpdates[field] = null;
        continue;
      }
      const parsed = Number.parseInt(String(updates[field]), 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        res.status(400).json({
          error: `${field} must be a positive whole number`,
          field,
        });
        return;
      }
      hfProfileUpdates[field] = parsed;
    }
    if (updates.fluidRestrictionWaived !== undefined) {
      hfProfileUpdates.fluidRestrictionWaived = updates.fluidRestrictionWaived === true;
    }

    // Program invariant 6: a whole-caseContext write from the dashboard (often
    // a page loaded before another writer saved) never erases the keys other
    // writers own. Re-read the stored row right before the one write and carry
    // "no texts" (contactPreferences), the call plan (callPlan, and
    // callPlanCondition unless the RA changed it) and the paper facts from it.
    if (updateData.caseContext !== undefined) {
      const payloadContext = caseContextObject(updateData.caseContext);
      if (payloadContext) {
        const stored = await patientRepository.findById(id);
        const { next, changed } = carryOwnedKeysForPatch(payloadContext, caseContextObject(stored?.caseContext));
        if (changed) updateData.caseContext = JSON.stringify(next);
      }
    }

    const phoneChanged = typeof updateData.phone === 'string' && updateData.phone !== existing.phone;

    const result = await db.transaction(async (tx) => {
      const updatedRows = await tx
        .update(patients)
        .set(updateData)
        .where(eq(patients.id, id))
        .returning();

      if (phoneChanged) {
        await tx.insert(phoneNumberChanges).values({
          patientId: id,
          oldPhone: existing.phone,
          newPhone: updateData.phone,
          changedBy: req.user?.id || 'dashboard',
          reason: 'Patient demographics edit',
        });
      }

      return updatedRows;
    });

    const updated = result[0];

    if (Object.keys(hfProfileUpdates).length > 0) {
      try {
        await hfPatientProfileRepository.upsertForPatient(id, hfProfileUpdates as never);
      } catch (error) {
        logger.error('Failed to update HF profile targets', error, { patientId: id });
      }
    }

    // A later discharge-summary upload arrives as a caseContext update, so the
    // same reconciliation has to run here too. Idempotent, so re-saving a
    // patient whose meds are already reconciled is a no-op.
    if (updateData.caseContext !== undefined) {
      syncDischargeMedicationsBestEffort(id);
      // A new discharge summary can add medicines — refresh the FDA cache too.
      gatherMedicineReferenceBestEffort(id);
    }

    logger.info('Updated patient', {
      patientId: id,
      userId: req.user?.id,
      updatedFields: Object.keys(updateData)
    });

    // Parse caseContext so the response is a faithful representation of the saved
    // record. The dashboard does setPatient(updated) on save and derives all
    // demographics (DOB, MRN, gender, address, insurance) from caseContext via
    // deriveDemographics — omitting it here made every just-edited field vanish
    // from the view until reload, which read as "the edit didn't work".
    let parsedCaseContext = null;
    if (updated.caseContext) {
      try {
        parsedCaseContext = JSON.parse(updated.caseContext);
      } catch {
        logger.warn('Failed to parse case context after update', { patientId: id });
      }
    }

    res.json({
      patient: {
        id: updated.id,
        firstName: updated.firstName,
        lastName: updated.lastName,
        phone: updated.phone,
        email: updated.email,
        payer: updated.payer,
        mrn: updated.mrn,
        language: updated.language,
        diseasePhase: updated.diseasePhase,
        dischargeDate: updated.dischargeDate,
        baselineWeightLbs: updated.baselineWeightLbs,
        riskScore: updated.riskScore,
        onboardingStatus: updated.onboardingStatus,
        trustLevel: updated.trustLevel,
        status: updated.status,
        caseContext: parsedCaseContext,
        updatedAt: updated.updatedAt,
      },
      message: 'Patient updated successfully'
    });
  } catch (error) {
    logger.error('Error updating patient', error, { patientId: req.params.id });
    res.status(500).json({
      error: 'Failed to update patient',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined
    });
  }
});

/**
 * POST /api/patients/:id/send-email
 * Send direct email to patient from dashboard
 */
router.post('/:id/send-email', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const subject = String(req.body?.subject || '').trim();
    const body = String(req.body?.body || '').trim();

    if (!subject || !body) {
      res.status(400).json({ error: 'subject and body are required' });
      return;
    }

    if (!emailClient) {
      res.status(500).json({
        error: 'Email client not initialized',
        message: 'Configure RESEND_API_KEY and EMAIL_FROM to enable patient email delivery.',
      });
      return;
    }

    const patient = await patientRepository.findById(id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    let recipientEmail: string | null | undefined;
    try {
      recipientEmail = normalizeEmailAddress(patient.email, 'patient email');
    } catch (error) {
      res.status(400).json({
        error: 'Invalid patient email address',
        message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
      });
      return;
    }

    if (!recipientEmail) {
      res.status(400).json({
        error: 'Patient email is required',
        message: 'Add an email address to the patient record before sending email.',
      });
      return;
    }

    const senderDisplay = req.user?.name?.trim() || req.user?.email?.trim() || 'Care Manager';
    const patientName =
      [patient.firstName, patient.lastName].filter(Boolean).join(' ').trim() || 'there';

    logger.info('Sending patient email', {
      patientId: id,
      recipientEmail,
      subject,
      sentByUserId: req.user?.id,
    });

    const emailResult = await emailClient.sendEmail({
      to: recipientEmail,
      subject,
      text: body,
      html: buildMedCommEmailHtml({
        patientName,
        subject,
        body,
        senderDisplay,
      }),
    });

    const message = await messageRepository.create({
      patientId: id,
      content: body,
      direction: 'outbound',
      channel: 'email',
      subject,
      providerMessageId: emailResult.id,
      sentByUserId: req.user?.id,
      sentByDisplay: senderDisplay,
      recipientAddress: recipientEmail,
      createdAt: new Date(),
    });

    res.json({
      messageId: emailResult.id,
      status: 'sent',
      message,
    });
  } catch (error) {
    logger.error('Error sending patient email', error, { patientId: req.params.id });
    res.status(500).json({
      error: 'Failed to send email',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
    });
  }
});

/**
 * DELETE /api/patients/:id
 * Permanently delete a patient and all related records
 */
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const existing = await patientRepository.findById(id);
    if (!existing || !patientVisibleInScope(req, existing)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    logger.info('Deleting patient', {
      patientId: id,
      patientName: `${existing.firstName || ''} ${existing.lastName || ''}`.trim(),
      userId: req.user?.id,
      deletedBy: req.user?.email,
    });

    await patientRepository.delete(id);

    if (req.user?.id) {
      posthog.capture({
        distinctId: req.user.id,
        event: 'patient_deleted',
        properties: {
          patient_id: id,
          disease_phase: existing.diseasePhase,
          language: existing.language,
        },
      });
    }

    res.json({ success: true, message: 'Patient deleted successfully' });
  } catch (error) {
    logger.error('Error deleting patient', error, { patientId: req.params.id });
    res.status(500).json({
      error: 'Failed to delete patient',
      message: process.env.NODE_ENV !== 'production' ? (error instanceof Error ? error.message : 'Unknown error') : undefined,
    });
  }
});

/**
 * GET /api/patients/:id/call-rubric
 * CC-15: the learned outreach rubric (best-time windows, channel preference,
 * approach notes) with the deterministic stats snapshot it was derived from.
 */
router.get('/:id/call-rubric', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const patient = await patientRepository.findById(id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const { isCallRubricsEnabled } = await import(
      '../../../../packages/scheduler/src/call-rubric-engine'
    );
    const { callRubricRepository } = await import(
      '../../../../packages/storage/src/repositories/call-rubric-repository'
    );
    const rubric = await callRubricRepository.findByPatientId(id);
    res.json({ enabled: isCallRubricsEnabled(), rubric: rubric ?? null });
  } catch (error) {
    logger.error('Failed to fetch call rubric', { error });
    res.status(500).json({ error: 'Failed to fetch call rubric' });
  }
});

/**
 * POST /api/patients/:id/call-rubric/refresh
 * CC-15: force a rubric re-synthesis for one patient (clinician-triggered).
 * Returns 409 when the feature flag is off, 422 when call history is still
 * below the cold-start threshold.
 */
router.post('/:id/call-rubric/refresh', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const patient = await patientRepository.findById(id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const { generateCallRubricForPatient, isCallRubricsEnabled, MIN_CALLS_FOR_RUBRIC } =
      await import('../../../../packages/scheduler/src/call-rubric-engine');
    if (!isCallRubricsEnabled()) {
      res.status(409).json({ error: 'FEATURE_CALL_RUBRICS is disabled' });
      return;
    }

    const rubric = await generateCallRubricForPatient(id);
    if (!rubric) {
      res.status(422).json({
        error: `No rubric generated (needs at least ${MIN_CALLS_FOR_RUBRIC} recorded call attempts, or the model declined)`,
      });
      return;
    }
    logger.info('Call rubric refreshed on demand', { patientId: id, userId: req.user?.id });
    res.json({ rubric });
  } catch (error) {
    logger.error('Failed to refresh call rubric', { error });
    res.status(500).json({ error: 'Failed to refresh call rubric' });
  }
});

/**
 * GET /api/patients/:id/escalation-targets
 * Active escalation contacts (caregivers/family seats, self-provided clinician)
 * for a patient, highest priority first. These receive escalation SMS per
 * escalation-notify routing (FEATURE_FAMILY_ESCALATIONS / FEATURE_CAREGIVER_ROUTING).
 */
/**
 * Blocks 27–29: open needs + cadence decision records for the profile / dashboard.
 */
router.get('/:id/needs', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const patient = await patientRepository.findById(id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    const { patientNeedsRepository, cadenceDecisionRepository } = await import(
      '../../../../packages/storage/src/repositories/patient-needs-repository'
    );
    const [needs, decisions] = await Promise.all([
      patientNeedsRepository.listForPatient(id),
      cadenceDecisionRepository.listForPatient(id),
    ]);
    res.json({ needs, decisions });
  } catch (error) {
    logger.error('Error listing patient needs', error, { patientId: req.params.id });
    res.status(500).json({ error: 'Failed to list needs' });
  }
});

/**
 * Block 28: clinician-requested PRN contact — REJECTED at the API layer unless it
 * cites open needs with evidence, sits inside the 7-day window, and respects
 * the patient's channel. Body: { needIds: string[], at: ISO, channel?: 'call'|'sms', note? }
 */
router.post('/:id/cadence/prn', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const patient = await patientRepository.findById(id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    const { needIds, at, channel, note } = req.body ?? {};
    const requestedAt = new Date(at);
    if (!Array.isArray(needIds) || Number.isNaN(requestedAt.getTime())) {
      res.status(400).json({ error: 'needIds (array) and at (ISO datetime) are required' });
      return;
    }
    const { patientNeedsRepository, cadenceDecisionRepository } = await import(
      '../../../../packages/storage/src/repositories/patient-needs-repository'
    );
    const { validatePrnRequest } = await import('../../../../packages/scheduler/src/ed-cadence-decision');
    const { readContactTimingPrefs } = await import('../../../../packages/scheduler/src/scheduling-preferences');
    const { patientProtocolRepository } = await import(
      '../../../../packages/storage/src/repositories/patient-protocol-repository'
    );
    const all = await patientNeedsRepository.listForPatient(id);
    const cited = all.filter((n) => needIds.includes(n.id));
    const protocols = await patientProtocolRepository.findActiveByPatientId(id);
    const protocol = protocols[0];
    const timeZone = protocol ? await patientProtocolRepository.resolveSchedulingTimeZone(protocol.id) : 'America/New_York';
    const anchorStart = protocol ? new Date((protocol as any).startDate ?? (protocol as any).createdAt) : new Date(patient.createdAt);
    const verdict = validatePrnRequest({
      anchorStart,
      timeZone,
      now: new Date(),
      requestedAt,
      requestedChannel: channel === 'sms' || channel === 'call' ? channel : null,
      citedNeeds: cited.map((n) => ({ id: n.id, status: n.status, hasEvidence: !!n.evidence })),
      preferences: readContactTimingPrefs(patient.caseContext ?? null),
    });
    if (!verdict.ok) {
      res.status(400).json({ error: 'PRN contact refused by the IRB envelope', reasons: verdict.reasons });
      return;
    }
    if (!protocol) {
      res.status(400).json({ error: 'No active protocol to attach the contact to' });
      return;
    }
    await patientProtocolRepository.addTouchpointToProtocol(protocol.id, {
      scheduledAt: verdict.at,
      channel: verdict.channel,
      purpose: 'ed_prn_followup',
      callVariant: 'ed_prn',
      promptOverride: `PRN follow-up requested by the care team. Open needs: ${cited.map((n) => n.summary).join('; ')}.${note ? ` Note: ${String(note).slice(0, 200)}` : ''}`,
    });
    await cadenceDecisionRepository.record({
      patientId: id,
      patientProtocolId: protocol.id,
      inputs: { needIds, requestedAt: at, channel: verdict.channel, requestedBy: req.user?.id ?? null },
      decision: { kind: 'contact', at: verdict.at.toISOString(), channel: verdict.channel, agenda: cited.map((n) => n.summary), needIds },
      reasoning: `Clinician-requested PRN citing ${cited.length} open need(s)${note ? `: ${String(note).slice(0, 200)}` : ''}`,
      evidenceTags: [...new Set(cited.map((n) => (n.timeSensitivity as any)?.evidenceTag).filter(Boolean))],
      envelopeChecks: { withinWindow: true, anchorsPreserved: true, prnHasFlaggedGap: true, channelRespected: true, timeRespected: true, quietHoursRespected: true, beyondWindowFlag: false, foldedIntoAnchor: false },
      source: 'clinician',
    });
    res.status(201).json({ scheduledAt: verdict.at, channel: verdict.channel });
  } catch (error) {
    if (sendIfOutreachStopped(error, res)) return;
    logger.error('Error scheduling PRN contact', error, { patientId: req.params.id });
    res.status(500).json({ error: 'Failed to schedule PRN contact' });
  }
});

router.get('/:id/escalation-targets', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const patient = await patientRepository.findById(id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    const { escalationTargetRepository } = await import(
      '../../../../packages/storage/src/repositories/escalation-target-repository'
    );
    const targets = await escalationTargetRepository.listActiveForPatient(id);
    res.json({ targets });
  } catch (error) {
    logger.error('Error listing escalation targets', error, { patientId: req.params.id });
    res.status(500).json({ error: 'Failed to list escalation targets' });
  }
});

/**
 * POST /api/patients/:id/escalation-targets
 * Add an escalation contact for a patient (caregiver/family member by default).
 */
router.post('/:id/escalation-targets', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const patient = await patientRepository.findById(id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const {
      kind,
      name,
      phone,
      relationship,
      minLevel,
      priorityOrder,
      // Block 11 (caregiver as primary contact)
      isPrimaryContact,
      relationshipToPatient,
      consentAttested,
    } = req.body ?? {};
    const allowedKinds = ['family_seat', 'self_provided_clinician'];
    const targetKind = kind === undefined ? 'family_seat' : kind;
    if (!allowedKinds.includes(targetKind)) {
      res.status(400).json({ error: `kind must be one of: ${allowedKinds.join(', ')}` });
      return;
    }
    if (!phone || typeof phone !== 'string') {
      res.status(400).json({ error: 'phone is required' });
      return;
    }
    const normalizedPhone = normalizePatientPhoneNumber(phone);
    if (!normalizedPhone.ok) {
      res.status(400).json({ error: normalizedPhone.reason || 'Invalid phone number' });
      return;
    }
    if (minLevel !== undefined && !['moderate', 'urgent', 'emergency'].includes(minLevel)) {
      res.status(400).json({ error: `Invalid minLevel "${minLevel}"` });
      return;
    }
    if (
      priorityOrder !== undefined &&
      (!Number.isInteger(priorityOrder) || priorityOrder < 0)
    ) {
      res.status(400).json({ error: 'priorityOrder must be a non-negative integer' });
      return;
    }

    // Block 11: coded relationship + primary-contact toggle. Turning the toggle
    // on requires the clinician's consent attestation — that is the whole
    // basis on which Heather will discuss the patient's care with this person.
    const { isCaregiverRelationship } = await import(
      '../../../../packages/storage/src/lib/outbound-dial-target'
    );
    if (relationshipToPatient !== undefined && relationshipToPatient !== null && !isCaregiverRelationship(relationshipToPatient)) {
      res.status(400).json({ error: 'relationshipToPatient must be one of: spouse, child, grandchild, aide, friend, other' });
      return;
    }
    if (isPrimaryContact === true && targetKind !== 'family_seat') {
      res.status(400).json({ error: 'Only a family/caregiver contact can be the primary contact' });
      return;
    }
    if (isPrimaryContact === true && consentAttested !== true) {
      res.status(400).json({
        error: 'consentAttested is required to make this person the primary contact (the patient agreed Heather may discuss their care with them)',
      });
      return;
    }

    const { escalationTargetRepository } = await import(
      '../../../../packages/storage/src/repositories/escalation-target-repository'
    );
    let target = await escalationTargetRepository.create({
      patientId: id,
      kind: targetKind,
      name: typeof name === 'string' && name.trim() ? name.trim() : null,
      phone: normalizedPhone.e164,
      relationship:
        typeof relationship === 'string' && relationship.trim() ? relationship.trim() : null,
      relationshipToPatient: relationshipToPatient ?? null,
      minLevel: minLevel ?? 'moderate',
      priorityOrder: priorityOrder ?? 0,
    });
    if (isPrimaryContact === true) {
      target =
        (await escalationTargetRepository.setPrimaryContact(id, target.id, {
          relationshipToPatient: relationshipToPatient ?? null,
          consent: true,
        })) ?? target;
    }
    logger.info('Escalation target added', {
      patientId: id,
      targetId: target.id,
      kind: targetKind,
      isPrimaryContact: target.isPrimaryContact,
      userId: req.user?.id,
    });
    res.status(201).json({ target });
  } catch (error) {
    logger.error('Error creating escalation target', error, { patientId: req.params.id });
    res.status(500).json({ error: 'Failed to create escalation target' });
  }
});

/**
 * PATCH /api/patients/:id/escalation-targets/:targetId/primary   (Block 11)
 * Body: { isPrimaryContact: boolean, relationshipToPatient?: enum, consentAttested?: boolean }
 * "Heather should call this person instead of the patient." Turning it on
 * requires consentAttested; turning it off makes the patient their own contact.
 */
router.patch('/:id/escalation-targets/:targetId/primary', async (req: Request, res: Response) => {
  try {
    const { id, targetId } = req.params;
    const patient = await patientRepository.findById(id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    const { isPrimaryContact, relationshipToPatient, consentAttested } = req.body ?? {};
    if (typeof isPrimaryContact !== 'boolean') {
      res.status(400).json({ error: 'isPrimaryContact (boolean) is required' });
      return;
    }
    const { isCaregiverRelationship } = await import(
      '../../../../packages/storage/src/lib/outbound-dial-target'
    );
    if (relationshipToPatient !== undefined && relationshipToPatient !== null && !isCaregiverRelationship(relationshipToPatient)) {
      res.status(400).json({ error: 'relationshipToPatient must be one of: spouse, child, grandchild, aide, friend, other' });
      return;
    }
    const { escalationTargetRepository } = await import(
      '../../../../packages/storage/src/repositories/escalation-target-repository'
    );
    const existing = await escalationTargetRepository.findById(targetId);
    if (!existing || existing.patientId !== id || !existing.active) {
      res.status(404).json({ error: 'Contact not found' });
      return;
    }
    if (isPrimaryContact) {
      if (existing.kind !== 'family_seat') {
        res.status(400).json({ error: 'Only a family/caregiver contact can be the primary contact' });
        return;
      }
      if (consentAttested !== true) {
        res.status(400).json({
          error: 'consentAttested is required to make this person the primary contact (the patient agreed Heather may discuss their care with them)',
        });
        return;
      }
      const target = await escalationTargetRepository.setPrimaryContact(id, targetId, {
        relationshipToPatient: relationshipToPatient ?? undefined,
        consent: true,
      });
      logger.info('Primary contact set to caregiver', { patientId: id, targetId, userId: req.user?.id });
      res.json({ target });
      return;
    }
    await escalationTargetRepository.setPrimaryContact(id, null);
    logger.info('Primary contact cleared (patient is their own contact)', { patientId: id, targetId, userId: req.user?.id });
    res.json({ target: { ...existing, isPrimaryContact: false } });
  } catch (error) {
    logger.error('Error updating primary contact', error, { patientId: req.params.id });
    res.status(500).json({ error: 'Failed to update primary contact' });
  }
});

/**
 * DELETE /api/patients/:id/escalation-targets/:targetId
 * Deactivate an escalation contact (soft delete — history stays auditable).
 */
router.delete('/:id/escalation-targets/:targetId', async (req: Request, res: Response) => {
  try {
    const { id, targetId } = req.params;
    const patient = await patientRepository.findById(id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    const { escalationTargetRepository } = await import(
      '../../../../packages/storage/src/repositories/escalation-target-repository'
    );
    const target = await escalationTargetRepository.findById(targetId);
    if (!target || target.patientId !== id) {
      res.status(404).json({ error: 'Escalation target not found' });
      return;
    }
    await escalationTargetRepository.deactivate(targetId);
    logger.info('Escalation target deactivated', {
      patientId: id,
      targetId,
      userId: req.user?.id,
    });
    res.json({ success: true });
  } catch (error) {
    logger.error('Error deactivating escalation target', error, { patientId: req.params.id });
    res.status(500).json({ error: 'Failed to deactivate escalation target' });
  }
});

/* ---------------------------------------------------------------------------
 * Care-manager appointments (appointments as the 5th protocol component).
 *
 * Home visits and follow-ups a CM books by hand land in `scheduled_appointments`
 * with source 'cm_scheduled' — the same table the AI scheduling detector writes
 * to, so nothing new has to be taught to read them. With
 * FEATURE_APPOINTMENTS_CONTEXT on, they flow into voice context automatically
 * and Heather aligns with the care managers' visit schedule.
 *
 * These endpoints are NOT flag-gated: entering an appointment is always safe.
 * The flag governs only whether Heather is told about it.
 * ------------------------------------------------------------------------ */

/**
 * GET /api/patients/:id/appointments
 * Merged upcoming view: appointments + approved scheduled appointments +
 * scheduled_visit protocol anchors, soonest first.
 */
router.get('/:id/appointments', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const patient = await patientRepository.findById(id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const { loadUpcomingAppointments } = await import('../lib/appointments-context');
    const { scheduledAppointmentRepository } = await import(
      '../../../../packages/storage/src/repositories/scheduled-appointment-repository'
    );
    const { appointmentStatusHistoryRepository } = await import(
      '../../../../packages/storage/src/repositories/appointment-status-history-repository'
    );
    const { coordinatorAppointmentRequestRepository } = await import(
      '../../../../packages/storage/src/repositories/coordinator-appointment-request-repository'
    );

    const { patientProtocolRepository } = await import(
      '../../../../packages/storage/src/repositories/patient-protocol-repository'
    );

    const [upcoming, all, statusHistory, coordinatorRequest, activeProtocols] = await Promise.all([
      loadUpcomingAppointments(id),
      scheduledAppointmentRepository.findByPatientId(id),
      appointmentStatusHistoryRepository.listForPatient(id),
      coordinatorAppointmentRequestRepository.findLatestForPatient(id),
      patientProtocolRepository.findActiveByPatientId(id),
    ]);

    // The patient's scheduling timezone — the same source the reminder texts use
    // (resolveSchedulingTimeZone), so the card renders appointment times exactly
    // as the patient was told rather than in the viewer's browser tz.
    const timeZone = activeProtocols[0]
      ? await patientProtocolRepository.resolveSchedulingTimeZone(activeProtocols[0].id)
      : 'America/New_York';

    res.json({
      // Patient-local timezone so times render the way the reminder texts do.
      timeZone,
      // Standing coordinator/navigator number (editable in the appointment card).
      coordinatorPhone: patient.coordinatorPhone ?? null,
      // Latest coordinator booking request, so the card can show its state.
      coordinatorBooking: coordinatorRequest
        ? {
            status: coordinatorRequest.status,
            availability: coordinatorRequest.availability ?? null,
            bookedSlotLabel: coordinatorRequest.bookedSlotLabel ?? null,
            updatedAt: coordinatorRequest.updatedAt?.toISOString() ?? null,
          }
        : null,
      upcoming: upcoming.map((item) => ({
        date: item.date.toISOString(),
        label: item.label,
        provider: item.provider ?? null,
        location: item.location ?? null,
        confirmed: item.confirmed,
        source: item.source,
      })),
      // Editable rows (the merged view above is read-only by design — protocol
      // anchors and clinic appointments aren't CM-owned).
      scheduledAppointments: all,
      // Day-of attendance the patient reported on a call (FEATURE_APPOINTMENT_LOOP):
      // went / didn't-go + the reason they gave. A quiet record for the patient
      // page — never a queue entry. Newest first (repository order).
      attendance: statusHistory
        .filter((row) => row.status === 'attended' || row.status === 'no_show')
        .map((row) => ({
          status: row.status,
          reason: row.barrierReason ?? null,
          detail: row.detail ?? null,
          recordedAt: row.recordedAt.toISOString(),
        })),
    });
  } catch (error) {
    logger.error('Error listing patient appointments', error, { patientId: req.params.id });
    res.status(500).json({ error: 'Failed to list appointments' });
  }
});

/**
 * PUT /api/patients/:id/coordinator-phone
 * Set (or clear) the standing coordinator/navigator number used by the
 * FEATURE_COORDINATOR_BOOKING flow. Edited from the appointment section.
 */
router.put('/:id/coordinator-phone', requireClinicalStaff, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const patient = await patientRepository.findById(id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    const raw = req.body?.coordinatorPhone;
    if (raw !== null && typeof raw !== 'string') {
      res.status(400).json({ error: 'coordinatorPhone must be a string or null' });
      return;
    }
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    // Basic sanity: allow digits, spaces, and + ( ) - . ; empty clears it.
    if (trimmed && !/^[+\d][\d\s().-]{6,}$/.test(trimmed)) {
      res.status(400).json({ error: 'coordinatorPhone does not look like a phone number' });
      return;
    }
    const updated = await patientRepository.updatePatient(id, { coordinatorPhone: trimmed || null });
    res.json({ coordinatorPhone: updated.coordinatorPhone ?? null });
  } catch (error) {
    logger.error('Error updating coordinator phone', error, { patientId: req.params.id });
    res.status(500).json({ error: 'Failed to update coordinator number' });
  }
});

/**
 * POST /api/patients/:id/appointments
 * Book a CM-entered appointment (home visit, follow-up, …). Written as
 * confirmed because a care manager entering it IS the confirmation.
 */
router.post('/:id/appointments', requireClinicalStaff, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const patient = await patientRepository.findById(id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const { appointmentType, date, provider, location, reason, priority } = req.body ?? {};

    if (!appointmentType || typeof appointmentType !== 'string' || !appointmentType.trim()) {
      res.status(400).json({ error: 'appointmentType is required' });
      return;
    }
    if (!date || typeof date !== 'string') {
      res.status(400).json({ error: 'date is required (ISO 8601)' });
      return;
    }
    const confirmedDate = new Date(date);
    if (Number.isNaN(confirmedDate.getTime())) {
      res.status(400).json({ error: 'date must be a valid ISO 8601 timestamp' });
      return;
    }
    if (priority !== undefined && !['urgent', 'normal', 'low'].includes(priority)) {
      res.status(400).json({ error: 'priority must be one of: urgent, normal, low' });
      return;
    }

    const { scheduledAppointmentRepository } = await import(
      '../../../../packages/storage/src/repositories/scheduled-appointment-repository'
    );
    const appointment = await scheduledAppointmentRepository.create({
      patientId: id,
      appointmentType: appointmentType.trim(),
      confirmedDate,
      provider: typeof provider === 'string' && provider.trim() ? provider.trim() : null,
      location: typeof location === 'string' && location.trim() ? location.trim() : null,
      reason: typeof reason === 'string' && reason.trim() ? reason.trim() : null,
      source: 'cm_scheduled',
      status: 'confirmed',
      priority: priority ?? 'normal',
      reviewedAt: new Date(),
      reviewedBy: req.user?.id,
    });

    logger.info('CM appointment created', {
      patientId: id,
      appointmentId: appointment.id,
      appointmentType: appointment.appointmentType,
      userId: req.user?.id,
    });
    res.status(201).json({ appointment });
  } catch (error) {
    logger.error('Error creating patient appointment', error, { patientId: req.params.id });
    res.status(500).json({ error: 'Failed to create appointment' });
  }
});

/**
 * PATCH /api/patients/:id/appointments/:appointmentId
 * Reschedule or cancel a CM-entered appointment.
 */
router.patch(
  '/:id/appointments/:appointmentId',
  requireClinicalStaff,
  async (req: Request, res: Response) => {
    try {
      const { id, appointmentId } = req.params;
      const patient = await patientRepository.findById(id);
      if (!patient || !patientVisibleInScope(req, patient)) {
        res.status(404).json({ error: 'Patient not found' });
        return;
      }

      const { scheduledAppointmentRepository } = await import(
        '../../../../packages/storage/src/repositories/scheduled-appointment-repository'
      );
      const existing = await scheduledAppointmentRepository.findById(appointmentId);
      if (!existing || existing.patientId !== id) {
        res.status(404).json({ error: 'Appointment not found' });
        return;
      }

      const { date, appointmentType, provider, location, reason, cancel, cancelReason } =
        req.body ?? {};

      if (cancel === true) {
        const cancelled = await scheduledAppointmentRepository.cancel(
          appointmentId,
          typeof cancelReason === 'string' && cancelReason.trim()
            ? cancelReason.trim()
            : 'Cancelled by care manager',
          req.user?.id
        );
        logger.info('CM appointment cancelled', {
          patientId: id,
          appointmentId,
          userId: req.user?.id,
        });
        res.json({ appointment: cancelled });
        return;
      }

      const updates: Record<string, unknown> = {};
      if (date !== undefined) {
        const parsed = new Date(String(date));
        if (Number.isNaN(parsed.getTime())) {
          res.status(400).json({ error: 'date must be a valid ISO 8601 timestamp' });
          return;
        }
        updates.confirmedDate = parsed;
      }
      if (appointmentType !== undefined) {
        if (typeof appointmentType !== 'string' || !appointmentType.trim()) {
          res.status(400).json({ error: 'appointmentType must be a non-empty string' });
          return;
        }
        updates.appointmentType = appointmentType.trim();
      }
      if (provider !== undefined) {
        updates.provider = typeof provider === 'string' && provider.trim() ? provider.trim() : null;
      }
      if (location !== undefined) {
        updates.location = typeof location === 'string' && location.trim() ? location.trim() : null;
      }
      if (reason !== undefined) {
        updates.reason = typeof reason === 'string' && reason.trim() ? reason.trim() : null;
      }

      if (Object.keys(updates).length === 0) {
        res.status(400).json({ error: 'No updatable fields provided' });
        return;
      }

      const updated = await scheduledAppointmentRepository.update(appointmentId, updates);
      logger.info('CM appointment updated', {
        patientId: id,
        appointmentId,
        fields: Object.keys(updates),
        userId: req.user?.id,
      });
      res.json({ appointment: updated });
    } catch (error) {
      logger.error('Error updating patient appointment', error, {
        patientId: req.params.id,
        appointmentId: req.params.appointmentId,
      });
      res.status(500).json({ error: 'Failed to update appointment' });
    }
  }
);

/**
 * PATCH /api/patients/:id/coverage  (FEATURE_ED_TRANSITIONS; 404 when off)
 *
 * The care team's answer to `no_action_until_coverage_known`. A care manager
 * confirms what the coverage actually is, and routing runs again immediately —
 * that is the whole point of the route: without the re-route, a requirement
 * parked on "coverage unknown" would sit there until the next contact.
 *
 * Writes an APPEND-ONLY `care_team` coverage observation (the history is the
 * audit trail), and only when a payerClass is supplied does it also move
 * `patients.payer` + the confirmation stamp. `resolveCoverageForRouting` treats
 * a `care_team` observation as authoritative over a conflicting record, which
 * is exactly how a conflict gets unstuck.
 */
router.patch('/:id/coverage', requireClinicalStaff, async (req: Request, res: Response) => {
  if (!isFeatureEnabled('FEATURE_ED_TRANSITIONS')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  try {
    const { id } = req.params;
    const patient = await patientRepository.findById(id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const validation = validateCoverageUpdate(req.body);
    if (!validation.ok) {
      res.status(400).json({ error: validation.error, field: validation.field });
      return;
    }
    const { eligibilityStatus, payerClass, planLabel, detail } = validation.value;

    const { coverageObservationRepository } = await import(
      '../../../../packages/storage/src/repositories/coverage-observation-repository'
    );
    const now = new Date();
    const observation = await coverageObservationRepository.record({
      patientId: id,
      source: 'care_team',
      eligibilityStatus,
      ...(payerClass ? { payerClass } : {}),
      ...(planLabel ? { planLabel } : {}),
      ...(detail ? { detail } : {}),
      // A care-team entry is the record, so it never contradicts itself.
      ...(payerClass ? { matchesRecord: true } : {}),
      recordedAt: now,
    });

    const payerOfRecord = payerClass ? payerOfRecordFor(payerClass) : null;
    if (payerOfRecord) {
      await patientRepository.updatePatient(id, {
        payer: payerOfRecord,
        payerConfirmedAt: now,
        payerConfirmedSource: 'care_team',
        ...(planLabel ? { payerPlanLabel: planLabel } : {}),
      });
    }

    // heather-action: coverage_confirmed — the care team answered the question
    // that blocked routing; re-run it now rather than waiting for a contact.
    const { routeOpenRequirementsForPatient } = await import('../lib/ed-transitions-post-call');
    const routing = await routeOpenRequirementsForPatient(id, { now }).catch((error) => {
      logger.error('Coverage update: re-routing follow-up requirements failed', error, {
        patientId: id,
      });
      return { routed: 0 };
    });

    logger.info('Coverage confirmed by the care team', {
      callflowEvent: 'ed_transitions.coverage.care_team_confirmed',
      patientId: id,
      eligibilityStatus,
      payerClass: payerClass ?? null,
      requirementsRouted: routing.routed,
      userId: req.user?.id,
    });

    res.json({
      observation,
      payer: payerOfRecord ?? patient.payer ?? null,
      requirementsRouted: routing.routed,
    });
  } catch (error) {
    logger.error('Error updating patient coverage', error, { patientId: req.params.id });
    res.status(500).json({ error: 'Failed to update coverage' });
  }
});

/**
 * POST /api/patients/:id/restart-journey (admin only, no flag)
 *
 * Puts the patient back to "just enrolled": the newest protocol starts over
 * from now, other protocols are cancelled, open alerts and the care-team tasks
 * tied to them are closed and open verification loops are withdrawn. Nothing
 * is deleted. Body: { confirm: 'RESTART', reason?: string (<= 500) }.
 */
router.post('/:id/restart-journey', requireAdmin, async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as { confirm?: unknown; reason?: unknown };
    if (body.confirm !== RESTART_JOURNEY_CONFIRMATION) {
      res.status(400).json({ error: `Send confirm: '${RESTART_JOURNEY_CONFIRMATION}' to restart this journey.` });
      return;
    }
    if (body.reason !== undefined && body.reason !== null && typeof body.reason !== 'string') {
      res.status(400).json({ error: 'reason must be text.' });
      return;
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (reason.length > RESTART_JOURNEY_REASON_MAX) {
      res.status(400).json({ error: `reason must be ${RESTART_JOURNEY_REASON_MAX} characters or fewer.` });
      return;
    }

    const patient = await patientRepository.findById(req.params.id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const result = await restartPatientJourney({
      patientId: patient.id,
      reason: reason || null,
      actor: {
        userId: req.user?.id,
        role: req.user?.role,
        department: req.user?.department ?? null,
        orgScopeIds: req.orgScope?.organizationIds,
        name: req.user?.name ?? null,
      },
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    logger.error('Failed to restart patient journey', { patientId: req.params.id, error: error instanceof Error ? error.name : 'unknown' });
    res.status(500).json({ error: 'Failed to restart the journey' });
  }
});

/**
 * GET /api/patients/:id/journey-restarts/latest
 * The most recent restart for the profile's "Journey restarted on ..." line.
 */
router.get('/:id/journey-restarts/latest', async (req: Request, res: Response) => {
  try {
    const patient = await patientRepository.findById(req.params.id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    const row = await patientJourneyRestartRepository.latestForPatient(patient.id);
    res.json({
      restart: row ? { at: row.createdAt, byName: row.restartedByName ?? null, reason: row.reason ?? null } : null,
    });
  } catch (error) {
    logger.error('Failed to load the latest journey restart', { patientId: req.params.id, error: error instanceof Error ? error.name : 'unknown' });
    res.status(500).json({ error: 'Failed to load the latest journey restart' });
  }
});

/** The optional reason on a stop or resume: text, at most OUTREACH_STOP_REASON_MAX characters. */
function readOutreachStopReason(body: { reason?: unknown }, res: Response): string | null | undefined {
  if (body.reason !== undefined && body.reason !== null && typeof body.reason !== 'string') {
    res.status(400).json({ error: 'reason must be text.' });
    return undefined;
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length > OUTREACH_STOP_REASON_MAX) {
    res.status(400).json({ error: `reason must be ${OUTREACH_STOP_REASON_MAX} characters or fewer.` });
    return undefined;
  }
  return reason || null;
}

/**
 * GET /api/patients/:id/outreach-stop
 * The open outreach stop for the profile banner; { stop: null } when outreach
 * is not stopped. Readable by the patient's care team, not only admins, so
 * everyone sees why Heather is not calling.
 */
router.get('/:id/outreach-stop', async (req: Request, res: Response) => {
  try {
    const patient = await patientRepository.findById(req.params.id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }
    res.json({ stop: await getPatientOutreachStop(patient.id) });
  } catch (error) {
    logger.error('Failed to load the outreach stop', { patientId: req.params.id, error: error instanceof Error ? error.name : 'unknown' });
    res.status(500).json({ error: 'Failed to load the outreach stop' });
  }
});

/**
 * POST /api/patients/:id/outreach-stop (admin only, no flag)
 * Stop every call, text and planned contact for this patient: active and
 * paused protocols are cancelled with their pending touchpoints, and nothing
 * automated may contact or schedule them until an admin allows outreach again.
 * Body: { confirm: 'STOP', reason?: string (<= 500) }. 201 = stopped now,
 * 200 = it was already stopped (anything scheduled since is cancelled).
 */
router.post('/:id/outreach-stop', requireAdmin, async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as { confirm?: unknown; reason?: unknown };
    if (body.confirm !== OUTREACH_STOP_CONFIRMATION) {
      res.status(400).json({ error: `Send confirm: '${OUTREACH_STOP_CONFIRMATION}' to stop outreach for this patient.` });
      return;
    }
    const reason = readOutreachStopReason(body, res);
    if (reason === undefined) return;

    const patient = await patientRepository.findById(req.params.id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const result = await stopPatientOutreach({
      patientId: patient.id,
      reason,
      actor: { userId: req.user?.id ?? null, name: req.user?.name ?? req.user?.email ?? null },
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    logger.error('Failed to stop patient outreach', { patientId: req.params.id, error: error instanceof Error ? error.name : 'unknown' });
    res.status(500).json({ error: 'Failed to stop outreach. Nothing was changed; try again.' });
  }
});

/**
 * POST /api/patients/:id/outreach-stop/resume (admin only, no flag)
 * Allow outreach again. Nothing the stop cancelled comes back; assign a
 * protocol or restart the journey to start calls again. Body: { reason? }.
 */
router.post('/:id/outreach-stop/resume', requireAdmin, async (req: Request, res: Response) => {
  try {
    const reason = readOutreachStopReason((req.body ?? {}) as { reason?: unknown }, res);
    if (reason === undefined) return;

    const patient = await patientRepository.findById(req.params.id);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const result = await resumePatientOutreach({
      patientId: patient.id,
      reason,
      actor: { userId: req.user?.id ?? null, name: req.user?.name ?? req.user?.email ?? null },
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    logger.error('Failed to resume patient outreach', { patientId: req.params.id, error: error instanceof Error ? error.name : 'unknown' });
    res.status(500).json({ error: 'Failed to allow outreach again' });
  }
});

export default router;
