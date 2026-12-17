/**
 * Heather Activity Report routes (Laura's units, Wave 6). Read-only assembly
 * over Waves 1–5, mounted at /api/heather-activity.
 *
 *   GET  /patients/:patientId?days=       per-patient timeline (dashboard-only;
 *                                          carries PHI; org-scope guard on :patientId)
 *   GET  /weekly?organizationId=&end=     weekly rollup JSON for the caller's scope
 *   GET  /population?days=                population conductor view (Wave 7)
 *   GET  /weekly/preview?organizationId=  the e-mail HTML, for admins to eyeball
 *   GET  /orgs/:organizationId/weekly-recipients          (admin)
 *   PUT  /orgs/:organizationId/weekly-recipients          (admin) { recipients: string[] }
 *   PUT  /orgs/:organizationId/weekly-narrative?weekStart= (admin) { narrative }
 *                                          human-edited case-of-the-week text
 *
 * The weekly SEND lives on the cron route (/api/cron/weekly-evidence-pack).
 */

import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAdmin, requireAuth, requireClinicalStaff } from '../middleware/auth';
import {
  patientVisibleInScope,
  registerPatientParamScopeGuard,
  resolveOrgScope,
  scopeOrgIds,
} from '../middleware/org-scope';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { heatherActionRepository } from '../../../../packages/storage/src/repositories/heather-action-repository';
import { pendingItemRepository } from '../../../../packages/storage/src/repositories/pending-item-repository';
import { systemSettingsRepository } from '../../../../packages/storage/src/repositories/system-settings-repository';
import { loadPatientActivityTimeline, loadWeeklyRollup, weeklyNarrativeOverrideKey } from '../reporting/heather-activity-loader';
import { renderEvidencePackHtml } from '../reporting/heather-activity';
import { getWeeklyRecipients, previousCompleteWeek, setWeeklyRecipients } from '../reporting/weekly-evidence-email';
import { loadPopulationView } from '../metrics/population-loader';
import { isFeatureEnabled } from '../lib/feature-flags';
import { loadResolutionLedger } from '../metrics/resolution-ledger-loader';
import type { LedgerBucket, LedgerKind } from '../metrics/resolution-ledger';
import { assembleEpisode } from '../lib/ed-episode';
import { EpisodeNotFoundError, loadEpisodeInput, patientTimeZone } from '../lib/ed-episode-loader';
import { buildEpisodeDocumentationSnippet } from '../lib/care-documentation';
import { buildEpisodeBillingCard } from '../lib/episode-billing';
import { loadEpisodeBillingInput } from '../lib/episode-billing-loader';
import { renderEpisodeReceiptHtml } from '../reporting/episode-receipt';
import { buildNavigatorQueue } from '../metrics/navigator-queue';
import { careLoopRepository } from '../../../../packages/storage/src/repositories/care-loop-repository';
import { loopTitle } from '../lib/care-loops/text';
import { loadPathwayScoreboard } from '../metrics/pathway-scoreboard-loader';
import { approveAction } from '../../../../packages/triage/src/heather-actions';
import { shortId } from '../../../../packages/storage/src/lib/feedback-tasks-markdown';
import { initialsOf } from '../reporting/heather-activity';

const logger = createLogger('heather-activity-routes');
const router = express.Router();

router.use(requireAuth);
router.use(resolveOrgScope);
registerPatientParamScopeGuard(router, ['patientId']);

/** Resolve the org filter: explicit ?organizationId must be inside the scope. */
function resolveOrgIds(req: Request): { ok: true; orgIds: string[] | undefined } | { ok: false } {
  const scope = scopeOrgIds(req);
  const explicit = typeof req.query.organizationId === 'string' ? req.query.organizationId : null;
  if (explicit) {
    if (scope && !scope.includes(explicit)) return { ok: false };
    return { ok: true, orgIds: [explicit] };
  }
  return { ok: true, orgIds: scope };
}

function resolveWeek(req: Request, queryName: 'end' | 'week' = 'end'): { start: Date; end: Date } {
  const raw = req.query[queryName];
  const endRaw = typeof raw === 'string' ? new Date(raw) : null;
  if (endRaw && !Number.isNaN(endRaw.getTime())) {
    // Custom window: `days` back from `end` (default 7, max 90).
    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90);
    return { start: new Date(endRaw.getTime() - days * 86_400_000), end: endRaw };
  }
  return previousCompleteWeek(new Date());
}

const LEDGER_BUCKETS = new Set<LedgerBucket>([
  'resolved_alone',
  'resolved_with_patient',
  'handed_off',
  'escalated',
  'open',
]);
const LEDGER_KINDS = new Set<LedgerKind>([
  'escalation',
  'pending_item',
  'followup_requirement',
  'coverage',
  'teach_back',
  'care_loop',
]);

function resolutionLedgerEnabled(): boolean {
  return (
    isFeatureEnabled('FEATURE_ED_TRANSITIONS') ||
    isFeatureEnabled('FEATURE_CARE_TEAM_DIGEST')
  );
}

function edTransitionsEnabled(): boolean {
  return isFeatureEnabled('FEATURE_ED_TRANSITIONS');
}

function requireEdTransitionsRoute(_req: Request, res: Response, next: NextFunction): void {
  if (!edTransitionsEnabled()) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
}

router.get('/resolution-ledger/status', (_req: Request, res: Response) => {
  res.json({ enabled: resolutionLedgerEnabled() });
});

router.get('/resolution-ledger', async (req: Request, res: Response) => {
  if (!resolutionLedgerEnabled()) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  try {
    const org = resolveOrgIds(req);
    if (!org.ok) {
      res.status(403).json({ error: 'Organization outside your scope' });
      return;
    }
    if (!org.orgIds || org.orgIds.length !== 1) {
      res.status(400).json({ error: 'Exactly one organization is required' });
      return;
    }

    const patientId = typeof req.query.patientId === 'string' ? req.query.patientId : undefined;
    if (patientId) {
      const patient = await patientRepository.findById(patientId);
      if (!patient || !patientVisibleInScope(req, patient)) {
        res.status(404).json({ error: 'Patient not found' });
        return;
      }
    }

    const bucketRaw = typeof req.query.bucket === 'string' ? req.query.bucket : undefined;
    const kindRaw = typeof req.query.kind === 'string' ? req.query.kind : undefined;
    if (bucketRaw && !LEDGER_BUCKETS.has(bucketRaw as LedgerBucket)) {
      res.status(400).json({ error: 'Invalid bucket' });
      return;
    }
    if (kindRaw && !LEDGER_KINDS.has(kindRaw as LedgerKind)) {
      res.status(400).json({ error: 'Invalid kind' });
      return;
    }

    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90);
    const to = new Date();
    const from = new Date(to.getTime() - days * 86_400_000);
    const ledger = await loadResolutionLedger({
      organizationId: org.orgIds[0],
      from,
      to,
      patientId,
      presetKey: typeof req.query.presetKey === 'string' ? req.query.presetKey : undefined,
    });
    const rows = ledger.rows.filter(
      (row) =>
        (!bucketRaw || row.bucket === bucketRaw) &&
        (!kindRaw || row.kind === kindRaw)
    );
    res.json({ ...ledger, rows });
  } catch (error) {
    logger.error('Failed to load resolution ledger', error);
    res.status(500).json({ error: 'Failed to load resolution ledger' });
  }
});

router.get('/episode/status', (_req: Request, res: Response) => {
  res.json({ enabled: edTransitionsEnabled() });
});

router.get('/episode/:patientId', async (req: Request, res: Response) => {
  if (!edTransitionsEnabled()) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  try {
    const input = await loadEpisodeInput(req.params.patientId);
    const episode = assembleEpisode(input);
    const snippet = buildEpisodeDocumentationSnippet(episode);
    res.json({ ...episode, documentation: snippet ? [snippet] : [] });
  } catch (error) {
    if (error instanceof EpisodeNotFoundError) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    logger.error('Failed to load ED transition episode', error);
    res.status(500).json({ error: 'Failed to load episode' });
  }
});

router.get('/episode/:patientId/receipt', async (req: Request, res: Response) => {
  if (!edTransitionsEnabled()) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  try {
    const input = await loadEpisodeInput(req.params.patientId);
    const episode = assembleEpisode(input);
    res.type('text/html').send(renderEpisodeReceiptHtml(episode));
  } catch (error) {
    if (error instanceof EpisodeNotFoundError) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    logger.error('Failed to render ED transition episode receipt', error);
    res.status(500).json({ error: 'Failed to render episode receipt' });
  }
});

/**
 * G10 — the episode billing card, INPATIENT/TCM PATHWAY ONLY.
 *
 * Read-only, care-manager allowed, flag-gated. 404 whenever there is no TCM
 * period to show: a non-TCM preset (every ED treat-and-release pathway), no
 * discharge date, or an unknown patient. The frontend card renders only when
 * this route answers, so the repo rule "ED treat-and-release never starts a TCM
 * period" is enforced by the absence of an answer, not by UI copy.
 */
router.get(
  '/episode/:patientId/billing',
  requireEdTransitionsRoute,
  requireClinicalStaff,
  async (req: Request, res: Response) => {
    try {
      const input = await loadEpisodeBillingInput(req.params.patientId);
      const card = input ? buildEpisodeBillingCard(input) : null;
      if (!card) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      res.json(card);
    } catch (error) {
      logger.error('Failed to load the episode billing card', error);
      res.status(500).json({ error: 'Failed to load the episode billing card' });
    }
  }
);

router.get('/navigator-queue/status', (_req: Request, res: Response) => {
  res.json({ enabled: edTransitionsEnabled() });
});

router.get('/navigator-queue', requireEdTransitionsRoute, requireClinicalStaff, async (req: Request, res: Response) => {
  try {
    const org = resolveOrgIds(req);
    if (!org.ok) {
      res.status(403).json({ error: 'Organization outside your scope' });
      return;
    }
    if (!org.orgIds || org.orgIds.length !== 1) {
      res.status(400).json({ error: 'Exactly one organization is required' });
      return;
    }
    const organizationId = org.orgIds[0];
    const now = new Date();
    const today = new Date(now);
    today.setUTCHours(0, 0, 0, 0);
    const [handoffs, awaitingApproval, ledger] = await Promise.all([
      heatherActionRepository.listOpenHandoffsForOrg(organizationId),
      heatherActionRepository.listAwaitingApprovalForOrg(organizationId),
      loadResolutionLedger({ organizationId, from: today, to: now }),
    ]);

    const escalationIds = [...new Set(
      handoffs
        .filter((row) => row.refType === 'escalation' && row.refId)
        .map((row) => row.refId!)
    )];
    const pendingItemIds = [...new Set(
      handoffs
        .filter((row) => row.refType === 'pending_item' && row.refId)
        .map((row) => row.refId!)
    )];
    const [escalationRows, pendingItemRows] = await Promise.all([
      Promise.all(escalationIds.map((id) => escalationRepository.findById(id))),
      Promise.all(pendingItemIds.map((id) => pendingItemRepository.findById(id))),
    ]);
    const linkedEscalations = new Map(
      escalationRows.filter((row) => row !== undefined).map((row) => [row.id, row])
    );
    const linkedPendingItems = new Map(
      pendingItemRows.filter((row) => row !== undefined).map((row) => [row.id, row])
    );
    // Close the loop: a care-loop handoff stays in the queue only while its loop
    // is still handed off on THAT handoff (a hand back, close or waive drops it).
    const careLoopIds = [...new Set(
      handoffs
        .filter((row) => row.refType === 'care_loop' && row.refId)
        .map((row) => row.refId!)
    )];
    const careLoopRows = await Promise.all(careLoopIds.map((id) => careLoopRepository.getById(id)));
    const linkedCareLoops = new Map(
      careLoopRows.filter((row) => row !== undefined).map((row) => [row.id, row])
    );
    const closedPendingStatuses = new Set(['completed', 'resolved', 'closed', 'done']);
    const openHandoffs = handoffs.filter((handoff) => {
      if (handoff.refType === 'escalation' && handoff.refId) {
        const escalation = linkedEscalations.get(handoff.refId);
        return !escalation ||
          (escalation.verificationState !== 'confirmed' && !escalation.reviewedAt);
      }
      if (handoff.refType === 'pending_item' && handoff.refId) {
        const item = linkedPendingItems.get(handoff.refId);
        return !item ||
          (!item.completedAt && !item.verifiedAt && !closedPendingStatuses.has(item.status));
      }
      if (handoff.refType === 'care_loop' && handoff.refId) {
        const loop = linkedCareLoops.get(handoff.refId);
        return !!loop && loop.status === 'handed_off' && loop.handoffActionId === handoff.id;
      }
      return true;
    });

    const handoffPatientIds = [...new Set(openHandoffs.map((row) => row.patientId))];
    const patientIds = [...new Set([
      ...handoffPatientIds,
      ...awaitingApproval.map((row) => row.patientId),
    ])];
    const [patientRows, recentRows] = await Promise.all([
      patientRepository.findByIds(patientIds),
      Promise.all(
        handoffPatientIds.map((patientId) => heatherActionRepository.listForPatient(patientId))
      ),
    ]);
    const patients = new Map(
      [...patientRows.entries()].map(([patientId, patient]) => [
        patientId,
        {
          initials: initialsOf(patient.firstName, patient.lastName),
          shortId: shortId(patientId),
          timeZone: patientTimeZone(patient),
        },
      ])
    );
    const recentActionsByPatient = new Map(
      handoffPatientIds.map((patientId, index) => [patientId, recentRows[index]])
    );

    res.json(buildNavigatorQueue({
      openHandoffs,
      awaitingApproval,
      linkedEscalations,
      linkedPendingItems,
      recentActionsByPatient,
      patients,
      careLoops: new Map(
        [...linkedCareLoops.values()].map((loop) => [loop.id, { kind: loop.kind, title: loopTitle(loop), attempts: loop.attempts ?? [] }])
      ),
      ledgerTotalsToday: {
        handled: ledger.totals.resolvedAlone + ledger.totals.resolvedWithPatient,
        total: ledger.totals.identified,
      },
      now,
    }));
  } catch (error) {
    logger.error('Failed to load navigator queue', error);
    res.status(500).json({ error: 'Failed to load navigator queue' });
  }
});

router.get('/actions/status', (_req: Request, res: Response) => {
  res.json({ enabled: edTransitionsEnabled() });
});

router.post('/actions/:id/approve', requireEdTransitionsRoute, requireClinicalStaff, async (req: Request, res: Response) => {
  try {
    const action = await heatherActionRepository.getById(req.params.id);
    if (!action) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const patient = await patientRepository.findById(action.patientId);
    if (!patient || !patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const approved = await approveAction(action.id, req.user!.id);
    if (!approved) {
      res.status(409).json({ error: 'Action is not awaiting approval' });
      return;
    }
    // Approval only. A later task's coordinator sweep owns execution.
    res.json(approved);
  } catch (error) {
    logger.error('Failed to approve Heather action', error);
    res.status(500).json({ error: 'Failed to approve action' });
  }
});

router.get('/pathway-scoreboard/status', (_req: Request, res: Response) => {
  res.json({ enabled: edTransitionsEnabled() });
});

router.get('/pathway-scoreboard', async (req: Request, res: Response) => {
  if (!edTransitionsEnabled()) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  try {
    const org = resolveOrgIds(req);
    if (!org.ok) {
      res.status(403).json({ error: 'Organization outside your scope' });
      return;
    }
    if (!org.orgIds || org.orgIds.length !== 1) {
      res.status(400).json({ error: 'Exactly one organization is required' });
      return;
    }
    const { start, end } = resolveWeek(req, 'week');
    const scoreboard = await loadPathwayScoreboard({
      organizationId: org.orgIds[0],
      presetKey: typeof req.query.presetKey === 'string' ? req.query.presetKey : undefined,
      weekStart: start,
      now: end,
    });
    res.json(scoreboard);
  } catch (error) {
    logger.error('Failed to load pathway scoreboard', error);
    res.status(500).json({ error: 'Failed to load pathway scoreboard' });
  }
});

router.get('/patients/:patientId', async (req: Request, res: Response) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 180);
    const end = new Date();
    const start = new Date(end.getTime() - days * 86_400_000);
    const timeline = await loadPatientActivityTimeline({ patientId: req.params.patientId, start, end });
    res.json(timeline);
  } catch (error) {
    logger.error('Failed to load patient activity timeline', error);
    res.status(500).json({ error: 'Failed to load activity timeline' });
  }
});

router.get('/weekly', async (req: Request, res: Response) => {
  try {
    const org = resolveOrgIds(req);
    if (!org.ok) {
      res.status(403).json({ error: 'Organization outside your scope' });
      return;
    }
    const { start, end } = resolveWeek(req);
    const rollup = await loadWeeklyRollup({ start, end, organizationIds: org.orgIds });
    res.json(rollup);
  } catch (error) {
    logger.error('Failed to load weekly rollup', error);
    res.status(500).json({ error: 'Failed to load weekly rollup' });
  }
});

/**
 * Population conductor (Wave 7): every enrolled participant in scope with a
 * derived on_track / attention / failing status over the last `days` (default
 * 7, max 90). Read-only lens over Waves 1–6; links into existing patient views.
 */
router.get('/population', async (req: Request, res: Response) => {
  try {
    const org = resolveOrgIds(req);
    if (!org.ok) {
      res.status(403).json({ error: 'Organization outside your scope' });
      return;
    }
    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90);
    const end = new Date();
    const start = new Date(end.getTime() - days * 86_400_000);
    const view = await loadPopulationView({ start, end, organizationIds: org.orgIds });
    res.json(view);
  } catch (error) {
    logger.error('Failed to load population view', error);
    res.status(500).json({ error: 'Failed to load population view' });
  }
});

router.get('/weekly/preview', requireAdmin, async (req: Request, res: Response) => {
  try {
    const org = resolveOrgIds(req);
    if (!org.ok || !org.orgIds || org.orgIds.length !== 1) {
      res.status(400).json({ error: 'organizationId is required for a preview' });
      return;
    }
    const organization = await organizationRepository.getById(org.orgIds[0]);
    if (!organization) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }
    const { start, end } = resolveWeek(req);
    const rollup = await loadWeeklyRollup({ start, end, organizationIds: org.orgIds });
    res.type('text/html').send(renderEvidencePackHtml(rollup, organization.name));
  } catch (error) {
    logger.error('Failed to render weekly preview', error);
    res.status(500).json({ error: 'Failed to render weekly preview' });
  }
});

router.get('/orgs/:organizationId/weekly-recipients', requireAdmin, async (req: Request, res: Response) => {
  try {
    const recipients = await getWeeklyRecipients(req.params.organizationId);
    res.json({ organizationId: req.params.organizationId, recipients });
  } catch (error) {
    logger.error('Failed to read weekly recipients', error);
    res.status(500).json({ error: 'Failed to read weekly recipients' });
  }
});

router.put('/orgs/:organizationId/weekly-recipients', requireAdmin, async (req: Request, res: Response) => {
  try {
    const { recipients } = (req.body ?? {}) as { recipients?: unknown };
    if (!Array.isArray(recipients) || recipients.some((r) => typeof r !== 'string')) {
      res.status(400).json({ error: 'recipients must be an array of e-mail strings' });
      return;
    }
    const saved = await setWeeklyRecipients(req.params.organizationId, recipients as string[], req.user?.id);
    res.json({ organizationId: req.params.organizationId, recipients: saved });
  } catch (error) {
    logger.error('Failed to save weekly recipients', error);
    res.status(500).json({ error: 'Failed to save weekly recipients' });
  }
});

router.put('/orgs/:organizationId/weekly-narrative', requireAdmin, async (req: Request, res: Response) => {
  try {
    const weekStart = typeof req.query.weekStart === 'string' ? req.query.weekStart : null;
    if (!weekStart || !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
      res.status(400).json({ error: 'weekStart (YYYY-MM-DD) is required' });
      return;
    }
    const { narrative } = (req.body ?? {}) as { narrative?: unknown };
    if (typeof narrative !== 'string' || narrative.length > 2000) {
      res.status(400).json({ error: 'narrative must be a string of at most 2000 characters' });
      return;
    }
    await systemSettingsRepository.set(
      weeklyNarrativeOverrideKey(req.params.organizationId, weekStart),
      narrative.trim(),
      req.user?.id
    );
    res.json({ success: true, organizationId: req.params.organizationId, weekStart });
  } catch (error) {
    logger.error('Failed to save weekly narrative override', error);
    res.status(500).json({ error: 'Failed to save weekly narrative' });
  }
});

export { router as heatherActivityRoutes };
