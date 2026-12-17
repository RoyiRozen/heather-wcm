/**
 * ED episode record (FEATURE_ED_EPISODE_TRACKING) — /api/ed-episodes/*.
 *
 * The human side of the WCM ED episode: the closure-note review queue, one
 * patient's advisory plan + teach-back + follow-ups, the clinician teach-back
 * score override, and the de-identified follow-up study export.
 *
 * Gating (mirrors ed-content-gaps.ts):
 *   - flag off → 404 on every endpoint, before any auth detail leaks. The
 *     teach-back clinician-score PATCH also answers when FEATURE_ED_TEACHBACK_V2
 *     is on (the override belongs to teach-back v2 as much as to the episode).
 *   - reads: admin, or a user whose `users.department` is 'ed'.
 *   - writes (closure approve/return, clinician score): admin OR department
 *     'ed'. Unlike content-gap answers (admin-only authoring of approved
 *     content), these are the clinicians' own review work — the ED clinician
 *     closes the episode and grades the patient's words — so gating them to
 *     admin would leave nobody on the ED floor able to do the job.
 *   - the follow-up CSV is admin only (a study export across patients).
 *   - org scope: req.orgScope from requireAuth (null = all orgs; missing = none).
 *     Anything outside scope answers 404, indistinguishable from missing.
 *
 * Handlers are exported so the route test can call them with fake req/res.
 */
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { edEpisodeClosureRepository } from '../../../../packages/storage/src/repositories/ed-episode-closure-repository';
import { followupRequirementRepository } from '../../../../packages/storage/src/repositories/followup-requirement-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { teachBackAttemptRepository } from '../../../../packages/storage/src/repositories/teach-back-attempt-repository';
import { ED_EPISODE_CLOSURE_STATUSES, type EdEpisodeClosureStatus } from '../../../../packages/storage/src/schema';
import { isEdPatientRecord } from '../lib/ed-discharge-context';
import { ACTIVITY_SUMMARIES, logEdActivity } from '../lib/ed-episode/activity';
import { loadEpisodeState } from '../lib/ed-episode/loader';
import { isFeatureEnabled } from '../lib/feature-flags';
import {
  buildTopicStates,
  gapProfile,
  isTeachBackTopic,
  isTopicScore,
  TOPIC_LABELS,
  type TopicAttempt,
  type TopicScore,
} from '../lib/teach-back-v2/topics';
import { requireAdmin, requireAuth } from '../middleware/auth';

const logger = createLogger('ed-episodes-routes');
const router = express.Router();

const MAX_NOTE_LENGTH = 2000;

/** Admin, or a member of the ED pilot department. Reads AND clinician writes. */
export function canUseEdEpisodes(user: { role?: string | null; department?: string | null } | undefined): boolean {
  if (!user) return false;
  return user.role === 'admin' || user.department === 'ed';
}

export function requireEpisodeTrackingEnabled(_req: Request, res: Response, next: NextFunction): void {
  if (!isFeatureEnabled('FEATURE_ED_EPISODE_TRACKING')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
}

/** The clinician-score override is live under either flag. */
export function requireEpisodeOrTeachBackEnabled(_req: Request, res: Response, next: NextFunction): void {
  if (!isFeatureEnabled('FEATURE_ED_EPISODE_TRACKING') && !isFeatureEnabled('FEATURE_ED_TEACHBACK_V2')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
}

export function requireEdEpisodeAccess(req: Request, res: Response, next: NextFunction): void {
  if (!canUseEdEpisodes(req.user)) {
    res.status(403).json({ error: 'Admin or ED department access required' });
    return;
  }
  next();
}

/** null = all orgs; a missing scope never widens (it is "none"). */
function scopeOf(req: Request): string[] | null {
  const scope = req.orgScope?.organizationIds;
  return scope === undefined ? [] : scope;
}

export function orgInScope(scope: string[] | null, organizationId: string | null | undefined): boolean {
  if (scope === null) return true;
  return !!organizationId && scope.includes(organizationId);
}

/** Patient in the caller's scope, or null (→ 404). */
async function findPatientInScope(req: Request, patientId: string) {
  if (!patientId) return null;
  const patient = await patientRepository.findById(patientId);
  if (!patient || !orgInScope(scopeOf(req), patient.organizationId)) return null;
  return patient;
}

export function displayName(first: string | null | undefined, last: string | null | undefined): string {
  const f = (first ?? '').trim();
  const l = (last ?? '').trim();
  if (!f && !l) return 'Patient';
  return l ? `${f} ${l.charAt(0).toUpperCase()}.`.trim() : f;
}

function parseDate(raw: unknown): Date | undefined | 'invalid' {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string') return 'invalid';
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? 'invalid' : d;
}

export function parseReviewBody(body: unknown): { ok: true; reviewerNote: string | null } | { ok: false; error: string } {
  if (body === undefined || body === null) return { ok: true, reviewerNote: null };
  if (typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Request body must be an object' };
  const note = (body as Record<string, unknown>).reviewerNote;
  if (note === undefined || note === null) return { ok: true, reviewerNote: null };
  if (typeof note !== 'string') return { ok: false, error: 'reviewerNote must be a string' };
  const trimmed = note.trim();
  if (trimmed.length > MAX_NOTE_LENGTH) return { ok: false, error: `reviewerNote must be at most ${MAX_NOTE_LENGTH} characters` };
  return { ok: true, reviewerNote: trimmed || null };
}

export function parseClinicianScoreBody(
  body: unknown
): { ok: true; score: TopicScore; note: string | null } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Request body must be an object' };
  const input = body as Record<string, unknown>;
  if (!isTopicScore(input.score)) return { ok: false, error: 'score must be 0, 1, 2 or 3' };
  let note: string | null = null;
  if (input.note !== undefined && input.note !== null) {
    if (typeof input.note !== 'string') return { ok: false, error: 'note must be a string' };
    const trimmed = input.note.trim();
    if (trimmed.length > MAX_NOTE_LENGTH) return { ok: false, error: `note must be at most ${MAX_NOTE_LENGTH} characters` };
    note = trimmed || null;
  }
  return { ok: true, score: input.score, note };
}

const asScore = (v: unknown): TopicScore | null => (isTopicScore(v) ? v : null);

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export async function statusHandler(req: Request, res: Response): Promise<void> {
  res.json({ enabled: true, canExport: req.user?.role === 'admin' });
}

export async function listClosuresHandler(req: Request, res: Response): Promise<void> {
  const raw = req.query?.status;
  const status = (raw === undefined || raw === '' ? 'pending_review' : raw) as EdEpisodeClosureStatus;
  if (typeof status !== 'string' || !(ED_EPISODE_CLOSURE_STATUSES as readonly string[]).includes(status)) {
    res.status(400).json({ error: `status must be one of ${ED_EPISODE_CLOSURE_STATUSES.join(', ')}` });
    return;
  }
  try {
    const rows = await edEpisodeClosureRepository.listByStatus(status, scopeOf(req));
    res.json({
      status,
      closures: rows.map((r) => {
        const note = (r.note ?? {}) as Record<string, unknown>;
        return {
          id: r.id,
          patientId: r.patientId,
          patientName: displayName(r.patientFirstName, r.patientLastName),
          reason: r.reason,
          status: r.status,
          createdAt: r.createdAt,
          reviewedAt: r.reviewedAt ?? null,
          reviewerNote: r.reviewerNote ?? null,
          summary: typeof note.summary === 'string' ? note.summary : null,
          reviewChecklist: Array.isArray(note.reviewChecklist) ? note.reviewChecklist : [],
          note,
        };
      }),
    });
  } catch (error) {
    logger.error('Failed to list ED episode closures', error);
    res.status(500).json({ error: 'Failed to load closures' });
  }
}

function reviewHandler(decision: 'approved' | 'returned') {
  return async (req: Request, res: Response): Promise<void> => {
    const parsed = parseReviewBody(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const id = String(req.params?.id ?? '');
    try {
      const existing = await edEpisodeClosureRepository.findById(id);
      if (!existing || !orgInScope(scopeOf(req), existing.organizationId)) {
        res.status(404).json({ error: 'Closure not found' });
        return;
      }
      if (existing.status !== 'pending_review') {
        res.status(409).json({ error: 'Closure was already reviewed', status: existing.status });
        return;
      }
      const updated = await edEpisodeClosureRepository.review(id, {
        status: decision,
        reviewedByUserId: String(req.user?.id ?? ''),
        reviewerNote: parsed.reviewerNote,
      });
      if (!updated) {
        // Compare-and-set lost: someone else reviewed it between read and write.
        res.status(409).json({ error: 'Closure was already reviewed' });
        return;
      }
      logEdActivity({
        patientId: updated.patientId,
        actorType: 'HUMAN',
        activityType: 'DOCUMENTATION',
        kind: 'closed',
        summary: decision === 'approved' ? ACTIVITY_SUMMARIES.closureApproved : ACTIVITY_SUMMARIES.closureReturned,
      });
      res.json({ closure: updated });
    } catch (error) {
      logger.error('Failed to review ED episode closure', error, { id, decision });
      res.status(500).json({ error: 'Failed to review closure' });
    }
  };
}

export const approveClosureHandler = reviewHandler('approved');
export const returnClosureHandler = reviewHandler('returned');

export async function patientEpisodeHandler(req: Request, res: Response): Promise<void> {
  const patientId = String(req.params?.patientId ?? '');
  try {
    const patient = await findPatientInScope(req, patientId);
    if (!patient) {
      res.status(404).json({ error: 'Episode not found' });
      return;
    }
    const state = await loadEpisodeState(patientId);
    if (!state) {
      res.status(404).json({ error: 'Episode not found' });
      return;
    }
    const [attemptRows, followUps] = await Promise.all([
      state.episodeKey ? teachBackAttemptRepository.listTopicAttemptsForEpisode(patientId, state.episodeKey) : Promise.resolve([]),
      followupRequirementRepository.listForPatient(patientId),
    ]);
    const attempts: Array<TopicAttempt & { patientWords: string | null }> = attemptRows
      .filter((a) => isTeachBackTopic(a.topic))
      .map((a) => ({
        id: a.id,
        topic: a.topic!,
        stage: a.stage as TopicAttempt['stage'],
        score: asScore(a.score),
        clinicianScore: asScore(a.clinicianScore),
        createdAt: a.createdAt,
        patientWords: a.patientWords ?? null,
      }));
    const topics = buildTopicStates(attempts).map((t) => ({
      ...t,
      label: TOPIC_LABELS[t.topic],
      attempts: attemptRows
        .filter((a) => a.topic === t.topic)
        .map((a) => ({
          id: a.id,
          stage: a.stage,
          score: asScore(a.score),
          clinicianScore: asScore(a.clinicianScore),
          clinicianNote: a.clinicianNote ?? null,
          clinicianScoredBy: a.clinicianScoredBy ?? null,
          patientWords: a.patientWords ?? null,
          createdAt: a.createdAt,
        })),
    }));
    res.json({
      patientId,
      episodeKey: state.episodeKey,
      dischargeAt: state.dischargeAt,
      today: state.today,
      plan: state.plan,
      contacts: state.contacts,
      note: state.note,
      teachBack: { topics, gaps: gapProfile(attempts).map((g) => ({ ...g, label: TOPIC_LABELS[g.topic] })) },
      followUps: followUps.map((f) => ({
        id: f.id,
        requirementType: f.requirementType,
        specialty: f.specialty ?? null,
        status: f.status,
        dueBy: f.dueBy ?? null,
        location: f.location ?? null,
        phone: f.phone ?? null,
        lastCheckedAt: f.lastCheckedAt ?? null,
      })),
    });
  } catch (error) {
    logger.error('Failed to load ED episode', error, { patientId });
    res.status(500).json({ error: 'Failed to load episode' });
  }
}

export async function clinicianScoreHandler(req: Request, res: Response): Promise<void> {
  const parsed = parseClinicianScoreBody(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const attemptId = String(req.params?.attemptId ?? '');
  try {
    const attempt = await teachBackAttemptRepository.findById(attemptId);
    const patient = attempt ? await findPatientInScope(req, attempt.patientId) : null;
    if (!attempt || !patient) {
      res.status(404).json({ error: 'Attempt not found' });
      return;
    }
    // Kept NEXT TO the model score — setClinicianScore never touches `score`.
    const updated = await teachBackAttemptRepository.setClinicianScore(attemptId, {
      score: parsed.score,
      scoredBy: req.user?.name || req.user?.email || String(req.user?.id ?? 'clinician'),
      note: parsed.note,
    });
    if (!updated) {
      res.status(404).json({ error: 'Attempt not found' });
      return;
    }
    res.json({
      attempt: {
        id: updated.id,
        topic: updated.topic,
        stage: updated.stage,
        score: asScore(updated.score),
        clinicianScore: asScore(updated.clinicianScore),
        clinicianNote: updated.clinicianNote ?? null,
        clinicianScoredBy: updated.clinicianScoredBy ?? null,
        clinicianScoredAt: updated.clinicianScoredAt ?? null,
      },
    });
  } catch (error) {
    logger.error('Failed to set clinician teach-back score', error, { attemptId });
    res.status(500).json({ error: 'Failed to save score' });
  }
}

export const FOLLOWUP_CSV_COLUMNS = [
  'patient_id',
  'requirement_type',
  'specialty',
  'status',
  'due_by',
  'last_checked_at',
  'created_at',
] as const;

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const s = value instanceof Date ? value.toISOString() : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Study export: internal uuid only — never a name, phone, location or DOB. */
export function followUpsToCsv(
  rows: Array<{
    patientId: string;
    requirementType: string;
    specialty: string | null;
    status: string;
    dueBy: string | Date | null;
    lastCheckedAt: Date | null;
    createdAt: Date;
  }>
): string {
  const lines = [FOLLOWUP_CSV_COLUMNS.join(',')];
  for (const r of rows) {
    lines.push(
      [r.patientId, r.requirementType, r.specialty, r.status, r.dueBy, r.lastCheckedAt, r.createdAt].map(csvCell).join(',')
    );
  }
  return `${lines.join('\n')}\n`;
}

export async function exportFollowUpsCsvHandler(req: Request, res: Response): Promise<void> {
  const since = parseDate(req.query?.since);
  if (since === 'invalid') {
    res.status(400).json({ error: 'since must be an ISO date' });
    return;
  }
  try {
    const rows = await followupRequirementRepository.listForStudyExport({
      ...(since ? { since } : {}),
      organizationIds: scopeOf(req),
    });
    const edRows = rows.filter((r) =>
      isEdPatientRecord({ edDiagnosis: r.patientEdDiagnosis, conditionRoute: r.patientConditionRoute })
    );
    const day = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="ed-followups-${day}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(followUpsToCsv(edRows));
  } catch (error) {
    logger.error('Failed to export ED follow-ups', error);
    res.status(500).json({ error: 'Failed to export follow-ups' });
  }
}

// Flag gate first on every route so a dark surface answers 404 before auth.
const tracked = [requireEpisodeTrackingEnabled, requireAuth, requireEdEpisodeAccess];
router.get('/status', ...tracked, statusHandler);
router.get('/closures', ...tracked, listClosuresHandler);
router.post('/closures/:id/approve', ...tracked, approveClosureHandler);
router.post('/closures/:id/return', ...tracked, returnClosureHandler);
router.get('/patients/:patientId', ...tracked, patientEpisodeHandler);
router.get('/followups.csv', ...tracked, requireAdmin, exportFollowUpsCsvHandler);
router.patch(
  '/teach-back/attempts/:attemptId/clinician-score',
  requireEpisodeOrTeachBackEnabled,
  requireAuth,
  requireEdEpisodeAccess,
  clinicianScoreHandler
);

export { router as edEpisodesRoutes };
