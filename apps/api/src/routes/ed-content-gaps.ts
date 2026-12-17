/**
 * ED knowledge bank — content gaps (FEATURE_ED_KNOWLEDGE_BANK) — /api/ed-knowledge/*.
 *
 * Questions ED patients asked that Heather could not answer from approved
 * sources (outcome `content_gap` / `interaction_deferred`). Brock and the ED
 * clinicians read them here and write the approved answer.
 *
 * Gating:
 *   - flag off → 404 on every endpoint (dark like every other flagged surface).
 *   - reads: admin, or a user whose `users.department` is 'ed' (the ED pilot
 *     lane — scripts/set-user-department.ts). Clinical Studio reviewers never
 *     reach this: requireAuth already refuses them off the studio allowlist.
 *   - writes (PATCH): admin only.
 *   - org scope: req.orgScope from requireAuth (admin = unscoped; everyone
 *     else = their org memberships, [] under FEATURE_ORG_ISOLATION with none).
 *
 * The CSV export carries no patient identifiers (contentGapsToCsv).
 *
 * Handlers are exported so the route test can call them with fake req/res.
 */
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import {
  contentGapsToCsv,
  edKnowledgeAnswerRepository,
  groupGapsByCondition,
  type ContentGapFilter,
} from '../../../../packages/storage/src/repositories/ed-knowledge-answer-repository';
import { ED_CONTENT_GAP_OUTCOMES } from '../../../../packages/storage/src/schema';
import { CONDITION_NAMES } from '../lib/ed-knowledge/parse-brock';
import { isFeatureEnabled } from '../lib/feature-flags';
import { requireAdmin, requireAuth } from '../middleware/auth';

const logger = createLogger('ed-content-gaps-routes');
const router = express.Router();

export const GAP_STATUSES = ['open', 'answered', 'dismissed'] as const;
export type GapStatus = (typeof GAP_STATUSES)[number];
const MAX_ANSWER_LENGTH = 4000;

/** Admin, or a member of the ED pilot department. */
export function canViewContentGaps(user: { role?: string | null; department?: string | null } | undefined): boolean {
  if (!user) return false;
  return user.role === 'admin' || user.department === 'ed';
}

export function conditionDisplayName(condition: string): string {
  return (CONDITION_NAMES as Record<string, string>)[condition] ?? (condition === 'unknown' ? 'No condition matched' : condition);
}

/** Flag gate first so a dark surface answers 404 before any auth detail leaks. */
export function requireKnowledgeBankEnabled(_req: Request, res: Response, next: NextFunction): void {
  if (!isFeatureEnabled('FEATURE_ED_KNOWLEDGE_BANK')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
}

export function requireContentGapAccess(req: Request, res: Response, next: NextFunction): void {
  if (!canViewContentGaps(req.user)) {
    res.status(403).json({ error: 'Admin or ED department access required' });
    return;
  }
  next();
}

function parseDate(raw: unknown): Date | undefined | 'invalid' {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string') return 'invalid';
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? 'invalid' : d;
}

/** Caller's org scope + optional window. null organizationIds = all orgs. */
export function buildGapFilter(req: Request): { ok: true; filter: ContentGapFilter } | { ok: false; error: string } {
  const since = parseDate(req.query?.since);
  const until = parseDate(req.query?.until);
  if (since === 'invalid') return { ok: false, error: 'since must be an ISO date' };
  if (until === 'invalid') return { ok: false, error: 'until must be an ISO date' };
  const scope = req.orgScope?.organizationIds;
  return {
    ok: true,
    filter: {
      // Missing scope never widens: only an explicit null (platform/legacy) is all-orgs.
      organizationIds: scope === undefined ? [] : scope,
      ...(since ? { since } : {}),
      ...(until ? { until } : {}),
    },
  };
}

type PatchParse =
  | { ok: true; value: { gapStatus: GapStatus; approvedAnswer?: string | null } }
  | { ok: false; error: string };

export function parseGapPatchBody(body: unknown): PatchParse {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Request body must be an object' };
  }
  const input = body as Record<string, unknown>;
  if (typeof input.gapStatus !== 'string' || !(GAP_STATUSES as readonly string[]).includes(input.gapStatus)) {
    return { ok: false, error: `gapStatus must be one of ${GAP_STATUSES.join(', ')}` };
  }
  const value: { gapStatus: GapStatus; approvedAnswer?: string | null } = { gapStatus: input.gapStatus as GapStatus };
  if ('approvedAnswer' in input && input.approvedAnswer !== undefined) {
    if (input.approvedAnswer === null) {
      value.approvedAnswer = null;
    } else if (typeof input.approvedAnswer !== 'string') {
      return { ok: false, error: 'approvedAnswer must be a string' };
    } else {
      const trimmed = input.approvedAnswer.trim();
      if (trimmed.length > MAX_ANSWER_LENGTH) {
        return { ok: false, error: `approvedAnswer must be at most ${MAX_ANSWER_LENGTH} characters` };
      }
      value.approvedAnswer = trimmed || null;
    }
  }
  if (value.gapStatus === 'answered' && !value.approvedAnswer) {
    return { ok: false, error: 'approvedAnswer is required when marking a gap answered' };
  }
  return { ok: true, value };
}

export async function statusHandler(req: Request, res: Response): Promise<void> {
  res.json({ enabled: true, canEdit: req.user?.role === 'admin' });
}

export async function listContentGapsHandler(req: Request, res: Response): Promise<void> {
  const parsed = buildGapFilter(req);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  try {
    const [rows, outcomeCounts] = await Promise.all([
      edKnowledgeAnswerRepository.listContentGaps(parsed.filter),
      edKnowledgeAnswerRepository.countByOutcome(parsed.filter),
    ]);
    const groups = groupGapsByCondition(rows);
    const byId = new Map(rows.map((r) => [r.id, r]));
    // Totals are per gap row, not per condition (one gap can span conditions).
    const total = rows.length;
    const openTotal = rows.filter((r) => r.gapStatus === 'open' || r.gapStatus === null).length;
    res.json({
      groups: groups.map((g) => ({
        ...g,
        conditionName: conditionDisplayName(g.condition),
        // The editor needs the current answer; still no patient identifiers.
        examples: g.examples.map((e) => {
          const row = byId.get(e.id);
          return { ...e, approvedAnswer: row?.approvedAnswer ?? null, approvedBy: row?.approvedBy ?? null };
        }),
      })),
      total,
      openTotal,
      outcomeCounts,
      gapOutcomes: ED_CONTENT_GAP_OUTCOMES,
    });
  } catch (error) {
    logger.error('Failed to list ED content gaps', error);
    res.status(500).json({ error: 'Failed to load content gaps' });
  }
}

export async function exportContentGapsCsvHandler(req: Request, res: Response): Promise<void> {
  const parsed = buildGapFilter(req);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  try {
    const rows = await edKnowledgeAnswerRepository.listContentGaps(parsed.filter);
    const day = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="ed-content-gaps-${day}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(contentGapsToCsv(rows));
  } catch (error) {
    logger.error('Failed to export ED content gaps', error);
    res.status(500).json({ error: 'Failed to export content gaps' });
  }
}

export async function updateContentGapHandler(req: Request, res: Response): Promise<void> {
  const parsed = parseGapPatchBody(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const id = String(req.params?.id ?? '');
  try {
    const existing = await edKnowledgeAnswerRepository.findById(id);
    const scope = req.orgScope === undefined ? [] : req.orgScope.organizationIds;
    const inScope =
      !!existing &&
      (scope === null || (!!existing.organizationId && scope.includes(existing.organizationId)));
    // 404, not 403: an out-of-scope id is indistinguishable from a missing one.
    if (!existing || !inScope || !(ED_CONTENT_GAP_OUTCOMES as readonly string[]).includes(existing.outcome)) {
      res.status(404).json({ error: 'Content gap not found' });
      return;
    }
    const updated = await edKnowledgeAnswerRepository.setGapStatus(id, {
      gapStatus: parsed.value.gapStatus,
      ...(parsed.value.approvedAnswer !== undefined ? { approvedAnswer: parsed.value.approvedAnswer } : {}),
      approvedBy: parsed.value.gapStatus === 'answered' ? (req.user?.name || req.user?.email || null) : null,
    });
    if (!updated) {
      res.status(404).json({ error: 'Content gap not found' });
      return;
    }
    res.json({
      gap: {
        id: updated.id,
        gapStatus: updated.gapStatus,
        approvedAnswer: updated.approvedAnswer,
        approvedBy: updated.approvedBy,
        approvedAt: updated.approvedAt,
      },
    });
  } catch (error) {
    logger.error('Failed to update ED content gap', error, { id });
    res.status(500).json({ error: 'Failed to update content gap' });
  }
}

router.use(requireKnowledgeBankEnabled, requireAuth, requireContentGapAccess);
router.get('/status', statusHandler);
router.get('/content-gaps.csv', exportContentGapsCsvHandler);
router.get('/content-gaps', listContentGapsHandler);
router.patch('/content-gaps/:id', requireAdmin, updateContentGapHandler);

export { router as edContentGapsRoutes };
