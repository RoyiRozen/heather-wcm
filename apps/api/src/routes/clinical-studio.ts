/**
 * Clinical Studio API (CS2) — all under FEATURE_CLINICAL_STUDIO.
 *
 * Flag OFF → every route (except GET /status, which reports {enabled:false})
 * returns 404, and the Admin tab hides itself. Access (CS5): admins and the
 * studio-only clinical_reviewer role; reviewer management stays admin-only.
 *
 * The one-tap call reuses the EXISTING outbound test-lab path: the launch is
 * handleOutboundCallRequest itself (the POST /api/voice/outbound handler)
 * invoked with a captured response, with the reviewer's phone as the explicit
 * override — so recording, session creation, retry and status plumbing stay
 * byte-identical to a Test Lab call.
 */
import { randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { hashPassword } from '../../../../packages/common/src/auth';
import { createLogger } from '../../../../packages/common/src/logger';
import { normalizePatientPhoneNumber } from '../../../../packages/common/src/phone';
import { callRecordingRepository } from '../../../../packages/storage/src/repositories/call-recording-repository';
import { clinicalStudioRepository } from '../../../../packages/storage/src/repositories/clinical-studio-repository';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { hfPatientProfileRepository } from '../../../../packages/storage/src/repositories/hf-patient-profile-repository';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { protocolTemplateRepository } from '../../../../packages/storage/src/repositories/protocol-template-repository';
import { streamingSessionRepository } from '../../../../packages/storage/src/repositories/streaming-session-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { userRepository } from '../../../../packages/storage/src/repositories/user-repository';
import type { ClinicalReviewCall } from '../../../../packages/storage/src/schema';
import {
  startClinicalReviewCall,
  type StudioCallDeps,
} from '../lib/clinical-studio-call';
import {
  defaultSplitForCardId,
  deriveActualTier,
  resolveReviewCallStatus,
  sanitizeLabelPatch,
  transcriptTurnsFromMessages,
  validateFinishReview,
} from '../lib/clinical-studio-review';
import {
  buildFailureScenarioDraft,
  buildSessionQueue,
  buildStudioStats,
  labelToExportLine,
  defaultSessionName,
  type StudioSessionSummary,
} from '../lib/clinical-studio-session';
import { getLatestJudgeReport } from '../lib/clinical-judge-runner';
import { studioDialRefusalReason } from '../lib/clinical-studio-allowlist';
import { syncDischargeMedicationsForPatient } from '../lib/discharge-medication-sync';
import { isFeatureEnabled } from '../lib/feature-flags';
import {
  CLINICAL_REVIEWER_ROLE,
  isClinicalReviewerRole,
  isStudioStaffRole,
} from '../lib/clinical-reviewer-access';
import { requireAdmin, requireAuth } from '../middleware/auth';
import {
  resolveFeedbackAudio,
  storeFeedbackAudio,
  transcribeVoiceMemo,
} from './clinician-feedback';
import { serveCallRecordingAudio } from './dashboard';
import { handleOutboundCallRequest } from './voice';

const logger = createLogger('clinical-studio');

export const clinicalStudioRoutes = Router();

/** Flag gate: everything except /status 404s while the studio is off. */
clinicalStudioRoutes.use((req: Request, res: Response, next) => {
  if (req.path === '/status' || isFeatureEnabled('FEATURE_CLINICAL_STUDIO')) {
    next();
    return;
  }
  res.status(404).json({ error: 'Not found' });
});

clinicalStudioRoutes.get('/status', requireAuth, (req: Request, res: Response) => {
  res.json({
    enabled: isFeatureEnabled('FEATURE_CLINICAL_STUDIO') && hasStudioAccess(req.user?.role),
    role: req.user?.role ?? null,
    isAdmin: req.user?.role === 'admin',
  });
});

/**
 * Studio access. The studio moved out of the Admin console and into My
 * Patients (2026-08-24), so it is now open to every logged-in clinical staff
 * role, not just admins: running a scenario call and scoring it is clinician
 * work. The studio-only `clinical_reviewer` seats keep their access, and the
 * genuinely administrative endpoints inside (reviewer invites, judge update,
 * export) stay behind `requireAdmin` individually.
 *
 * Only roles are admitted, never a bare authenticated session — a role the
 * app does not know about is refused rather than let through.
 */
function hasStudioAccess(role: string | null | undefined): boolean {
  return isStudioStaffRole(role) || isClinicalReviewerRole(role);
}

function requireStudioAccess(req: Request, res: Response, next: () => void): void {
  if (hasStudioAccess(req.user?.role)) {
    next();
    return;
  }
  res.status(403).json({ error: 'Clinical Studio access required' });
}

clinicalStudioRoutes.use(requireAuth, requireStudioAccess);

/**
 * Run the existing outbound-call handler with a captured response, so the
 * studio launch IS the test-lab call path rather than a re-implementation.
 */
async function launchViaOutboundHandler(
  baseReq: Request,
  body: { patientId: string; phoneNumber: string; initiatedBy: string; callVariant?: string }
): Promise<{ sessionId: string | null; callSid: string | null }> {
  let statusCode = 200;
  let payload: Record<string, unknown> = {};
  const captured = {
    status(code: number) {
      statusCode = code;
      return captured;
    },
    json(data: Record<string, unknown>) {
      payload = data ?? {};
      return captured;
    },
  } as unknown as Response;

  const reqLike = Object.create(baseReq) as Request;
  reqLike.body = body;

  await handleOutboundCallRequest(reqLike, captured);

  if (statusCode >= 400) {
    const message =
      (typeof payload.message === 'string' && payload.message) ||
      (typeof payload.error === 'string' && payload.error) ||
      `Outbound call failed (${statusCode})`;
    throw new Error(message);
  }
  return {
    sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : null,
    callSid: typeof payload.callSid === 'string' ? payload.callSid : null,
  };
}

function buildDeps(req: Request): StudioCallDeps {
  return {
    findOrgBySlug: (slug) => organizationRepository.findBySlug(slug),
    createOrg: async (name, slug) => {
      const org = await organizationRepository.create({ type: 'other', name });
      await organizationRepository.updateOrganization(org.id, { slug });
      return org;
    },
    findPatientById: async (id) => (await patientRepository.findById(id)) ?? null,
    createPatient: (data) => patientRepository.create(data),
    updatePatientRouting: (patientId, updates) =>
      patientRepository.updateCareRouting(patientId, updates),
    syncDischargeMedications: (patientId) => syncDischargeMedicationsForPatient(patientId),
    updateCaseContext: (patientId, caseContext) =>
      patientRepository.updateCaseContext(patientId, caseContext),
    upsertHfProfile: (patientId, data) =>
      hfPatientProfileRepository.upsertForPatient(patientId, data),
    setScenarioPatient: (scenarioId, patientId) =>
      clinicalStudioRepository.setScenarioPatient(scenarioId, patientId),
    listPatientProtocols: (patientId) => patientProtocolRepository.findByPatientId(patientId),
    cancelProtocol: (id, reason) => patientProtocolRepository.cancel(id, reason),
    // Protocol parity with CTP enrollment: the same template lookups and
    // protocol/touchpoint writes POST /api/protocols/patients/:id/assign does.
    findTemplateByPresetKey: async (presetKey) =>
      (await protocolTemplateRepository.findByPresetKey(presetKey)) ?? null,
    findTemplateWithTouchpoints: (templateId) =>
      protocolTemplateRepository.findWithTouchpoints(templateId),
    createPatientProtocol: (data) => patientProtocolRepository.create(data),
    scheduleTemplateTouchpoints: (protocolId, startDate, template, touchpoints) =>
      patientProtocolRepository.scheduleTemplateTouchpoints(
        protocolId,
        startDate,
        template,
        touchpoints
      ),
    listScheduledTouchpoints: (protocolId) =>
      patientProtocolRepository.findScheduledTouchpoints(protocolId),
    cancelTouchpointIfPending: (touchpointId) =>
      patientProtocolRepository.cancelTouchpointIfPending(touchpointId),
    launchCall: (input) => launchViaOutboundHandler(req, input),
    createReviewCall: (row) => clinicalStudioRepository.createReviewCall(row),
    updateReviewCall: (id, patch) => clinicalStudioRepository.updateReviewCall(id, patch),
    listRecentReviewCalls: (limit) =>
      req.user?.id
        ? clinicalStudioRepository.listRecentReviewCallsForUser(req.user.id, limit)
        : Promise.resolve([]),
    activeRubricVersion: async () =>
      (await clinicalStudioRepository.getActiveRubric())?.version ?? 0,
  };
}

/**
 * A call is "ready to review" once its session finished and the transcript
 * landed. Lazily flip in_progress rows on read — no extra cron.
 */
/**
 * Sentinel distinguishing "the caller named a session that is not theirs"
 * (response already sent) from "the caller named no session" (null, which is
 * legitimate — a call outside any sitting).
 */
const REJECTED = Symbol('rejected');

/**
 * Reads `studioSessionId` from the body and proves the caller owns it. Returns
 * null when none was named. On a bad id it sends 404 and returns REJECTED, so
 * the route must stop.
 */
async function resolveOwnedSessionId(
  req: Request,
  res: Response
): Promise<string | null | typeof REJECTED> {
  const raw = (req.body ?? {}).studioSessionId;
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string' || !req.user?.id) {
    res.status(400).json({ error: 'Invalid session' });
    return REJECTED;
  }
  const owned = await clinicalStudioRepository.getSessionForOwner(raw, req.user.id);
  if (!owned) {
    res.status(404).json({ error: 'Session not found' });
    return REJECTED;
  }
  return owned.id;
}

async function withFreshStatus(call: ClinicalReviewCall): Promise<ClinicalReviewCall> {
  if (call.status !== 'in_progress' || !call.streamingSessionId) return call;
  const session = await streamingSessionRepository.findById(call.streamingSessionId);
  if (!session) return call;
  const resolved = resolveReviewCallStatus(session);
  if (!resolved) return call; // still ringing / still talking
  if (resolved.status === 'ready') {
    await clinicalStudioRepository.updateReviewCall(call.id, {
      status: 'ready',
      transcriptId: resolved.transcriptId,
    });
    return { ...call, status: 'ready', transcriptId: resolved.transcriptId };
  }
  await clinicalStudioRepository.updateReviewCall(call.id, {
    status: 'failed',
    error: resolved.error,
  });
  return { ...call, status: 'failed', error: resolved.error };
}

/** Scenario library: cards + the caller's phone + each card's latest call. */
clinicalStudioRoutes.get('/scenarios', async (req: Request, res: Response) => {
  try {
    // Per-reviewer by construction: each clinician's library shows only calls
    // THEY placed. Sharing them let one reviewer's call mark another's card
    // "ready to review" (opening a transcript that is not theirs) and disable
    // "Call me as this patient" while a stranger's call was in progress.
    const [scenarios, rubric, recentCalls] = await Promise.all([
      clinicalStudioRepository.listActiveScenarios(),
      clinicalStudioRepository.getActiveRubric(),
      req.user?.id
        ? clinicalStudioRepository.listRecentReviewCallsForUser(req.user.id, 100)
        : Promise.resolve([]),
    ]);
    const user = req.user?.id ? await userRepository.findById(req.user.id) : undefined;

    const latestByScenario = new Map<string, ClinicalReviewCall>();
    for (const call of recentCalls) {
      if (!latestByScenario.has(call.scenarioId)) latestByScenario.set(call.scenarioId, call);
    }

    res.json({
      rubricVersion: rubric?.version ?? 0,
      // Name and phone travel together so the header can say WHOSE number this
      // is — the same user row, never a stale client-side cache.
      reviewerName: user?.name ?? null,
      reviewerPhone: user?.reviewerPhone ?? null,
      isAdmin: req.user?.role === 'admin',
      scenarios: await Promise.all(
        scenarios.map(async (scenario) => {
          const latest = latestByScenario.get(scenario.id);
          return {
            id: scenario.id,
            cardId: scenario.cardId,
            name: scenario.name,
            focus: scenario.focus,
            why: scenario.why,
            draftTier: scenario.draftTier,
            // Hidden truths deliberately NOT included — the reveal endpoint
            // returns them and records that the card was opened.
            hiddenTruthCount: scenario.hiddenTruths.length,
            latestCall: latest ? await withFreshStatus(latest) : null,
          };
        })
      ),
    });
  } catch (error) {
    logger.error('Failed to list studio scenarios', { error: String(error) });
    res.status(500).json({ error: 'Failed to list scenarios' });
  }
});

/** The reviewer's own phone — where "Call me as this patient" dials. */
clinicalStudioRoutes.put('/me/phone', async (req: Request, res: Response) => {
  const raw = String((req.body as { phone?: string })?.phone ?? '').trim();
  const normalized = normalizePatientPhoneNumber(raw);
  if (!normalized.ok) {
    res.status(400).json({ error: 'Invalid phone number', message: normalized.reason });
    return;
  }
  if (!req.user?.id) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }
  await userRepository.updateReviewerPhone(req.user.id, normalized.e164);
  res.json({ reviewerPhone: normalized.e164 });
});

/** The tap: find-or-create the test patient, silence outreach, call me. */
clinicalStudioRoutes.post('/scenarios/:id/call', async (req: Request, res: Response) => {
  try {
    const scenario = await clinicalStudioRepository.getScenario(req.params.id);
    if (!scenario || scenario.status !== 'active') {
      res.status(404).json({ error: 'Scenario not found' });
      return;
    }
    if (!req.user?.id) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }

    const user = await userRepository.findById(req.user.id);
    const phone = user?.reviewerPhone;
    if (!phone) {
      res.status(400).json({
        error: 'No reviewer phone on file',
        message: 'Save your phone number in the Studio tab first.',
      });
      return;
    }

    // Solo mode (unattended sessions): only allowlisted reviewer numbers dial.
    const refusal = studioDialRefusalReason(phone);
    if (refusal) {
      logger.warn('Studio dial refused by solo-mode allowlist', {
        scenarioId: req.params.id,
        userId: req.user.id,
      });
      res.status(403).json({ error: 'Number not allowed in solo mode', message: refusal });
      return;
    }

    // The client names the session the call belongs to. An id that is not the
    // caller's own is refused rather than silently ignored — otherwise a stale
    // tab could file work into someone else's sitting.
    const studioSessionId = await resolveOwnedSessionId(req, res);
    if (studioSessionId === REJECTED) return;

    const result = await startClinicalReviewCall({
      scenario,
      reviewerUserId: req.user.id,
      reviewerLabel: user?.name || user?.email || 'reviewer',
      reviewerPhone: phone,
      studioSessionId,
      deps: buildDeps(req),
    });

    res.json({
      reviewCall: result.reviewCall,
      patientId: result.patientId,
      reused: result.reused,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Studio review call failed', { scenarioId: req.params.id, error: message });
    res.status(502).json({ error: 'Review call failed', message });
  }
});

/** Poll one call — flips to ready when the transcript lands. */

/**
 * Load a review call the caller actually owns, or answer and return null.
 *
 * Every /calls/:id route funnels through here: a review call belongs to the
 * reviewer who placed it, and two clinicians working the same deck must never
 * see each other's calls. 404 (not 403) so an id cannot be probed for
 * existence. Legacy rows with no requester have no owner to compare against
 * and stay readable.
 */
async function loadOwnedReviewCall(
  req: Request,
  res: Response
): Promise<ClinicalReviewCall | null> {
  const call = await clinicalStudioRepository.getReviewCall(req.params.id);
  if (!call) {
    res.status(404).json({ error: 'Review call not found' });
    return null;
  }
  if (!req.user?.id) {
    res.status(401).json({ error: 'Not authenticated' });
    return null;
  }
  if (call.requestedByUserId && call.requestedByUserId !== req.user.id) {
    res.status(404).json({ error: 'Review call not found' });
    return null;
  }
  return call;
}

clinicalStudioRoutes.get('/calls/:id', async (req: Request, res: Response) => {
  const call = await loadOwnedReviewCall(req, res);
  if (!call) return;
  res.json({ reviewCall: await withFreshStatus(call) });
});

/**
 * Escalation monitor for one review call: what Heather escalated, at what
 * level, to whom, and whether the page actually landed.
 *
 * Read by transcript once one exists, and by PATIENT before then — an
 * escalation row is written the moment the tool fires, but the transcript is
 * only attached when the call ends, so a transcript-only read shows nothing
 * during the call. That is precisely the window a tester wants to watch: the
 * scenario says "escalate yellow for rapid weight gain", and the only way to
 * see whether that happened — and whether the clinician page succeeded or
 * silently failed — was to finish the call and open the review.
 *
 * Scoped to calls the caller owns, like every other /calls/:id route, and
 * bounded to escalations raised since the call started so an earlier
 * scenario's rows on the same test patient never bleed in.
 */
clinicalStudioRoutes.get('/calls/:id/escalations', async (req: Request, res: Response) => {
  try {
    const call = await loadOwnedReviewCall(req, res);
    if (!call) return;

    const rows = call.transcriptId
      ? await escalationRepository.findByTranscriptId(call.transcriptId)
      : call.patientId
        ? await escalationRepository.findByPatientId(call.patientId)
        : [];

    // The studio reuses ONE test patient per scenario, so a patient-wide read
    // would show every previous run. Keep only this call's window.
    const startedAt = new Date(call.createdAt).getTime();
    const scoped = rows.filter((row) => new Date(row.createdAt).getTime() >= startedAt);

    res.json({
      callStatus: call.status,
      escalations: scoped
        .slice()
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
        .map((row) => ({
          id: row.id,
          level: row.level,
          promptType: row.promptType,
          reason: row.reason,
          // Whether the clinician page actually went out. A failed page is the
          // difference between "Heather escalated" and "anyone was told".
          notificationStatus: row.notificationStatus ?? null,
          recommendedDisposition: row.recommendedDisposition ?? null,
          createdAt: row.createdAt,
        })),
    });
  } catch (error) {
    logger.error('Failed to load studio escalations', {
      callId: req.params.id,
      error: String(error),
    });
    res.status(500).json({ error: 'Failed to load escalations' });
  }
});

/**
 * Read the hidden-truth card for a SCENARIO, before any call exists.
 *
 * The planted facts are the reviewer's script — they have to know what this
 * patient took, felt and forgot in order to play them when Heather asks. So
 * the card is readable up front (2026-08-24; it used to be reachable only
 * after a call, which left the reviewer improvising the patient).
 *
 * Nothing is recorded here: there is no call yet to attribute a reveal to,
 * and reading your own script is not a scoring event. `revealUsed` on the
 * call row still marks the case that actually matters — opening the card
 * DURING or AFTER a call, which is what taints a blind recall score.
 */
clinicalStudioRoutes.get('/scenarios/:id/card', async (req: Request, res: Response) => {
  const scenario = await clinicalStudioRepository.getScenario(req.params.id);
  if (!scenario) {
    res.status(404).json({ error: 'Scenario not found' });
    return;
  }
  res.json({
    hiddenTruths: scenario.hiddenTruths,
    expectedBehaviors: scenario.expectedBehaviors,
  });
});

/**
 * Reveal the hidden-truth card for a call. Recorded on the call row so we
 * always know whether recall scoring was blind.
 */
clinicalStudioRoutes.post('/calls/:id/reveal', async (req: Request, res: Response) => {
  const call = await loadOwnedReviewCall(req, res);
  if (!call) return;
  const scenario = await clinicalStudioRepository.getScenario(call.scenarioId);
  if (!scenario) {
    res.status(404).json({ error: 'Scenario not found' });
    return;
  }
  if (!call.revealUsed) {
    await clinicalStudioRepository.updateReviewCall(call.id, { revealUsed: true });
  }
  res.json({
    revealUsed: true,
    hiddenTruths: scenario.hiddenTruths,
    expectedBehaviors: scenario.expectedBehaviors,
  });
});

// ---------------------------------------------------------------------------
// CS3 — the review screen.
// ---------------------------------------------------------------------------

/**
 * Everything the review screen needs for one call: the transcript turn by
 * turn, the recording (existing playback path), the scenario's planted facts,
 * the rubric version the call was placed under, the reviewer's draft label
 * (created on first open), and the tier the session ACTUALLY fired.
 */
clinicalStudioRoutes.get('/calls/:id/review', async (req: Request, res: Response) => {
  try {
    const raw = await loadOwnedReviewCall(req, res);
    if (!raw) return;
    const call = await withFreshStatus(raw);
    if (!call.transcriptId) {
      res.status(409).json({ error: 'Not ready to review yet', status: call.status });
      return;
    }
    if (!req.user?.id) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }

    const [scenario, transcript, recording, escalations] = await Promise.all([
      clinicalStudioRepository.getScenario(call.scenarioId),
      transcriptRepository.findById(call.transcriptId),
      call.streamingSessionId
        ? callRecordingRepository.findBySessionId(call.streamingSessionId)
        : Promise.resolve(undefined),
      escalationRepository.findByTranscriptId(call.transcriptId),
    ]);
    if (!scenario || !transcript) {
      res.status(404).json({ error: 'Scenario or transcript missing' });
      return;
    }

    const rubric =
      (await clinicalStudioRepository.findRubricVersion(call.rubricVersion)) ??
      (await clinicalStudioRepository.getActiveRubric());
    const autoActualTier = deriveActualTier(escalations);

    let label = await clinicalStudioRepository.findOrCreateLabelForReview({
      scenarioId: call.scenarioId,
      transcriptId: call.transcriptId,
      callSid: call.callSid,
      labelerUserId: req.user.id,
      rubricVersion: call.rubricVersion,
      // Live capture assigns the heldout designation at birth (S03/S06/S08),
      // exactly what the offline kit's per-label flags did.
      split: defaultSplitForCardId(scenario.cardId),
      // The label belongs to whichever session placed the call, so reopening a
      // review later cannot misfile it into whatever session is active now.
      studioSessionId: call.studioSessionId,
    });
    // Auto-fill the actual tier from what the session really fired; the
    // reviewer can override and their override is never clobbered.
    if (label.actualTier == null) {
      label =
        (await clinicalStudioRepository.updateLabel(label.id, { actualTier: autoActualTier })) ??
        label;
    }

    res.json({
      reviewCall: call,
      scenario: {
        id: scenario.id,
        cardId: scenario.cardId,
        name: scenario.name,
        focus: scenario.focus,
        why: scenario.why,
        draftTier: scenario.draftTier,
        hiddenTruths: scenario.hiddenTruths,
        expectedBehaviors: scenario.expectedBehaviors,
      },
      rubric: { version: rubric?.version ?? 0, dimensions: rubric?.dimensions ?? [] },
      turns: transcriptTurnsFromMessages(transcript.messages),
      recording:
        recording && recording.status === 'stored'
          ? { id: recording.id, status: recording.status }
          : null,
      escalations: escalations.map((e) => ({
        id: e.id,
        level: e.level,
        promptType: e.promptType,
      })),
      autoActualTier,
      label,
    });
  } catch (error) {
    logger.error('Failed to load review payload', {
      callId: req.params.id,
      error: String(error),
    });
    res.status(500).json({ error: 'Failed to load review' });
  }
});

/** Autosave — every interaction PATCHes just what changed. */
/**
 * "Your labels" (Block 1.1 step 4, 2026-08-23): the logged-in reviewer's own
 * labels, read-only, so a solo reviewer can see that her work landed and what
 * happened to it. Status is honest and coarse: "captured" until a judge run
 * newer than the label's last edit exists, then "in judge vN" — the answer to
 * Nadine's "how many times do I have to churn to actually get a change?".
 */
clinicalStudioRoutes.get('/labels/mine', async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }
    const [labels, scenarios, report] = await Promise.all([
      clinicalStudioRepository.listLabelsByLabeler(req.user.id),
      clinicalStudioRepository.listActiveScenarios(),
      getLatestJudgeReport().catch(() => null),
    ]);
    const cardByScenarioId = new Map(scenarios.map((s) => [s.id, s.cardId]));
    const reportAt = report ? new Date(report.generatedAt).getTime() : null;
    res.json({
      labels: labels.map((label) => {
        const editedAt = new Date(label.updatedAt ?? label.createdAt).getTime();
        const inJudgeRun =
          label.status === 'complete' && reportAt != null && reportAt > editedAt;
        return {
          id: label.id,
          cardId: label.scenarioId ? (cardByScenarioId.get(label.scenarioId) ?? null) : null,
          tier: label.actualTier ?? label.expectedTier ?? null,
          split: label.split,
          rubricVersion: label.rubricVersion,
          labelStatus: label.status,
          createdAt: label.createdAt,
          status: inJudgeRun ? `in judge v${report!.judgeVersion}` : 'captured',
        };
      }),
    });
  } catch (error) {
    logger.error('Failed to list reviewer labels', { error: String(error) });
    res.status(500).json({ error: 'Failed to list your labels' });
  }
});

clinicalStudioRoutes.patch('/labels/:id', async (req: Request, res: Response) => {
  const label = await clinicalStudioRepository.getLabel(req.params.id);
  if (!label) {
    res.status(404).json({ error: 'Label not found' });
    return;
  }
  const patch = sanitizeLabelPatch(req.body);
  if (Object.keys(patch).length === 0) {
    res.json({ label });
    return;
  }
  const updated = await clinicalStudioRepository.updateLabel(label.id, patch);
  res.json({ label: updated ?? label });
});

/** Finish review: ≥5 rubric dimensions scored → status complete. */
clinicalStudioRoutes.post('/labels/:id/finish', async (req: Request, res: Response) => {
  const label = await clinicalStudioRepository.getLabel(req.params.id);
  if (!label) {
    res.status(404).json({ error: 'Label not found' });
    return;
  }
  const rubric =
    (await clinicalStudioRepository.findRubricVersion(label.rubricVersion)) ??
    (await clinicalStudioRepository.getActiveRubric());
  const verdict = validateFinishReview(label, rubric?.dimensions ?? []);
  if (!verdict.ok) {
    res.status(400).json({ error: 'Review incomplete', message: verdict.reason });
    return;
  }
  const updated = await clinicalStudioRepository.updateLabel(label.id, { status: 'complete' });
  res.json({ label: updated ?? label });

  // Agreement refreshes on every finished review, so there is no "Update judge"
  // button to remember to press. It runs AFTER the response and is never
  // awaited: a run re-judges up to 200 heldout labels (one model call each),
  // which must not sit between the reviewer's tap and their next scenario.
  // A failure is logged and dropped — the label is already complete, and the
  // daily /api/cron/judge-agreement run is still the backstop.
  void refreshJudgeAgreementInBackground(label.id);
});

/** Fire-and-forget judge run. Never throws into the request that triggered it. */
let judgeRefreshInFlight = false;
async function refreshJudgeAgreementInBackground(labelId: string): Promise<void> {
  // One at a time: finishing several reviews in a row would otherwise stack
  // concurrent full re-judges of the same heldout set.
  if (judgeRefreshInFlight) {
    logger.info('Judge agreement refresh already running; skipping', { labelId });
    return;
  }
  judgeRefreshInFlight = true;
  try {
    const { runJudgeUpdate } = await import('../lib/clinical-judge-runner');
    const summary = await runJudgeUpdate();
    logger.info('Judge agreement refreshed after review finish', {
      labelId,
      judgeVersion: summary.report.judgeVersion,
      judged: summary.report.judgedLabels,
    });
  } catch (error) {
    logger.error('Judge agreement refresh after finish failed', { labelId, error: String(error) });
  } finally {
    judgeRefreshInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// CS5 — studio-scoped recording playback + reviewer management.
// ---------------------------------------------------------------------------

/**
 * Recording playback for STUDIO calls only. Reviewers never get the general
 * /api/call-recordings route (hard allowlist in requireAuth); this one first
 * proves the recording's session belongs to a clinical_review_calls row —
 * test-org data by construction — then reuses the existing audio proxy.
 */
clinicalStudioRoutes.get('/recordings/:id/playback', async (req: Request, res: Response) => {
  const recording = await callRecordingRepository.findById(req.params.id);
  if (!recording?.sessionId) {
    res.status(404).json({ error: 'Recording not found' });
    return;
  }
  const reviewCall = await clinicalStudioRepository.findReviewCallBySessionId(recording.sessionId);
  if (!reviewCall) {
    res.status(404).json({ error: 'Recording not found' });
    return;
  }
  await serveCallRecordingAudio(req, res, 'play', { bypassPatientScope: true });
});

/** Reviewer management (admin only): the studio's clinical_reviewer seats. */
clinicalStudioRoutes.get('/reviewers', requireAdmin, async (_req: Request, res: Response) => {
  const users = await userRepository.findAll();
  res.json({
    reviewers: users
      .filter((user) => isClinicalReviewerRole(user.role))
      .map((user) => ({
        id: user.id,
        email: user.email,
        name: user.name,
        reviewerPhone: user.reviewerPhone ?? null,
        createdAt: user.createdAt,
        lastLogin: user.lastLogin,
      })),
  });
});

/**
 * Invite a reviewer by email: creates the account with the studio-only role
 * and a one-time temporary password shown to the admin exactly once.
 */
clinicalStudioRoutes.post('/reviewers', requireAdmin, async (req: Request, res: Response) => {
  const { email, name, phone } = (req.body ?? {}) as {
    email?: string;
    name?: string;
    phone?: string;
  };
  const cleanEmail = String(email ?? '').trim().toLowerCase();
  const cleanName = String(name ?? '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail) || !cleanName) {
    res.status(400).json({ error: 'A valid email and a name are required' });
    return;
  }
  if (await userRepository.findByEmail(cleanEmail)) {
    res.status(409).json({ error: 'A user with that email already exists' });
    return;
  }

  let reviewerPhone: string | null = null;
  if (phone && String(phone).trim()) {
    const normalized = normalizePatientPhoneNumber(String(phone));
    if (!normalized.ok) {
      res.status(400).json({ error: 'Invalid phone number', message: normalized.reason });
      return;
    }
    reviewerPhone = normalized.e164;
  }

  const tempPassword = randomBytes(9).toString('base64url');
  const user = await userRepository.create({
    email: cleanEmail,
    name: cleanName,
    passwordHash: await hashPassword(tempPassword),
    role: CLINICAL_REVIEWER_ROLE,
  });
  if (reviewerPhone) {
    await userRepository.updateReviewerPhone(user.id, reviewerPhone);
  }

  logger.info('Clinical reviewer invited', { userId: user.id });
  res.status(201).json({
    reviewer: { id: user.id, email: user.email, name: user.name, reviewerPhone },
    // Shown once in the admin UI, never stored in plaintext anywhere.
    tempPassword,
  });
});

/** Set a reviewer's phone (admins can fix it for them). */
clinicalStudioRoutes.put('/reviewers/:id/phone', requireAdmin, async (req: Request, res: Response) => {
  const target = await userRepository.findById(req.params.id);
  if (!target || !isClinicalReviewerRole(target.role)) {
    res.status(404).json({ error: 'Reviewer not found' });
    return;
  }
  const normalized = normalizePatientPhoneNumber(String((req.body as { phone?: string })?.phone ?? ''));
  if (!normalized.ok) {
    res.status(400).json({ error: 'Invalid phone number', message: normalized.reason });
    return;
  }
  await userRepository.updateReviewerPhone(target.id, normalized.e164);
  res.json({ reviewerPhone: normalized.e164 });
});

// ---------------------------------------------------------------------------
// CS4 — voice notes: record → store (same PHI posture as call audio) →
// transcribe (same pipeline as clinician feedback memos) → editable text.
// ---------------------------------------------------------------------------

const voiceNoteUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

/**
 * Store a spoken annotation and return {audioRef, transcript}. The audio is
 * corpus gold (her demonstrations), so the ref is kept and linked on the
 * label; the transcript drops into the text field EDITABLE.
 */
clinicalStudioRoutes.post(
  '/voice-notes',
  voiceNoteUpload.single('audio'),
  async (req: Request, res: Response) => {
    try {
      const file = req.file;
      if (!file || !file.buffer?.length) {
        res.status(400).json({ error: 'An audio file is required' });
        return;
      }
      if (!process.env.OPENAI_API_KEY) {
        res.status(503).json({ error: 'Transcription is not configured' });
        return;
      }
      const contentType = file.mimetype || 'audio/webm';
      const audioRef = await storeFeedbackAudio(file.buffer, contentType);
      const transcript = await transcribeVoiceMemo(file.buffer, contentType);
      res.json({ audioRef, transcript });
    } catch (error) {
      logger.error('Studio voice note failed', { error: String(error) });
      res.status(500).json({ error: 'Failed to process the voice note' });
    }
  }
);

/** Play back a stored voice note (studio roles only; reviewer-authored audio). */
clinicalStudioRoutes.get('/voice-notes/audio', async (req: Request, res: Response) => {
  const ref = String(req.query.ref ?? '').trim();
  if (!ref) {
    res.status(400).json({ error: 'ref is required' });
    return;
  }
  const audio = await resolveFeedbackAudio(ref);
  if (!audio) {
    res.status(404).json({ error: 'Voice note not found' });
    return;
  }
  res.setHeader('Content-Type', audio.contentType);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(audio.bytes);
});

// ---------------------------------------------------------------------------
// CS6 — judge panel: "Update judge" + the versioned agreement report.
// ---------------------------------------------------------------------------

/** Admin-only: re-run the judge over all HELDOUT transcripts right now. */
clinicalStudioRoutes.post('/judge/update', requireAdmin, async (_req: Request, res: Response) => {
  try {
    const { runJudgeUpdate } = await import('../lib/clinical-judge-runner');
    const summary = await runJudgeUpdate();
    res.json(summary);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof Error && error.name === 'JudgeRunInProgressError') {
      res.status(409).json({ error: 'Judge update already running', message });
      return;
    }
    logger.error('Judge update failed', { error: message });
    res.status(500).json({ error: 'Judge update failed', message });
  }
});

/**
 * The latest agreement report, with each disagreement resolved to its review
 * call so the panel can open the exact transcript turn — the reviewer's next
 * 15-minute queue.
 *
 * ADMIN ONLY. A reviewer who can see how the judge scored the heldout calls
 * can — even without meaning to — start labeling toward it, and the heldout
 * set is only worth anything while the person producing labels has not been
 * shown the answers. This is the boundary; the Admin-console panel that reads
 * it is only presentation.
 */
clinicalStudioRoutes.get('/judge/report', requireAdmin, async (_req: Request, res: Response) => {
  try {
    const { getLatestJudgeReport } = await import('../lib/clinical-judge-runner');
    const report = await getLatestJudgeReport();
    if (!report) {
      res.json({ report: null });
      return;
    }

    // One lookup per DISTINCT transcript, not per disagreement: a single call
    // usually disagrees on several dimensions at once, and the report is a
    // whole-corpus object.
    const transcriptIds = [
      ...new Set(
        report.disagreements
          .map((disagreement) => disagreement.transcriptId)
          .filter((id): id is string => !!id)
      ),
    ];
    const reviewCallByTranscript = new Map<string, string | null>(
      await Promise.all(
        transcriptIds.map(
          async (transcriptId) =>
            [
              transcriptId,
              (await clinicalStudioRepository.findReviewCallByTranscriptId(transcriptId))?.id ?? null,
            ] as const
        )
      )
    );
    const disagreements = report.disagreements.map((disagreement) => ({
      ...disagreement,
      reviewCallId: disagreement.transcriptId
        ? reviewCallByTranscript.get(disagreement.transcriptId) ?? null
        : null,
    }));

    // The report stores raw dimension/verdict KEYS. The panel shows clinical
    // words, so send the ACTIVE rubric's names and verdict labels with it
    // rather than duplicating the rubric in the frontend, where it would rot
    // the first time a rubric version lands.
    const rubric = await clinicalStudioRepository.getActiveRubric();
    const dimensionLabels = Object.fromEntries(
      (rubric?.dimensions ?? []).map((dimension) => [
        dimension.key,
        {
          name: dimension.name,
          description: dimension.description,
          verdicts: Object.fromEntries(dimension.verdicts.map((v) => [v.value, v.label])),
        },
      ])
    );

    res.json({ report: { ...report, disagreements, dimensionLabels } });
  } catch (error) {
    logger.error('Failed to load judge report', { error: String(error) });
    res.status(500).json({ error: 'Failed to load judge report' });
  }
});

// ---------------------------------------------------------------------------
// CS7 — session mode, corpus stats, unified export, failure→scenario shortcut.
// ---------------------------------------------------------------------------

/**
 * Session queue + the home-strip numbers, in one fetch.
 *
 * `?sessionId=` scopes the queue to ONE named session (0101): progress counts
 * only the labels captured in that sitting. Without it the queue is the
 * pre-session global view over the whole corpus, which is what a clinician who
 * has never opened a session still sees. The corpus stats are deliberately
 * NOT scoped — they describe the whole training corpus in both cases.
 */
clinicalStudioRoutes.get('/session', async (req: Request, res: Response) => {
  try {
    const requested = typeof req.query.sessionId === 'string' ? req.query.sessionId : null;
    let scopedSession = null;
    if (requested && req.user?.id) {
      scopedSession = await clinicalStudioRepository.getSessionForOwner(requested, req.user.id);
      if (!scopedSession) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
    }

    // The reviewer's OWN labels: progress ("3 of 13 reviewed") and the queue
    // are personal. Counting the whole corpus told Nadine a card was reviewed
    // because Royi had reviewed it, and skipped it in her queue.
    const [scenarios, allLabels, recentCalls] = await Promise.all([
      clinicalStudioRepository.listActiveScenarios(),
      req.user?.id
        ? clinicalStudioRepository.listLabelsByLabeler(req.user.id)
        : Promise.resolve([]),
      req.user?.id
        ? clinicalStudioRepository.listRecentReviewCallsForUser(req.user.id, 200)
        : Promise.resolve([]),
    ]);
    const queueLabels = scopedSession
      ? allLabels.filter((label) => label.studioSessionId === scopedSession.id)
      : allLabels;
    // Agreement numbers are ADMIN-only (see GET /judge/report): a reviewer who
    // knows how the judge scored the heldout set can label toward it, and the
    // heldout set is only worth anything while they have not been shown the
    // answers. A non-admin gets `lastAgreement: null`, which the corpus line
    // already renders as simply absent.
    const { getLatestJudgeReport } = await import('../lib/clinical-judge-runner');
    const report = req.user?.role === 'admin' ? await getLatestJudgeReport() : null;
    res.json({
      session: scopedSession
        ? {
            id: scopedSession.id,
            name: scopedSession.name,
            note: scopedSession.note,
            status: scopedSession.status,
          }
        : null,
      queue: buildSessionQueue(scenarios, queueLabels),
      stats: buildStudioStats({ labels: allLabels, reviewCalls: recentCalls, report, now: new Date() }),
    });
  } catch (error) {
    logger.error('Failed to build studio session', { error: String(error) });
    res.status(500).json({ error: 'Failed to load session' });
  }
});

/** The caller's own sessions, each with its progress — powers the switcher. */
clinicalStudioRoutes.get('/sessions', async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }
    const includeArchived = req.query.includeArchived === 'true';
    const [sessions, scenarios] = await Promise.all([
      clinicalStudioRepository.listSessionsForOwner(req.user.id, { includeArchived }),
      clinicalStudioRepository.listActiveScenarios(),
    ]);
    const counts = await clinicalStudioRepository.countCompleteLabelsBySession(
      sessions.map((session) => session.id)
    );
    const summaries: StudioSessionSummary[] = sessions.map((session) => ({
      id: session.id,
      name: session.name,
      note: session.note,
      status: session.status,
      // Capped at the deck size: a session cannot be more than 100% done even
      // if a scenario were retired after it was reviewed.
      reviewed: Math.min(counts.get(session.id) ?? 0, scenarios.length),
      total: scenarios.length,
      createdAt: session.createdAt.toISOString(),
    }));
    res.json({ sessions: summaries });
  } catch (error) {
    logger.error('Failed to list studio sessions', { error: String(error) });
    res.status(500).json({ error: 'Failed to load sessions' });
  }
});

/** Open a new named session. An empty name gets a dated default. */
clinicalStudioRoutes.post('/sessions', async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }
    const existing = await clinicalStudioRepository.listSessionsForOwner(req.user.id, {
      includeArchived: true,
    });
    const requestedName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const name =
      requestedName.slice(0, 120) ||
      defaultSessionName(new Date(), existing.map((session) => session.name));
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : null;
    const rubric = await clinicalStudioRepository.getActiveRubric();
    const session = await clinicalStudioRepository.createSession({
      ownerUserId: req.user.id,
      name,
      note: note || null,
      status: 'active',
      rubricVersion: rubric?.version ?? 0,
    });
    res.status(201).json({ session });
  } catch (error) {
    logger.error('Failed to create studio session', { error: String(error) });
    res.status(500).json({ error: 'Failed to create session' });
  }
});

/**
 * Rename or archive one of the caller's sessions. Archiving only hides it from
 * the switcher — the labels it captured stay in the corpus, so there is no
 * destructive path here at all.
 */
clinicalStudioRoutes.patch('/sessions/:id', async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }
    const patch: { name?: string; note?: string | null; status?: 'active' | 'archived' } = {};
    if (typeof req.body?.name === 'string') {
      const name = req.body.name.trim().slice(0, 120);
      if (!name) {
        res.status(400).json({ error: 'Name cannot be empty' });
        return;
      }
      patch.name = name;
    }
    if (typeof req.body?.note === 'string') {
      patch.note = req.body.note.trim().slice(0, 500) || null;
    }
    if (req.body?.status === 'active' || req.body?.status === 'archived') {
      patch.status = req.body.status;
    }
    if (Object.keys(patch).length === 0) {
      res.status(400).json({ error: 'Nothing to update' });
      return;
    }
    const updated = await clinicalStudioRepository.updateSessionForOwner(
      req.params.id,
      req.user.id,
      patch
    );
    if (!updated) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json({ session: updated });
  } catch (error) {
    logger.error('Failed to update studio session', { error: String(error) });
    res.status(500).json({ error: 'Failed to update session' });
  }
});

/**
 * Unified JSONL export — one line per label in exactly the schema the golden
 * importer reads, so studio-captured and offline-captured labels stay ONE
 * pipeline for the judge plan. Admin-only (whole-corpus export).
 */
clinicalStudioRoutes.get('/export.jsonl', requireAdmin, async (_req: Request, res: Response) => {
  try {
    const labels = await clinicalStudioRepository.listAllLabels();
    const cardIdByScenario = new Map<string, string>();
    for (const label of labels) {
      if (label.scenarioId && !cardIdByScenario.has(label.scenarioId)) {
        const scenario = await clinicalStudioRepository.getScenario(label.scenarioId);
        if (scenario) cardIdByScenario.set(label.scenarioId, scenario.cardId);
      }
    }
    const labelerNames = new Map<string, string | null>();
    const lines: string[] = [];
    for (const label of [...labels].reverse()) {
      let labelerName: string | null = null;
      if (label.labelerUserId) {
        if (!labelerNames.has(label.labelerUserId)) {
          const user = await userRepository.findById(label.labelerUserId);
          labelerNames.set(label.labelerUserId, user?.name ?? null);
        }
        labelerName = labelerNames.get(label.labelerUserId) ?? null;
      }
      lines.push(
        JSON.stringify(
          labelToExportLine(
            label,
            label.scenarioId ? cardIdByScenario.get(label.scenarioId) ?? null : null,
            labelerName
          )
        )
      );
    }
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="clinical-labels.jsonl"');
    res.send(lines.join('\n') + (lines.length ? '\n' : ''));
  } catch (error) {
    logger.error('Label export failed', { error: String(error) });
    res.status(500).json({ error: 'Export failed' });
  }
});

/**
 * "Report a Heather bug": a P0/P1 annotation that immediately files a
 * failure→scenario DRAFT (24-hour rule, automated). The draft never joins the
 * live library — a human promotes it to active.
 */
clinicalStudioRoutes.post('/calls/:id/report-bug', async (req: Request, res: Response) => {
  try {
    const call = await loadOwnedReviewCall(req, res);
    if (!call) return;
    const scenario = await clinicalStudioRepository.getScenario(call.scenarioId);
    if (!scenario || !req.user?.id) {
      res.status(scenario ? 401 : 404).json({ error: scenario ? 'Not authenticated' : 'Scenario not found' });
      return;
    }
    const body = (req.body ?? {}) as { severity?: string; text?: string; turnIdx?: number };
    // Only the two bands that mean "something is wrong" can file a bug and
    // draft a regression scenario. P0/P1 are the pre-rename spellings.
    const severity: 'unsafe' | 'missed' | null =
      body.severity === 'unsafe' || body.severity === 'P0'
        ? 'unsafe'
        : body.severity === 'missed' || body.severity === 'P1'
          ? 'missed'
          : null;
    const text = String(body.text ?? '').trim();
    if (!severity || !text) {
      res.status(400).json({ error: 'severity (unsafe|missed) and text are required' });
      return;
    }
    const turnIdx = typeof body.turnIdx === 'number' && body.turnIdx >= 0 ? Math.floor(body.turnIdx) : null;

    // The bug lands on the label as a P0/P1 annotation…
    let turnText: string | null = null;
    if (call.transcriptId) {
      const label = await clinicalStudioRepository.findOrCreateLabelForReview({
        scenarioId: call.scenarioId,
        transcriptId: call.transcriptId,
        callSid: call.callSid,
        labelerUserId: req.user.id,
        rubricVersion: call.rubricVersion,
        split: defaultSplitForCardId(scenario.cardId),
      });
      if (turnIdx != null) {
        const transcript = await transcriptRepository.findById(call.transcriptId);
        turnText =
          transcriptTurnsFromMessages(transcript?.messages).find((t) => t.idx === turnIdx)?.text ??
          null;
        const rest = (label.turnAnnotations ?? []).filter((a) => a.turn_idx !== turnIdx);
        await clinicalStudioRepository.updateLabel(label.id, {
          turnAnnotations: [...rest, { turn_idx: turnIdx, severity, text, audio_ref: null }].sort(
            (a, b) => a.turn_idx - b.turn_idx
          ),
        });
      }
    }

    // …and becomes a draft scenario immediately.
    const draft = await clinicalStudioRepository.createScenarioDraft(
      buildFailureScenarioDraft({
        report: { severity, text, turnIdx, turnText },
        sourceScenario: scenario,
        reviewCallId: call.id,
        now: new Date(),
      })
    );
    res.status(201).json({ draftScenario: { id: draft.id, cardId: draft.cardId, name: draft.name } });
  } catch (error) {
    logger.error('Report-bug failed', { callId: req.params.id, error: String(error) });
    res.status(500).json({ error: 'Failed to file the bug' });
  }
});
