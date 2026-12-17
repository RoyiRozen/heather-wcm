/**
 * Prompt revision proposals — the clinician feedback loop on Heather's
 * system prompt (Protocol step 8 — Review & feedback).
 *
 * Clinicians (any review-access role) can:
 *   GET  /api/prompt-proposals/sections   — read the live prompt sections
 *   POST /api/prompt-proposals            — propose a revised section text
 *   GET  /api/prompt-proposals            — see proposals (own, or all for dev/admin)
 *
 * Developers (developer|admin) can:
 *   PATCH /api/prompt-proposals/:id       — approve / reject with a note
 *
 * IMPORTANT: approval changes NOTHING in the running system. The prompt
 * constants in packages/models/src/hf-system-prompt.ts are the source of
 * truth; an approved proposal is a to-do for a deliberate code change.
 */
import { Router, type Request, type Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { requireAuth, requireDeveloperAccess, requireReviewAccess } from '../middleware/auth';
import { getPromptSections } from '../../../../packages/models/src/hf-system-prompt';
import {
  dashboardNotificationRepository,
} from '../../../../packages/storage/src/repositories/dashboard-notification-repository';
import { db, promptRevisionProposals } from '../../../../packages/storage/src/db';
import { desc, eq } from 'drizzle-orm';
import { dashboardEvents } from '../ws/dashboard';
import { firstNameFromUserName } from '../lib/review-comment-notify';

const logger = createLogger('prompt-proposals');
export const promptProposalRoutes = Router();

promptProposalRoutes.use(requireAuth);

export const PROMPT_PROPOSAL_EVENT = 'prompt:proposal_created';

/** Human titles for the section keys returned by getPromptSections(). */
const SECTION_TITLES: Record<string, string> = {
  identity: 'Who Heather is',
  operatingMode: 'How Heather runs a call',
  safetyScope: 'Safety limits & scope',
  trustIdentity: 'Introducing herself & building trust',
  channelConsent: 'Channel & consent rules',
  healthLiteracy: 'Plain-language health literacy',
  sessionGoal: 'Session goals (greeting → wrap-up)',
  assessmentSymptomChecks: 'Symptom checks (assessment)',
  medDrilldown: 'Medication questions',
  weightDrilldown: 'Weight questions',
  fluidSaltDrilldown: 'Fluid & salt questions',
  motivation: 'Coaching & motivation',
  educationRules: 'Patient education rules',
  escalationProtocol: 'Escalation protocol',
  responseTemplate: 'Clinical response structure',
  sessionEnding: 'Ending the call',
  languageRules: 'Language rules',
  styleRules: 'Style rules',
  toneStability: 'Tone stability',
  pronunciation: 'Pronunciation guardrails',
};

/** Sections a clinician can meaningfully review (skip internal plumbing). */
const CLINICIAN_VISIBLE_KEYS = Object.keys(SECTION_TITLES).filter((k) => k !== 'pronunciation');

function visibleSections() {
  const sections = getPromptSections('en') as Record<string, string>;
  return CLINICIAN_VISIBLE_KEYS.filter((key) => typeof sections[key] === 'string').map((key) => ({
    key,
    title: SECTION_TITLES[key] ?? key,
    text: sections[key],
  }));
}

/** GET /sections — the live prompt, read-only, section by section. */
promptProposalRoutes.get('/sections', requireReviewAccess, (_req: Request, res: Response) => {
  res.json({ sections: visibleSections() });
});

/** GET / — list proposals. Developers/admins see all; others see their own. */
promptProposalRoutes.get('/', requireReviewAccess, async (req: Request, res: Response) => {
  try {
    const isDev = req.user?.role === 'admin' || req.user?.role === 'developer';
    const rows = await db
      .select()
      .from(promptRevisionProposals)
      .orderBy(desc(promptRevisionProposals.createdAt))
      .limit(100);
    const visible = isDev ? rows : rows.filter((row) => row.proposerUserId === req.user?.id);
    res.json({ proposals: visible });
  } catch (error) {
    logger.error('Failed to list prompt proposals', error);
    res.status(500).json({ error: 'Failed to list proposals' });
  }
});

/** POST / — create a proposal and ping the developer role. */
promptProposalRoutes.post('/', requireReviewAccess, async (req: Request, res: Response) => {
  try {
    const { sectionKey, proposedText, rationale } = req.body || {};
    const sections = getPromptSections('en') as Record<string, string>;

    if (typeof sectionKey !== 'string' || !CLINICIAN_VISIBLE_KEYS.includes(sectionKey)) {
      res.status(400).json({ error: 'Unknown prompt section' });
      return;
    }
    if (typeof proposedText !== 'string' || !proposedText.trim()) {
      res.status(400).json({ error: 'Proposed text is required' });
      return;
    }
    const currentText = sections[sectionKey];
    if (proposedText.trim() === currentText.trim()) {
      res.status(400).json({ error: 'Proposed text is identical to the current prompt' });
      return;
    }

    const [proposal] = await db
      .insert(promptRevisionProposals)
      .values({
        sectionKey,
        sectionTitle: SECTION_TITLES[sectionKey] ?? sectionKey,
        currentText,
        proposedText: proposedText.trim(),
        rationale: typeof rationale === 'string' && rationale.trim() ? rationale.trim() : null,
        proposerUserId: req.user?.id ?? null,
        proposerName: req.user && 'name' in req.user ? ((req.user as { name?: string }).name ?? null) : null,
        status: 'pending',
      })
      .returning();

    // Ping developers: durable notification + live WS event. Fire-and-forget.
    const proposerFirst = firstNameFromUserName(
      (req.user as { name?: string } | undefined)?.name ?? req.user?.email ?? null
    );
    void dashboardNotificationRepository.create({
      type: 'prompt_proposal',
      title: `${proposerFirst} proposed a change to "${proposal.sectionTitle}"`,
      body: proposal.rationale,
      link: '/heather-prompt',
      recipientRole: 'developer',
      actorName: proposerFirst,
      payload: { proposalId: proposal.id, sectionKey: proposal.sectionKey },
    });
    try {
      dashboardEvents.emit(PROMPT_PROPOSAL_EVENT, {
        proposalId: proposal.id,
        sectionKey: proposal.sectionKey,
        sectionTitle: proposal.sectionTitle,
        proposerFirstName: proposerFirst,
        dashboardLink: '/heather-prompt',
        createdAt: new Date().toISOString(),
      });
    } catch (error) {
      logger.warn('Prompt proposal WS emit failed', { error: (error as Error)?.message });
    }

    res.json({ proposal });
  } catch (error) {
    logger.error('Failed to create prompt proposal', error);
    res.status(500).json({ error: 'Failed to create proposal' });
  }
});

/** PATCH /:id — developer approves or rejects. Does NOT change the live prompt. */
promptProposalRoutes.patch('/:id', requireDeveloperAccess, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status, reviewNote } = req.body || {};
    if (status !== 'approved' && status !== 'rejected') {
      res.status(400).json({ error: 'Status must be "approved" or "rejected"' });
      return;
    }

    const [updated] = await db
      .update(promptRevisionProposals)
      .set({
        status,
        reviewNote: typeof reviewNote === 'string' && reviewNote.trim() ? reviewNote.trim() : null,
        reviewedByUserId: req.user?.id ?? null,
        reviewedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(promptRevisionProposals.id, id))
      .returning();

    if (!updated) {
      res.status(404).json({ error: 'Proposal not found' });
      return;
    }
    res.json({ proposal: updated });
  } catch (error) {
    logger.error('Failed to update prompt proposal', error);
    res.status(500).json({ error: 'Failed to update proposal' });
  }
});
