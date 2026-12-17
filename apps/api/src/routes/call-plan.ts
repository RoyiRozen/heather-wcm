/**
 * Papers-first call plan API (WS-D, FEATURE_ED_CALL_PLAN; off -> 404 on everything
 * but /status). Clinical staff only, org-scoped, never logs a body.
 *
 *   GET  /api/call-plan/status                        { enabled }  (the flag)
 *   GET  /api/call-plan/enrollment                    { enabled }  (flag AND the org a new patient
 *                                                                  would be enrolled into is allowed)
 *   POST /api/call-plan/preview                       { plan: CallPlanPreviewView | null }
 *        Body: the papers' text as the enrollment form holds it. One model call
 *        through the builder (always validated); null on any failure.
 *   PUT  /api/call-plan/patients/:patientId/condition { outcome }
 *        Body: { whereToGoConditionId: <row id> | null }. The RA's override, through
 *        the runner's one writer; a rebuild follows.
 */
import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { WHERE_TO_GO_CONDITION_IDS, type WhereToGoConditionId } from '../../../../packages/triage/src/where-to-go/types';
import type { CallPlanPapers } from '../../../../packages/triage/src/call-plan/inputs';
import { getPilotOrgSlug, isFeatureEnabled } from '../lib/feature-flags';
import { requireAuth, requireClinicalStaff } from '../middleware/auth';
import { patientWritableInScope, resolveOrgScope, scopeOrgIds } from '../middleware/org-scope';
import { createRateLimiter } from '../middleware/rate-limit';
import { resolveEdKnowledgeSite } from '../lib/ed-knowledge';
import { buildCallPlan, type BuildCallPlanResult } from '../lib/call-plan/build';
import { realCallPlanChat } from '../lib/call-plan/ports';
import { loadCallPlanReferences } from '../lib/call-plan/references-loader';
import { isCallPlanOrgAllowed, setCallPlanConditionOverride, type CallPlanRunOutcome } from '../lib/call-plan/runner';
import { callPlanPreviewView } from '../lib/call-plan/view';

const logger = createLogger('call-plan-route');
const router = express.Router();
const previewLimiter = createRateLimiter({ name: 'call_plan_preview', max: 30, windowSeconds: 3600 });

/** Longest accepted text per field (the papers as the form holds them). */
export const PREVIEW_FIELD_MAX_CHARS = 20_000;

export interface CallPlanRouteDeps {
  orgSlugById(organizationId: string): Promise<string | null>;
  pilotOrgSlug(): string | null;
  build(papers: CallPlanPapers, enabledKb: ReturnType<typeof resolveEdKnowledgeSite>['enabled'], patientPhone: string | null): Promise<BuildCallPlanResult | null>;
  findPatient(id: string): Promise<{ id: string; organizationId?: string | null } | null | undefined>;
  setOverride(patientId: string, whereToGoConditionId: WhereToGoConditionId | null): Promise<CallPlanRunOutcome>;
  now(): Date;
}

const defaultDeps: CallPlanRouteDeps = {
  orgSlugById: async (id) => (await organizationRepository.getById(id).catch(() => null))?.slug ?? null,
  pilotOrgSlug: () => getPilotOrgSlug(),
  build: (papers, enabledKb, patientPhone) =>
    buildCallPlan(
      { papers, references: loadCallPlanReferences(), enabledKb, patientPhones: patientPhone ? [patientPhone] : [], now: new Date() },
      { chat: realCallPlanChat }
    ),
  findPatient: async (id) => (await patientRepository.findById(id)) ?? null,
  setOverride: (patientId, id) => setCallPlanConditionOverride(patientId, id),
  now: () => new Date(),
};

/**
 * The org a new patient enrolled by this user lands in, the create route's rule:
 * a single-org user's org; an unscoped user, PILOT_ORG_SLUG; anyone else (several
 * orgs, or a deny scope with none, R2 P2-26) none, so the preview is refused.
 */
export async function enrollingOrgSlug(req: Request, deps: CallPlanRouteDeps = defaultDeps): Promise<string | null> {
  const ids = scopeOrgIds(req);
  if (ids === undefined) return deps.pilotOrgSlug();
  if (ids.length === 1) return deps.orgSlugById(ids[0]);
  return null;
}

router.get('/status', (_req: Request, res: Response) => {
  res.json({ enabled: isFeatureEnabled('FEATURE_ED_CALL_PLAN') });
});

router.use((_req: Request, res: Response, next) => {
  if (!isFeatureEnabled('FEATURE_ED_CALL_PLAN')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  next();
});

export function enrollmentStatusHandler(deps: CallPlanRouteDeps = defaultDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      res.json({ enabled: isCallPlanOrgAllowed(await enrollingOrgSlug(req, deps)) });
    } catch (error) {
      logger.error('Error resolving the call plan enrollment status', error);
      res.json({ enabled: false });
    }
  };
}

function field(body: Record<string, unknown>, key: string): string | null | 'too_long' {
  const v = body[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') return null;
  if (v.length > PREVIEW_FIELD_MAX_CHARS) return 'too_long';
  return v.trim() ? v : null;
}

function lines(text: string | null): string[] {
  return (text ?? '')
    .split(/\r?\n|;/)
    .map((l) => l.replace(/^\s*[-*•]\s*/, '').trim())
    .filter(Boolean);
}

/** The enrollment form's text as the papers a preview plan is built from (all RA-confirmed). */
export function previewPapers(body: Record<string, unknown>): CallPlanPapers | 'too_long' | null {
  const keys = ['diagnosis', 'narrative', 'medicines', 'warningSymptoms', 'followUps'] as const;
  const values = Object.fromEntries(keys.map((k) => [k, field(body, k)])) as Record<(typeof keys)[number], string | null | 'too_long'>;
  if (Object.values(values).includes('too_long')) return 'too_long';
  const v = values as Record<(typeof keys)[number], string | null>;
  if (!Object.values(v).some(Boolean)) return null;
  const confirmedText = [
    v.diagnosis ? `Diagnosis: ${v.diagnosis}` : '',
    v.narrative ?? '',
    v.medicines ? `Medications:\n${v.medicines}` : '',
    v.warningSymptoms ? `Return to the emergency department if:\n${lines(v.warningSymptoms).map((l) => `- ${l}`).join('\n')}` : '',
    v.followUps ? `Follow-up:\n${v.followUps}` : '',
  ].filter(Boolean);
  return {
    pageTexts: [],
    confirmedText,
    parsed: {
      ...(v.diagnosis ? { diagnoses: lines(v.diagnosis) } : {}),
      ...(v.medicines ? { medications: lines(v.medicines) } : {}),
      ...(v.warningSymptoms ? { warningSymptoms: lines(v.warningSymptoms) } : {}),
    },
  };
}

export function previewHandler(deps: CallPlanRouteDeps = defaultDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const slug = await enrollingOrgSlug(req, deps);
      if (!isCallPlanOrgAllowed(slug)) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const papers = previewPapers(body);
      if (papers === 'too_long') {
        res.status(413).json({ error: 'Too much text' });
        return;
      }
      if (!papers) {
        res.json({ plan: null });
        return;
      }
      const phone = typeof body.patientPhone === 'string' && body.patientPhone.trim() ? body.patientPhone.trim() : null;
      const built = await deps.build(papers, resolveEdKnowledgeSite(slug).enabled, phone);
      logger.info('Call plan preview', {
        callflowEvent: 'call_plan.preview',
        userId: req.user?.id ?? null,
        built: Boolean(built),
        violations: built?.violations ?? 0,
      });
      res.json({ plan: built ? callPlanPreviewView(built.plan) : null });
    } catch (error) {
      logger.error('Error building a call plan preview', error);
      res.json({ plan: null });
    }
  };
}

export function conditionOverrideHandler(deps: CallPlanRouteDeps = defaultDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const raw = (req.body ?? {}).whereToGoConditionId;
      const id = raw === null ? null : typeof raw === 'string' && (WHERE_TO_GO_CONDITION_IDS as readonly string[]).includes(raw) ? (raw as WhereToGoConditionId) : undefined;
      if (id === undefined) {
        res.status(400).json({ error: 'Unknown condition' });
        return;
      }
      const patient = await deps.findPatient(req.params.patientId);
      if (!patient || !patientWritableInScope(scopeOrgIds(req), patient)) {
        res.status(404).json({ error: 'Patient not found' });
        return;
      }
      const outcome = await deps.setOverride(patient.id, id);
      res.json({ outcome });
    } catch (error) {
      logger.error('Error setting the call plan condition', error);
      res.status(500).json({ error: 'Failed to set the condition' });
    }
  };
}

router.get('/enrollment', requireAuth, resolveOrgScope, requireClinicalStaff, enrollmentStatusHandler());
router.post('/preview', requireAuth, resolveOrgScope, requireClinicalStaff, previewLimiter, previewHandler());
router.put('/patients/:patientId/condition', requireAuth, resolveOrgScope, requireClinicalStaff, conditionOverrideHandler());

export const callPlanRoutes = router;
