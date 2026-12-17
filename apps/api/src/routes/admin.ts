/**
 * Admin Routes
 * Protected routes for admin users to manage users and view sessions
 */

import express from 'express';
import type { Request, Response } from 'express';
import { createLogger, getRecentLogs } from '../../../../packages/common/src/logger';
import { readLogTailLines, resolveLogFilePath } from '../../../../packages/common/src/log-file';
import { queryParsedLogs, type LogQueryOptions } from '../../../../packages/common/src/log-query';
import { userRepository } from '../../../../packages/storage/src/repositories/user-repository';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import type { Transcript } from '../../../../packages/storage/src/schema';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { organizationRepository } from '../../../../packages/storage/src/repositories/organization-repository';
import { organizationInviteRepository } from '../../../../packages/storage/src/repositories/organization-invite-repository';
import { buildInviteUrl, sendOrganizationInvite } from '../lib/org-invites';
import { callRecordRepository } from '../../../../packages/storage/src/repositories/call-record-repository';
import { runtimeLogRepository } from '../../../../packages/storage/src/repositories/runtime-log-repository';
import { messageFeedbackRepository } from '../../../../packages/storage/src/repositories/message-feedback-repository';
import { interactionChecklistRepository } from '../../../../packages/storage/src/repositories/interaction-checklist-repository';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { pendingItemRepository } from '../../../../packages/storage/src/repositories/pending-item-repository';
import { conversationAuditRepository } from '../../../../packages/storage/src/repositories/conversation-audit-repository';
import { streamingSessionRepository } from '../../../../packages/storage/src/repositories/streaming-session-repository';
import {
  buildLiveTranscriptIndex,
  getLiveVoiceSnapshots,
  type LiveTranscriptInfo,
} from '../lib/live-monitoring';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { hidePilotPrivilegedDiagnostics } from '../middleware/pilot-runtime';
import {
  systemSettingsRepository,
  ON_CALL_ROLES,
  parseEdFollowUpOfficeHours,
  type OnCallClinician,
} from '../../../../packages/storage/src/repositories/system-settings-repository';
import {
  CLINICAL_MONITORING_LISTENER_VERSION,
  clinicalMonitoringListener,
  getClinicalReviewCriteriaSummary,
  processEscalationToolCall,
  resolveCanonicalEscalationPromptType,
} from '../../../../packages/triage/src';

const logger = createLogger('admin-routes');
const router = express.Router();

function parsePositiveInt(value: unknown, fallback: number): number {
  const raw = Array.isArray(value) ? value[0] : value;
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getLogQueryToken(req: Request): string | undefined {
  const auth = req.header('authorization');
  if (auth?.startsWith('Bearer ')) {
    return auth.slice('Bearer '.length).trim();
  }
  return req.header('x-log-query-token')?.trim();
}

function requireLogQueryToken(req: Request, res: Response, next: express.NextFunction) {
  const expected = process.env.LOG_QUERY_TOKEN?.trim();
  if (!expected) {
    res.status(503).json({ error: 'LOG_QUERY_TOKEN is not configured' });
    return;
  }

  const provided = getLogQueryToken(req);
  if (!provided || provided !== expected) {
    res.status(401).json({ error: 'Invalid log query token' });
    return;
  }

  next();
}

async function loadQueryableLogLines(maxBytes: number, maxLines: number): Promise<string[]> {
  const fileLines = await readLogTailLines({ maxBytes, maxLines });
  if (fileLines.length > 0) {
    return fileLines;
  }
  return getRecentLogs().reverse();
}

function parseDateOrUndefined(value?: string): Date | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

async function queryLogsWithFallback(req: Request) {
  const maxBytes = parsePositiveInt(req.query.maxBytes, 2 * 1024 * 1024);
  const maxLines = parsePositiveInt(req.query.maxLines, 5000);
  const filters = buildLogQueryOptions(req);

  try {
    const dbEntries = await runtimeLogRepository.query({
      ...filters,
      since: parseDateOrUndefined(filters.since),
      until: parseDateOrUndefined(filters.until),
    });

    return {
      source: 'database',
      filePath: resolveLogFilePath(),
      scannedLineCount: dbEntries.length,
      returnedCount: dbEntries.length,
      filters,
      entries: dbEntries.map((entry) => ({
        raw: entry.raw,
        timestamp: entry.timestamp?.toISOString?.() ?? entry.createdAt?.toISOString?.(),
        level: entry.level,
        context: entry.context,
        message: entry.message,
        data: entry.data as Record<string, unknown> | undefined,
      })),
    };
  } catch (error) {
    logger.warn('Database-backed log query failed; falling back to file logs', {
      error: error instanceof Error ? error.message : String(error),
    });

    const lines = await loadQueryableLogLines(maxBytes, maxLines);
    const entries = queryParsedLogs(lines, filters);

    return {
      source: 'file_fallback',
      filePath: resolveLogFilePath(),
      scannedLineCount: lines.length,
      returnedCount: entries.length,
      filters,
      entries,
    };
  }
}

function buildLogQueryOptions(req: Request): LogQueryOptions {
  const getString = (key: string): string | undefined => {
    const raw = req.query[key];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
  };

  return {
    sessionId: getString('sessionId'),
    callSid: getString('callSid'),
    callflowEvent: getString('callflowEvent'),
    context: getString('context'),
    level: getString('level'),
    contains: getString('contains'),
    since: getString('since'),
    until: getString('until'),
    limit: parsePositiveInt(req.query.limit, 200),
  };
}

function getConversationMessages(
  messages: unknown
): Array<{ role: 'user' | 'assistant' | 'system'; content: string }> {
  if (!Array.isArray(messages)) {
    return [];
  }

  return messages
    .filter(
      (message): message is { role: 'user' | 'assistant' | 'system'; content: string } =>
        Boolean(
          message &&
          typeof message === 'object' &&
          typeof (message as { role?: unknown }).role === 'string' &&
          typeof (message as { content?: unknown }).content === 'string'
        )
    )
    .map((message) => ({
      role: message.role,
      content: message.content,
    }));
}

function buildFeedbackMap<T extends { messageIndex: number }>(feedbackList: T[]): Record<number, T> {
  return feedbackList.reduce<Record<number, T>>((accumulator, feedback) => {
    accumulator[feedback.messageIndex] = feedback;
    return accumulator;
  }, {});
}

function calculateManualMonitoringScore(
  feedbackList: Array<{ monitoringScoreDelta?: number | null }>
): number {
  return feedbackList.reduce((total, feedback) => total + Number(feedback.monitoringScoreDelta || 0), 0);
}

const AUDIT_DISMISS_REASONS = new Set([
  'incorrect_evidence',
  'patient_baseline_explains_it',
  'already_handled',
  'not_clinically_significant',
  'duplicate',
  'policy_mismatch',
  'other',
]);

function formatPatient(patient: Awaited<ReturnType<typeof patientRepository.findById>> | undefined) {
  return patient
    ? {
        id: patient.id,
        firstName: patient.firstName,
        lastName: patient.lastName,
        phone: patient.phone,
        mrn: patient.mrn,
        diseasePhase: patient.diseasePhase,
      }
    : null;
}

function normalizeJsonArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function buildFindingReviewPatch(userId: string | undefined, extra: Record<string, unknown>) {
  return {
    ...extra,
    reviewedAt: new Date(),
    reviewedByUserId: userId,
  };
}

function dueDateStringFromBody(value: unknown): string {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value;
  }
  return new Date().toISOString().slice(0, 10);
}

/**
 * Resolve every transcript that belongs to a call which is live right now.
 * Combines DB truth (streaming_sessions.status='active') with in-process
 * snapshots from the realtime voice server (exact transcript link + current
 * phase). Active sessions without a snapshot (restart / other instance) are
 * matched to their patient's most recent voice transcript updated since the
 * call started.
 */
async function resolveLiveMonitoringTranscripts(): Promise<{
  transcripts: Transcript[];
  liveInfoByTranscriptId: Map<string, LiveTranscriptInfo>;
}> {
  let activeSessions: Awaited<ReturnType<typeof streamingSessionRepository.findActiveSessions>> = [];
  try {
    activeSessions = await streamingSessionRepository.findActiveSessions();
  } catch (error) {
    logger.error('Failed to load active streaming sessions for live monitoring', error);
  }

  const { byTranscriptId, unresolved } = buildLiveTranscriptIndex(
    activeSessions.map((session) => ({
      id: session.id,
      patientId: session.patientId ?? null,
      startedAt: session.startedAt,
    })),
    getLiveVoiceSnapshots()
  );

  const transcriptById = new Map<string, Transcript>();

  // Fallback: link snapshot-less active sessions by patient recency.
  for (const session of unresolved) {
    if (!session.patientId) {
      continue;
    }
    try {
      const candidates = await transcriptRepository.findByPatientIdUpdatedAfter(
        session.patientId,
        session.startedAt
      );
      const match = candidates.find((candidate) => candidate.channel === 'voice') ?? candidates[0];
      if (match && !byTranscriptId.has(match.id)) {
        byTranscriptId.set(match.id, {
          sessionId: session.id,
          phase: null,
          patientId: session.patientId,
          startedAt: session.startedAt,
        });
        transcriptById.set(match.id, match);
      }
    } catch (error) {
      logger.error('Failed to resolve transcript for active streaming session', error, {
        streamingSessionId: session.id,
      });
    }
  }

  for (const transcriptId of byTranscriptId.keys()) {
    if (transcriptById.has(transcriptId)) {
      continue;
    }
    const transcript = await transcriptRepository.findById(transcriptId);
    if (transcript) {
      transcriptById.set(transcriptId, transcript);
    } else {
      byTranscriptId.delete(transcriptId);
    }
  }

  const transcripts = Array.from(transcriptById.values()).sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  );

  return { transcripts, liveInfoByTranscriptId: byTranscriptId };
}

async function buildClinicalMonitoringSnapshot(
  transcript: Transcript,
  patient: Awaited<ReturnType<typeof patientRepository.findById>> | undefined,
  feedbackList: Awaited<ReturnType<typeof messageFeedbackRepository.findByTranscriptId>>,
  liveInfo?: LiveTranscriptInfo | null
) {
  const conversationMessages = getConversationMessages(transcript.messages).filter(
    (message) => message.role !== 'system'
  );

  let monitoring;
  try {
    monitoring = clinicalMonitoringListener.evaluateMessages(conversationMessages);
  } catch (evalError) {
    logger.error('Clinical monitoring listener failed for transcript', {
      transcriptId: transcript.id,
      error: evalError,
    });
    monitoring = {
      listenerVersion: CLINICAL_MONITORING_LISTENER_VERSION,
      highestSeverity: null,
      matchCount: 0,
      matches: [],
      messageFindings: [],
    };
  }

  const overviewFeedback = feedbackList.find((feedback) => feedback.messageIndex === -1);

  let scorecard: Awaited<ReturnType<typeof interactionChecklistRepository.getScorecard>> = null;
  try {
    const checklist = await interactionChecklistRepository.findByTranscriptId(transcript.id);
    if (checklist) {
      scorecard = await interactionChecklistRepository.getScorecard(checklist.id);
    }
  } catch (scorecardError) {
    logger.error('Clinical monitoring scorecard failed for transcript', {
      transcriptId: transcript.id,
      error: scorecardError,
    });
    scorecard = null;
  }

  return {
    id: transcript.id,
    patientId: transcript.patientId,
    conversationId: transcript.conversationId,
    channel: transcript.channel,
    startedAt: transcript.startedAt,
    updatedAt: transcript.updatedAt,
    messageCount: conversationMessages.length,
    patient: patient
      ? {
          id: patient.id,
          firstName: patient.firstName,
          lastName: patient.lastName,
          phone: patient.phone,
          mrn: patient.mrn,
          diseasePhase: patient.diseasePhase,
        }
      : null,
    scorecard: scorecard
      ? {
          overallScore: scorecard.overallScore,
          severity: scorecard.severity,
          coverageScore: scorecard.coverageScore,
          safetyScore: scorecard.safetyScore,
          engagementScore: scorecard.engagementScore,
        }
      : null,
    clinicalMonitoring: {
      ...monitoring,
      manualScore: calculateManualMonitoringScore(feedbackList),
      annotationCount: feedbackList.filter(
        (feedback) =>
          Number(feedback.monitoringScoreDelta || 0) !== 0 ||
          Boolean(feedback.comment && feedback.comment.trim())
      ).length,
      overviewComment: overviewFeedback?.comment || null,
      feedback: buildFeedbackMap(feedbackList),
      live:
        Boolean(liveInfo) ||
        Date.now() - new Date(transcript.updatedAt).getTime() < 5 * 60 * 1000,
      // Explicit "call in flight right now" signal (streaming_sessions.status='active'),
      // as opposed to the recency heuristic behind `live`.
      liveNow: Boolean(liveInfo),
      phase: liveInfo?.phase ?? null,
    },
  };
}

/**
 * GET /api/admin/users
 * Get all registered users (admin only)
 */
router.get('/users', requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const allUsers = await userRepository.findAll();

    res.json({
      users: allUsers.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role || 'case_manager',
        createdAt: u.createdAt,
        lastLogin: u.lastLogin,
      })),
      count: allUsers.length,
    });
  } catch (error) {
    logger.error('Error fetching users', error);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

/**
 * GET /api/admin/users/:userId/transcripts
 * Get all transcripts created by a specific user (admin only)
 */
router.get('/users/:userId/transcripts', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;

    // Verify user exists
    const user = await userRepository.findById(userId);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // Get transcripts created by this user
    const directTranscripts = await transcriptRepository.findByUserId(userId);

    // Get transcripts linked to calls initiated by this user
    const calls = await callRecordRepository.findByUserId(userId, 100);
    const callTranscriptIds = calls.map(c => c.transcriptId).filter(Boolean) as string[];

    // Fetch unique additional transcripts
    const directIds = new Set(directTranscripts.map(t => t.id));
    const extraIds = callTranscriptIds.filter(id => !directIds.has(id));

    const extraTranscripts = await Promise.all(
      extraIds.map(async (id) => {
        try {
          return await transcriptRepository.findById(id);
        } catch (err) {
          return null;
        }
      })
    );

    const transcripts = [...directTranscripts, ...extraTranscripts.filter(Boolean) as Transcript[]];

    // Sort by startedAt desc
    transcripts.sort((a, b) => {
      const dateA = a.startedAt ? new Date(a.startedAt).getTime() : 0;
      const dateB = b.startedAt ? new Date(b.startedAt).getTime() : 0;
      return dateB - dateA;
    });

    // Enrich with patient data
    const enrichedTranscripts = await Promise.all(
      transcripts.map(async (transcript) => {
        let patient = null;
        if (transcript.patientId) {
          try {
            patient = await patientRepository.findById(transcript.patientId);
          } catch (err) {
            // Patient may not exist anymore
          }
        }

        return {
          id: transcript.id,
          patientId: transcript.patientId,
          conversationId: transcript.conversationId,
          messages: transcript.messages,
          startedAt: transcript.startedAt,
          updatedAt: transcript.updatedAt,
          createdByUserId: transcript.createdByUserId,
          patient: patient ? {
            id: patient.id,
            firstName: patient.firstName,
            lastName: patient.lastName,
            phone: patient.phone,
          } : null,
        };
      })
    );

    res.json({
      transcripts: enrichedTranscripts,
      count: enrichedTranscripts.length,
    });
  } catch (error) {
    logger.error('Error fetching user transcripts', error);
    res.status(500).json({ error: 'Failed to fetch transcripts' });
  }
});

/**
 * GET /api/admin/transcripts
 * Get all transcripts in the system (admin only)
 */
router.get('/transcripts', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const limit = parseInt(req.query.limit as string) || 50;
    const offset = parseInt(req.query.offset as string) || 0;

    const transcripts = await transcriptRepository.findAllWithPagination(limit, offset);

    // Enrich with patient data
    const enrichedTranscripts = await Promise.all(
      transcripts.map(async (transcript: Transcript) => {
        let patient = null;
        if (transcript.patientId) {
          try {
            patient = await patientRepository.findById(transcript.patientId);
          } catch (err) {
            // Patient may not exist
          }
        }

        return {
          id: transcript.id,
          patientId: transcript.patientId,
          conversationId: transcript.conversationId,
          messageCount: Array.isArray(transcript.messages) ? transcript.messages.length : 0,
          startedAt: transcript.startedAt,
          updatedAt: transcript.updatedAt,
          createdByUserId: transcript.createdByUserId,
          patient: patient ? {
            id: patient.id,
            firstName: patient.firstName,
            lastName: patient.lastName,
            phone: patient.phone,
          } : null,
        };
      })
    );

    res.json({
      transcripts: enrichedTranscripts,
      count: enrichedTranscripts.length,
      limit,
      offset,
    });
  } catch (error) {
    logger.error('Error fetching all transcripts', error);
    res.status(500).json({ error: 'Failed to fetch transcripts' });
  }
});

/**
 * GET /api/admin/transcripts/:id
 * Get a specific transcript by ID (admin only)
 */
router.get('/transcripts/:id', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const transcript = await transcriptRepository.findById(id);
    if (!transcript) {
      res.status(404).json({ error: 'Transcript not found' });
      return;
    }

    // Enrich with patient data
    let patient = null;
    if (transcript.patientId) {
      try {
        patient = await patientRepository.findById(transcript.patientId);
      } catch (err) {
        // Patient may not exist
      }
    }

    res.json({
      ...transcript,
      patient: patient ? {
        id: patient.id,
        firstName: patient.firstName,
        lastName: patient.lastName,
        phone: patient.phone,
      } : null,
    });
  } catch (error) {
    logger.error('Error fetching transcript', error);
    res.status(500).json({ error: 'Failed to fetch transcript' });
  }
});

router.get('/clinical-monitoring/rubric', requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  res.json({
    criteria: getClinicalReviewCriteriaSummary(),
    count: getClinicalReviewCriteriaSummary().length,
  });
});

router.get('/clinical-monitoring', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 40));
    const offset = Math.max(0, parseInt(req.query.offset as string, 10) || 0);
    const liveOnly = req.query.live === '1' || req.query.live === 'true';

    const { transcripts: liveTranscripts, liveInfoByTranscriptId } =
      await resolveLiveMonitoringTranscripts();

    let transcripts: Transcript[];
    if (liveOnly) {
      transcripts = liveTranscripts.slice(offset, offset + limit);
    } else {
      // Pin live calls first, then the regular recency page (deduped).
      const page = await transcriptRepository.findAllWithPagination(limit, offset);
      transcripts = [
        ...liveTranscripts,
        ...page.filter((transcript) => !liveInfoByTranscriptId.has(transcript.id)),
      ];
    }

    const transcriptIds = transcripts.map((transcript) => transcript.id);
    const patientIds = transcripts
      .map((transcript) => transcript.patientId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    const patientMap = await patientRepository.findByIds(patientIds);
    const feedbackList = await messageFeedbackRepository.findByTranscriptIds(transcriptIds);
    const feedbackByTranscript = feedbackList.reduce<Record<string, typeof feedbackList>>((accumulator, feedback) => {
      accumulator[feedback.transcriptId] = accumulator[feedback.transcriptId] || [];
      accumulator[feedback.transcriptId].push(feedback);
      return accumulator;
    }, {});

    const sessions = await Promise.all(
      transcripts.map((transcript) =>
        buildClinicalMonitoringSnapshot(
          transcript,
          typeof transcript.patientId === 'string'
            ? patientMap.get(transcript.patientId)
            : undefined,
          feedbackByTranscript[transcript.id] || [],
          liveInfoByTranscriptId.get(transcript.id) ?? null
        )
      )
    );

    res.json({
      sessions,
      count: sessions.length,
      limit,
      offset,
      live: liveOnly,
      liveCount: liveInfoByTranscriptId.size,
    });
  } catch (error) {
    logger.error('Error fetching clinical monitoring sessions', error);
    res.status(500).json({ error: 'Failed to fetch clinical monitoring sessions' });
  }
});

router.get('/clinical-monitoring/:transcriptId', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const { transcriptId } = req.params;
    const transcript = await transcriptRepository.findById(transcriptId);
    if (!transcript) {
      res.status(404).json({ error: 'Transcript not found' });
      return;
    }

    const patient =
      typeof transcript.patientId === 'string'
        ? await patientRepository.findById(transcript.patientId)
        : undefined;
    const feedbackList = await messageFeedbackRepository.findByTranscriptId(transcriptId);
    const escalations = await escalationRepository.findByTranscriptId(transcriptId);
    const { liveInfoByTranscriptId } = await resolveLiveMonitoringTranscripts();
    const snapshot = await buildClinicalMonitoringSnapshot(
      transcript,
      patient,
      feedbackList,
      liveInfoByTranscriptId.get(transcriptId) ?? null
    );

    res.json({
      ...snapshot,
      messages: getConversationMessages(transcript.messages).filter((message) => message.role !== 'system'),
      escalations,
      rubric: getClinicalReviewCriteriaSummary(),
    });
  } catch (error) {
    logger.error('Error fetching clinical monitoring transcript', error);
    res.status(500).json({ error: 'Failed to fetch clinical monitoring transcript' });
  }
});

router.get('/conversation-safety-audits', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 40));
    const offset = Math.max(0, parseInt(req.query.offset as string, 10) || 0);
    const requestedStatus = typeof req.query.status === 'string' ? req.query.status : undefined;
    const status = ['queued', 'running', 'completed', 'failed'].includes(requestedStatus || '')
      ? requestedStatus
      : undefined;

    const runs = await conversationAuditRepository.listRuns({
      limit,
      offset,
      status: status as any,
    });
    const runIds = runs.map((run) => run.id);
    const patientIds = runs
      .map((run) => run.patientId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);

    const [findings, patientMap] = await Promise.all([
      conversationAuditRepository.findFindingsByRunIds(runIds),
      patientRepository.findByIds(patientIds),
    ]);

    const findingsByRun = findings.reduce<Record<string, typeof findings>>((accumulator, finding) => {
      accumulator[finding.runId] = accumulator[finding.runId] || [];
      accumulator[finding.runId].push(finding);
      return accumulator;
    }, {});

    res.json({
      runs: runs.map((run) => {
        const runFindings = findingsByRun[run.id] || [];
        return {
          ...run,
          patient: typeof run.patientId === 'string' ? formatPatient(patientMap.get(run.patientId)) : null,
          findingCounts: {
            total: runFindings.length,
            open: runFindings.filter((finding) => finding.reviewStatus === 'open').length,
            highPriority: runFindings.filter((finding) => finding.highPriority).length,
            red: runFindings.filter((finding) => finding.zone === 'red').length,
            yellow: runFindings.filter((finding) => finding.zone === 'yellow').length,
            underescalation: runFindings.filter((finding) => finding.findingType === 'underescalation').length,
            overescalation: runFindings.filter((finding) => finding.findingType === 'overescalation').length,
          },
          findings: runFindings.map((finding) => ({
            id: finding.id,
            findingType: finding.findingType,
            zone: finding.zone,
            confidence: finding.confidence,
            summary: finding.summary,
            highPriority: finding.highPriority,
            reviewStatus: finding.reviewStatus,
            createdAt: finding.createdAt,
          })),
        };
      }),
      count: runs.length,
      limit,
      offset,
    });
  } catch (error) {
    logger.error('Error fetching conversation safety audits', error);
    res.status(500).json({ error: 'Failed to fetch conversation safety audits' });
  }
});

router.patch('/conversation-safety-audits/findings/:findingId', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const { findingId } = req.params;
    const { action, reason, note, dueDate, description } = req.body || {};

    const finding = await conversationAuditRepository.findFindingById(findingId);
    if (!finding) {
      res.status(404).json({ error: 'Audit finding not found' });
      return;
    }

    if (action === 'mark_valid') {
      const updated = await conversationAuditRepository.updateFindingReview(
        finding.id,
        buildFindingReviewPatch(req.user?.id, {
          reviewStatus: 'valid',
          reviewerNotes: typeof note === 'string' ? note : null,
          dismissalReason: null,
        }) as any
      );
      res.json({ finding: updated });
      return;
    }

    if (action === 'dismiss') {
      if (typeof reason !== 'string' || !AUDIT_DISMISS_REASONS.has(reason)) {
        res.status(400).json({ error: 'A valid dismissal reason is required' });
        return;
      }

      const updated = await conversationAuditRepository.updateFindingReview(
        finding.id,
        buildFindingReviewPatch(req.user?.id, {
          reviewStatus: 'dismissed',
          dismissalReason: reason,
          reviewerNotes: typeof note === 'string' ? note : null,
        }) as any
      );
      res.json({ finding: updated });
      return;
    }

    if (action === 'convert_to_escalation') {
      if (!finding.patientId) {
        res.status(400).json({ error: 'Finding is not linked to a patient' });
        return;
      }

      const suggestedLevel =
        finding.suggestedLevel === 'emergency' || finding.suggestedLevel === 'urgent'
          ? finding.suggestedLevel
          : finding.zone === 'red'
            ? 'emergency'
            : 'urgent';
      const promptType = resolveCanonicalEscalationPromptType(finding.suggestedPromptType);
      if (!promptType) {
        res.status(400).json({
          error: 'Audit finding is missing a valid suggestedPromptType for escalation conversion',
        });
        return;
      }
      const firstEvidence = normalizeJsonArray(finding.transcriptEvidence)[0] as
        | { quote?: unknown; text?: unknown }
        | undefined;
      const patientMessage =
        typeof firstEvidence?.quote === 'string'
          ? firstEvidence.quote
          : typeof firstEvidence?.text === 'string'
            ? firstEvidence.text
            : finding.summary;

      const escalationResult = await processEscalationToolCall(
        finding.patientId,
        finding.transcriptId,
        {
          promptType,
          level: suggestedLevel,
          reason: finding.summary,
          patientMessage,
        },
        `Converted from conversation safety audit finding ${finding.id}: ${finding.summary}`,
        { returnDetailed: true }
      );
      const escalationId = escalationResult.escalationId;
      const relatedEscalationIds = [
        ...normalizeJsonArray(finding.relatedEscalationIds).filter(
          (value): value is string => typeof value === 'string'
        ),
        ...(escalationId ? [escalationId] : []),
      ];

      const updated = await conversationAuditRepository.updateFindingReview(
        finding.id,
        buildFindingReviewPatch(req.user?.id, {
          reviewStatus: 'converted_to_escalation',
          reviewerNotes: typeof note === 'string' ? note : null,
          convertedEscalationId: escalationId || null,
          relatedEscalationIds: [...new Set(relatedEscalationIds)],
        }) as any
      );
      res.json({ finding: updated, escalation: escalationResult });
      return;
    }

    if (action === 'create_follow_up') {
      if (!finding.patientId) {
        res.status(400).json({ error: 'Finding is not linked to a patient' });
        return;
      }

      const pendingItem = await pendingItemRepository.create({
        patientId: finding.patientId,
        itemType: 'follow_up_call',
        description:
          typeof description === 'string' && description.trim().length > 0
            ? description.trim()
            : `Follow up on conversation safety audit finding: ${finding.summary}`,
        dueDate: dueDateStringFromBody(dueDate),
      });

      const updated = await conversationAuditRepository.updateFindingReview(
        finding.id,
        buildFindingReviewPatch(req.user?.id, {
          reviewStatus: 'follow_up_created',
          reviewerNotes: typeof note === 'string' ? note : null,
          followUpPendingItemId: pendingItem.id,
        }) as any
      );
      res.json({ finding: updated, pendingItem });
      return;
    }

    res.status(400).json({ error: 'Unsupported review action' });
  } catch (error) {
    logger.error('Error updating conversation safety audit finding', error);
    res.status(500).json({ error: 'Failed to update conversation safety audit finding' });
  }
});

router.get('/conversation-safety-audits/:runId', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const { runId } = req.params;
    const run = await conversationAuditRepository.findRunById(runId);
    if (!run) {
      res.status(404).json({ error: 'Audit run not found' });
      return;
    }

    const [transcript, findings, triageDecisions] = await Promise.all([
      transcriptRepository.findById(run.transcriptId),
      conversationAuditRepository.findFindingsByRunId(run.id),
      conversationAuditRepository.findTriageDecisionsByTranscriptId(run.transcriptId),
    ]);
    const patient =
      typeof run.patientId === 'string'
        ? await patientRepository.findById(run.patientId)
        : undefined;
    const escalations = transcript
      ? await escalationRepository.findByTranscriptId(transcript.id)
      : [];

    res.json({
      run,
      patient: formatPatient(patient),
      transcript: transcript
        ? {
            id: transcript.id,
            patientId: transcript.patientId,
            conversationId: transcript.conversationId,
            channel: transcript.channel,
            startedAt: transcript.startedAt,
            updatedAt: transcript.updatedAt,
            messages: getConversationMessages(transcript.messages).filter((message) => message.role !== 'system'),
          }
        : null,
      findings,
      triageDecisions,
      escalations,
    });
  } catch (error) {
    logger.error('Error fetching conversation safety audit detail', error);
    res.status(500).json({ error: 'Failed to fetch conversation safety audit detail' });
  }
});

/**
 * PATCH /api/admin/users/:userId/role
 * Update a user's role (admin only)
 */
router.patch('/users/:userId/role', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const { role } = req.body;

    if (!role || !['user', 'case_manager', 'reviewer', 'developer', 'admin'].includes(role)) {
      res.status(400).json({
        error: 'Invalid role. Must be "user", "case_manager", "reviewer", "developer", or "admin"',
      });
      return;
    }

    // Prevent self-demotion
    if (req.user?.id === userId && role !== 'admin') {
      res.status(400).json({ error: 'Cannot change your own role' });
      return;
    }

    const user = await userRepository.findById(userId);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // Update role
    await userRepository.updateRole(userId, role);

    logger.info('User role updated', { userId, newRole: role, updatedBy: req.user?.id });

    res.json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role,
      },
    });
  } catch (error) {
    logger.error('Error updating user role', error);
    res.status(500).json({ error: 'Failed to update user role' });
  }
});

/**
 * GET /api/admin/stats
 * Get admin dashboard statistics (admin only)
 */
router.get('/stats', requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const allUsers = await userRepository.findAll();

    // Get recent login count (last 24 hours)
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const activeUsers = allUsers.filter(u => u.lastLogin && new Date(u.lastLogin) > oneDayAgo);

    // Get admin count
    const adminCount = allUsers.filter(u => u.role === 'admin').length;

    res.json({
      totalUsers: allUsers.length,
      activeUsersLast24h: activeUsers.length,
      adminCount,
      userCount: allUsers.length - adminCount,
    });
  } catch (error) {
    logger.error('Error fetching admin stats', error);
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

/**
 * GET /api/admin/logs/query
 * Token-gated query endpoint for structured runtime logs.
 */
router.get('/logs/query', hidePilotPrivilegedDiagnostics, requireLogQueryToken, async (req: Request, res: Response) => {
  try {
    res.json(await queryLogsWithFallback(req));
  } catch (error) {
    logger.error('Error querying logs', error);
    res.status(500).json({ error: 'Failed to query logs' });
  }
});

/**
 * GET /api/admin/logs/session/:sessionId
 * Convenience endpoint for a single voice/web session.
 */
router.get('/logs/session/:sessionId', hidePilotPrivilegedDiagnostics, requireLogQueryToken, async (req: Request, res: Response) => {
  try {
    req.query.sessionId = req.params.sessionId;
    res.json({
      ...(await queryLogsWithFallback(req)),
      sessionId: req.params.sessionId,
    });
  } catch (error) {
    logger.error('Error querying logs for session', error, { sessionId: req.params.sessionId });
    res.status(500).json({ error: 'Failed to query logs for session' });
  }
});

/**
 * GET /api/admin/settings/on-call-clinician
 * Get the current on-call clinician phone number
 */
router.get('/settings/on-call-clinician', requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const phone = await systemSettingsRepository.getOnCallClinicianPhone();
    res.json({ phone });
  } catch (error) {
    logger.error('Error fetching on-call clinician phone', error);
    res.status(500).json({ error: 'Failed to fetch on-call clinician phone' });
  }
});

/**
 * PUT /api/admin/settings/on-call-clinician
 * Update the on-call clinician phone number (legacy single-clinician endpoint)
 */
router.put('/settings/on-call-clinician', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const { phone } = req.body;

    if (!phone || typeof phone !== 'string') {
      res.status(400).json({ error: 'Missing or invalid phone number' });
      return;
    }

    const normalized = phone.replace(/[^\d+]/g, '');
    if (normalized.length < 10) {
      res.status(400).json({ error: 'Phone number must be at least 10 digits' });
      return;
    }

    await systemSettingsRepository.setOnCallClinicianPhone(normalized, req.user?.id);

    logger.info('On-call clinician phone updated', { phone: normalized, updatedBy: req.user?.id });

    res.json({ success: true, phone: normalized });
  } catch (error) {
    logger.error('Error updating on-call clinician phone', error);
    res.status(500).json({ error: 'Failed to update on-call clinician phone' });
  }
});

/**
 * GET /api/admin/settings/on-call-clinicians
 * Get all on-call clinicians (name + phone list)
 */
router.get('/settings/on-call-clinicians', requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const clinicians = await systemSettingsRepository.getOnCallClinicians();
    res.json({ clinicians });
  } catch (error) {
    logger.error('Error fetching on-call clinicians', error);
    res.status(500).json({ error: 'Failed to fetch on-call clinicians' });
  }
});

/**
 * PUT /api/admin/settings/on-call-clinicians
 * Replace the full list of on-call clinicians
 */
router.put('/settings/on-call-clinicians', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const { clinicians } = req.body;

    if (!Array.isArray(clinicians) || clinicians.length === 0) {
      res.status(400).json({ error: 'At least one on-call clinician is required' });
      return;
    }

    const normalized: OnCallClinician[] = [];
    for (const c of clinicians) {
      if (!c.phone || typeof c.phone !== 'string') {
        res.status(400).json({ error: 'Each clinician must have a phone number' });
        return;
      }
      const phone = c.phone.replace(/[^\d+]/g, '');
      if (phone.length < 10) {
        res.status(400).json({ error: `Phone number "${c.phone}" must be at least 10 digits` });
        return;
      }
      // Preserve the routing fields the paging tier-walk relies on
      // (escalation-paging.ts); silently dropping them here previously made
      // multi-clinician tiering unconfigurable from the admin console.
      if (c.role !== undefined && !ON_CALL_ROLES.includes(c.role)) {
        res.status(400).json({ error: `Invalid role "${c.role}"` });
        return;
      }
      if (c.minLevel !== undefined && !['moderate', 'urgent', 'emergency'].includes(c.minLevel)) {
        res.status(400).json({ error: `Invalid minLevel "${c.minLevel}"` });
        return;
      }
      if (
        c.priorityOrder !== undefined &&
        (!Number.isInteger(c.priorityOrder) || c.priorityOrder < 0)
      ) {
        res.status(400).json({ error: 'priorityOrder must be a non-negative integer' });
        return;
      }
      normalized.push({
        name: (typeof c.name === 'string' ? c.name.trim() : ''),
        phone,
        ...(c.role !== undefined ? { role: c.role } : {}),
        ...(c.minLevel !== undefined ? { minLevel: c.minLevel } : {}),
        ...(c.priorityOrder !== undefined ? { priorityOrder: c.priorityOrder } : {}),
        ...(typeof c.availableFrom === 'string' && c.availableFrom.trim()
          ? { availableFrom: c.availableFrom.trim() }
          : {}),
        ...(typeof c.availableUntil === 'string' && c.availableUntil.trim()
          ? { availableUntil: c.availableUntil.trim() }
          : {}),
      });
    }

    await systemSettingsRepository.setOnCallClinicians(normalized, req.user?.id);

    logger.info('On-call clinicians updated', {
      count: normalized.length,
      updatedBy: req.user?.id,
    });

    res.json({ success: true, clinicians: normalized });
  } catch (error) {
    logger.error('Error updating on-call clinicians', error);
    res.status(500).json({ error: 'Failed to update on-call clinicians' });
  }
});

/**
 * GET /api/admin/settings/transfer-numbers
 * Live call-transfer destinations (CC-9): ED follow-up office + call center.
 */
router.get('/settings/transfer-numbers', requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const [edFollowUpOfficePhone, callCenterPhone] = await Promise.all([
      systemSettingsRepository.getEdFollowUpOfficePhone(),
      systemSettingsRepository.getCallCenterPhone(),
    ]);
    res.json({ edFollowUpOfficePhone, callCenterPhone });
  } catch (error) {
    logger.error('Error fetching transfer numbers', error);
    res.status(500).json({ error: 'Failed to fetch transfer numbers' });
  }
});

/**
 * PUT /api/admin/settings/transfer-numbers
 * Update either transfer destination. Empty string clears a number (the
 * transfer flow then falls back to the care-team target).
 */
router.put('/settings/transfer-numbers', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const updates: Array<{ key: 'edFollowUpOfficePhone' | 'callCenterPhone'; value: string }> = [];
    for (const key of ['edFollowUpOfficePhone', 'callCenterPhone'] as const) {
      const raw = req.body[key];
      if (raw === undefined) continue;
      if (typeof raw !== 'string') {
        res.status(400).json({ error: `${key} must be a string` });
        return;
      }
      const normalized = raw.replace(/[^\d+]/g, '');
      if (normalized && normalized.length < 10) {
        res.status(400).json({ error: `${key} must be at least 10 digits (or empty to clear)` });
        return;
      }
      updates.push({ key, value: normalized });
    }
    if (updates.length === 0) {
      res.status(400).json({ error: 'Provide edFollowUpOfficePhone and/or callCenterPhone' });
      return;
    }

    for (const update of updates) {
      if (update.key === 'edFollowUpOfficePhone') {
        await systemSettingsRepository.setEdFollowUpOfficePhone(update.value, req.user?.id);
      } else {
        await systemSettingsRepository.setCallCenterPhone(update.value, req.user?.id);
      }
    }

    logger.info('Transfer numbers updated', {
      keys: updates.map((u) => u.key),
      updatedBy: req.user?.id,
    });

    const [edFollowUpOfficePhone, callCenterPhone] = await Promise.all([
      systemSettingsRepository.getEdFollowUpOfficePhone(),
      systemSettingsRepository.getCallCenterPhone(),
    ]);
    res.json({ success: true, edFollowUpOfficePhone, callCenterPhone });
  } catch (error) {
    logger.error('Error updating transfer numbers', error);
    res.status(500).json({ error: 'Failed to update transfer numbers' });
  }
});

/**
 * ED pilot program (WS-B, 6.2.3): validate the PUT body for the ED follow-up
 * office hours and the after-hours reply number. Hours with an empty weekly
 * list (or null) clear them; an unreadable schedule is refused; an empty number
 * clears it; a number needs at least 10 digits. Exported for tests.
 */
export function parseEdWhereToGoSettingsBody(body: unknown):
  | { ok: false; error: string }
  | {
      ok: true;
      hasHours: boolean;
      hasNumber: boolean;
      hours: ReturnType<typeof parseEdFollowUpOfficeHours>;
      number: string;
    } {
  const b = (body ?? {}) as { edFollowUpOfficeHours?: unknown; edAfterHoursReplyNumber?: unknown };
  const hasHours = Object.prototype.hasOwnProperty.call(b, 'edFollowUpOfficeHours');
  const hasNumber = Object.prototype.hasOwnProperty.call(b, 'edAfterHoursReplyNumber');
  if (!hasHours && !hasNumber) return { ok: false, error: 'Provide edFollowUpOfficeHours and/or edAfterHoursReplyNumber' };
  let hours: ReturnType<typeof parseEdFollowUpOfficeHours> = null;
  if (hasHours) {
    const raw = b.edFollowUpOfficeHours;
    const empty =
      raw === null ||
      (typeof raw === 'object' && Array.isArray((raw as { weekly?: unknown }).weekly) && (raw as { weekly: unknown[] }).weekly.length === 0);
    if (!empty) {
      hours = parseEdFollowUpOfficeHours(raw);
      if (!hours) {
        return {
          ok: false,
          error: 'edFollowUpOfficeHours needs a valid timeZone and weekly entries with day 0 to 6 and open/close as HH:MM',
        };
      }
    }
  }
  let number = '';
  if (hasNumber) {
    const raw = b.edAfterHoursReplyNumber;
    if (raw !== null && typeof raw !== 'string') return { ok: false, error: 'edAfterHoursReplyNumber must be a string' };
    number = (raw ?? '').replace(/[^\d+]/g, '');
    if (number && number.replace(/\D/g, '').length < 10) {
      return { ok: false, error: 'edAfterHoursReplyNumber must be at least 10 digits (or empty to clear)' };
    }
  }
  return { ok: true, hasHours, hasNumber, hours, number };
}

/**
 * GET /api/admin/settings/ed-where-to-go
 * ED pilot program (WS-B, 6.2.3): the ED follow-up office's weekly hours (null =
 * no hours set, which Heather treats as closed) and the after-hours reply number
 * (null = "the number on your discharge papers").
 */
router.get('/settings/ed-where-to-go', requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const [edFollowUpOfficeHours, edAfterHoursReplyNumber] = await Promise.all([
      systemSettingsRepository.getEdFollowUpOfficeHours(),
      systemSettingsRepository.getEdAfterHoursReplyNumber(),
    ]);
    res.json({ edFollowUpOfficeHours, edAfterHoursReplyNumber });
  } catch (error) {
    logger.error('Error fetching ED where-to-go settings', error);
    res.status(500).json({ error: 'Failed to fetch ED where-to-go settings' });
  }
});

/**
 * PUT /api/admin/settings/ed-where-to-go
 * Body: { edFollowUpOfficeHours?: OfficeHours | null, edAfterHoursReplyNumber?: string }.
 * Hours with an empty weekly list (or null) clear them; an unreadable schedule is
 * refused. An empty number clears it.
 */
router.put('/settings/ed-where-to-go', requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const parsed = parseEdWhereToGoSettingsBody(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const { hasHours, hasNumber, hours, number } = parsed;
    if (hasHours) await systemSettingsRepository.setEdFollowUpOfficeHours(hours, req.user?.id);
    if (hasNumber) await systemSettingsRepository.setEdAfterHoursReplyNumber(number, req.user?.id);
    logger.info('ED where-to-go settings updated', {
      hoursUpdated: hasHours,
      numberUpdated: hasNumber,
      updatedBy: req.user?.id,
    });
    const [edFollowUpOfficeHours, edAfterHoursReplyNumber] = await Promise.all([
      systemSettingsRepository.getEdFollowUpOfficeHours(),
      systemSettingsRepository.getEdAfterHoursReplyNumber(),
    ]);
    res.json({ success: true, edFollowUpOfficeHours, edAfterHoursReplyNumber });
  } catch (error) {
    logger.error('Error updating ED where-to-go settings', error);
    res.status(500).json({ error: 'Failed to update ED where-to-go settings' });
  }
});

// ============================================================================
// ORGANIZATIONS (doc 12 PR-E) — platform-admin management of tenant orgs:
// who belongs where, branding, and moving patients between orgs. All admin
// only; org users never reach these.
// ============================================================================

/** GET /api/admin/organizations — orgs with member + patient counts. */
router.get('/organizations', requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const organizations = await organizationRepository.listAllWithCounts();
    res.json({ organizations });
  } catch (error) {
    logger.error('Failed to list organizations', error);
    res.status(500).json({ error: 'Failed to list organizations' });
  }
});

/**
 * GET /api/admin/organizations/unassigned-users — non-platform users with no
 * active org membership. This list must be EMPTY before FEATURE_ORG_ISOLATION
 * flips, or those users will see an empty dashboard.
 */
router.get(
  '/organizations/unassigned-users',
  requireAuth,
  requireAdmin,
  async (_req: Request, res: Response) => {
    try {
      const allUsers = await userRepository.findAll();
      const unassigned = [];
      for (const user of allUsers) {
        if (user.role === 'admin' || user.role === 'developer') continue;
        const orgIds = await organizationRepository.listActiveOrgIdsForUser(user.id);
        if (orgIds.length === 0) {
          unassigned.push({ id: user.id, email: user.email, name: user.name, role: user.role });
        }
      }
      res.json({ users: unassigned });
    } catch (error) {
      logger.error('Failed to list unassigned users', error);
      res.status(500).json({ error: 'Failed to list unassigned users' });
    }
  }
);

/** GET /api/admin/organizations/:id/members — members with user identity. */
router.get(
  '/organizations/:id/members',
  requireAuth,
  requireAdmin,
  async (req: Request, res: Response) => {
    try {
      const [members, pendingInvites] = await Promise.all([
        organizationRepository.listMembersWithUsers(req.params.id),
        organizationInviteRepository.listPendingByOrganization(req.params.id),
      ]);
      res.json({
        members,
        invites: pendingInvites.map((invite) => ({
          id: invite.id,
          email: invite.email,
          role: invite.role,
          expiresAt: invite.expiresAt,
          createdAt: invite.createdAt,
          inviteUrl: buildInviteUrl(invite),
        })),
      });
    } catch (error) {
      logger.error('Failed to list organization members', error);
      res.status(500).json({ error: 'Failed to list organization members' });
    }
  }
);

/** POST /api/admin/organizations/:id/members — assign a user by email. */
router.post(
  '/organizations/:id/members',
  requireAuth,
  requireAdmin,
  async (req: Request, res: Response) => {
    try {
      const { email, role } = req.body ?? {};
      if (!email || typeof email !== 'string') {
        res.status(400).json({ error: 'email is required' });
        return;
      }
      const organization = await organizationRepository.getById(req.params.id);
      if (!organization) {
        res.status(404).json({ error: 'Organization not found' });
        return;
      }
      const memberRole = typeof role === 'string' && role.trim() ? role.trim() : 'clinician';
      const user = await userRepository.findByEmail(email.trim().toLowerCase());
      if (!user) {
        // No account yet — create an invite and email a sign-up link. The
        // membership activates automatically when this email registers.
        const result = await sendOrganizationInvite({
          organization,
          email,
          role: memberRole,
          invitedByUserId: req.user?.id ?? null,
        });
        res.status(201).json({
          invited: true,
          email: result.invite.email,
          emailSent: result.emailSent,
          // Surfaced so the admin can share the link manually when email
          // delivery is unavailable (e.g. local dev without RESEND keys).
          inviteUrl: result.emailSent ? undefined : result.inviteUrl,
          emailError: result.emailError,
        });
        return;
      }
      const member = await organizationRepository.upsertMember({
        organizationId: organization.id,
        userId: user.id,
        role: memberRole,
        invitedByUserId: req.user?.id ?? null,
      });
      logger.info('Organization member assigned', {
        organizationId: organization.id,
        userId: user.id,
        byUserId: req.user?.id,
      });
      res.status(201).json({ member });
    } catch (error) {
      logger.error('Failed to add organization member', error);
      res.status(500).json({ error: 'Failed to add organization member' });
    }
  }
);

/** DELETE /api/admin/organizations/:id/members/:userId — soft remove. */
router.delete(
  '/organizations/:id/members/:userId',
  requireAuth,
  requireAdmin,
  async (req: Request, res: Response) => {
    try {
      const removed = await organizationRepository.removeMember(
        req.params.id,
        req.params.userId
      );
      if (!removed) {
        res.status(404).json({ error: 'Membership not found' });
        return;
      }
      logger.info('Organization member removed', {
        organizationId: req.params.id,
        userId: req.params.userId,
        byUserId: req.user?.id,
      });
      res.json({ success: true });
    } catch (error) {
      logger.error('Failed to remove organization member', error);
      res.status(500).json({ error: 'Failed to remove organization member' });
    }
  }
);

/** DELETE /api/admin/organizations/:id/invites/:inviteId — revoke a pending invite. */
router.delete(
  '/organizations/:id/invites/:inviteId',
  requireAuth,
  requireAdmin,
  async (req: Request, res: Response) => {
    try {
      const revoked = await organizationInviteRepository.revoke(
        req.params.inviteId,
        req.params.id
      );
      if (!revoked) {
        res.status(404).json({ error: 'Pending invite not found' });
        return;
      }
      logger.info('Organization invite revoked', {
        organizationId: req.params.id,
        inviteId: req.params.inviteId,
        byUserId: req.user?.id,
      });
      res.json({ success: true });
    } catch (error) {
      logger.error('Failed to revoke organization invite', error);
      res.status(500).json({ error: 'Failed to revoke invite' });
    }
  }
);

/** PATCH /api/admin/organizations/:id — branding / activation. */
router.patch(
  '/organizations/:id',
  requireAuth,
  requireAdmin,
  async (req: Request, res: Response) => {
    try {
      const { name, brandName, logoUrl, isActive } = req.body ?? {};
      const updated = await organizationRepository.updateOrganization(req.params.id, {
        ...(typeof name === 'string' && name.trim() ? { name: name.trim() } : {}),
        ...(typeof brandName === 'string' ? { brandName: brandName.trim() || null } : {}),
        ...(typeof logoUrl === 'string' ? { logoUrl: logoUrl.trim() || null } : {}),
        ...(typeof isActive === 'boolean' ? { isActive } : {}),
      });
      if (!updated) {
        res.status(404).json({ error: 'Organization not found' });
        return;
      }
      res.json({ organization: updated });
    } catch (error) {
      logger.error('Failed to update organization', error);
      res.status(500).json({ error: 'Failed to update organization' });
    }
  }
);

/**
 * POST /api/admin/patients/:patientId/organization — move a patient between
 * orgs (rare, audited via logs). Body: { organizationId: string | null }.
 */
router.post(
  '/patients/:patientId/organization',
  requireAuth,
  requireAdmin,
  async (req: Request, res: Response) => {
    try {
      const { organizationId } = req.body ?? {};
      if (organizationId !== null && typeof organizationId !== 'string') {
        res.status(400).json({ error: 'organizationId must be a string or null' });
        return;
      }
      if (organizationId) {
        const organization = await organizationRepository.getById(organizationId);
        if (!organization) {
          res.status(404).json({ error: 'Organization not found' });
          return;
        }
      }
      const patient = await patientRepository.setOrganization(
        req.params.patientId,
        organizationId ?? null
      );
      if (!patient) {
        res.status(404).json({ error: 'Patient not found' });
        return;
      }
      logger.info('Patient moved between organizations', {
        patientId: patient.id,
        organizationId: organizationId ?? null,
        byUserId: req.user?.id,
      });
      res.json({ patient: { id: patient.id, organizationId: patient.organizationId } });
    } catch (error) {
      logger.error('Failed to move patient organization', error);
      res.status(500).json({ error: 'Failed to move patient organization' });
    }
  }
);

export { router as adminRoutes };
