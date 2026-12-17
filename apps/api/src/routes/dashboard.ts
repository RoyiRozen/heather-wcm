/**
 * Dashboard API Routes
 * Routes for clinician dashboard and reporting
 */

import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import path from 'path';
import { isFeatureEnabled, isPilotMode } from '../lib/feature-flags';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { createLogger } from '../../../../packages/common/src/logger';
import { patientRepository } from '../../../../packages/storage/src/repositories/patient-repository';
import { assertAutomatedContactAllowed } from '../../../../packages/storage/src/lib/outbound-dial-target';
import { hfPatientProfileRepository } from '../../../../packages/storage/src/repositories/hf-patient-profile-repository';
import { messageRepository } from '../../../../packages/storage/src/repositories/message-repository';
import { streamingSessionRepository } from '../../../../packages/storage/src/repositories/streaming-session-repository';
import { buildPatientCallHistory } from '../lib/call-history';
import { contactRefusalResponse, sendIfOutreachStopped } from '../lib/contact-refusal';
import { escalationRepository } from '../../../../packages/storage/src/repositories/escalation-repository';
import { triageDecisionRepository } from '../../../../packages/storage/src/repositories/triage-decision-repository';
import { pickAlertDecisionBasis } from '../lib/triage-decision/alert-basis';
import { clinicalConcernRepository } from '../../../../packages/storage/src/repositories/clinical-concern-repository';
import { careSettingRepository } from '../../../../packages/storage/src/repositories/care-setting-repository';
import {
  CARE_SETTING_TYPE_LABELS,
  isDispositionRoutingEnabled,
} from '../../../../packages/triage/src/disposition-routing';
import {
  confirmEscalationDispositionHandler,
  verifyEscalationOutcomeHandler,
} from '../lib/escalation-disposition';
import type { Escalation, Patient } from '../../../../packages/storage/src/db';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { aiInteractionRepository } from '../../../../packages/storage/src/repositories/ai-interaction-repository';
import { weightLogRepository } from '../../../../packages/storage/src/repositories/weight-log-repository';
import { medicationRepository } from '../../../../packages/storage/src/repositories/medication-repository';
import { pendingItemRepository, type PendingItemWithPatient } from '../../../../packages/storage/src/repositories/pending-item-repository';
import { phoneChangeRepository } from '../../../../packages/storage/src/repositories/phone-change-repository';
import { callRecordRepository } from '../../../../packages/storage/src/repositories/call-record-repository';
import { callRecordingRepository } from '../../../../packages/storage/src/repositories/call-recording-repository';
import { callRecordingPlaybackAuditRepository } from '../../../../packages/storage/src/repositories/call-recording-playback-audit-repository';
import { patientMemoryV2Repository } from '../../../../packages/storage/src/repositories/patient-memory-v2-repository';
import {
  refreshTrialPatientIfNeeded,
  ensureTrialPatientJohnSmith,
  ensureDemoPatient,
  isValidTrialPhone,
  normalizeTrialPhone,
  refreshTrialPatientSheldonForDashboard,
} from '../../../../packages/storage/src/trial-patient';
import multer from 'multer';
import { createSMSClient } from '../../../../packages/transport/src/sms-client';
import { createOpenAIClient, OpenAIClient } from '../../../../packages/models/src/openai-client';
import {
  HFPromptBuilder,
  appendCaseContextHistoryFields,
  extractDateOfBirthFromCaseContext,
  patientRowFieldsForPromptContext,
  type PatientContext,
} from '../../../../packages/models/src/prompt-builder';
import { conversationManager } from '../../../../packages/models/src/conversation-manager';
import { buildSystemPromptWithEscalations, isClinicalEscalation } from '../../../../packages/triage/src/escalation-prompts';
import {
  getAllAITools,
  processEscalationToolCall,
  processWeightLogToolCall,
  processMedicationAdherenceToolCall,
  extractReportedMedicationName,
} from '../../../../packages/triage/src/escalation-detector';
import { medicationResolutionKey } from '../../../../packages/models/src/clinical-knowledge';
import { processTriageEscalationToolCall } from '../../../../packages/triage/src/escalation-triage-tool';
import { SMS_CONVERSATION_INACTIVITY_MS } from '../../../../packages/triage/src/conversation-safety-audit';
import { classifyWeightTrendFromReadings } from '../../../../packages/triage/src/weight-gain-policy';
import { beginSmsSymptomCheck } from '../lib/symptom-check/sms';
import { CHECK_SYMPTOM_TOOL_NAME } from '../../../../packages/triage/src/symptom-check/tool';
import { clinicalMonitoringListener } from '../../../../packages/triage/src/clinical-monitoring-listener';
import {
  buildPatientMemoryAgenda,
  enqueuePatientMemoryV2,
  getPatientMemoryTopicToolResult,
} from '../../../../packages/triage/src/patient-memory-v2';
import { CARE_COMPANION_INTRO_EN, CARE_COMPANION_INTRO_ES } from '../../../../packages/models/src/language-guidelines';
import { requireAuth, requireCareTeamOrDeveloper, requireClinicalStaff, requireRecordingAccess } from '../middleware/auth';
import { publicEnrollRateLimit } from '../middleware/rate-limit';
import { callRecordingDownloadFilename } from '../lib/call-recording-filename';
import { requirePilotWorkforceAuth } from '../middleware/pilot-runtime';
import { resolveOrgScope, patientVisibleInScope, scopeOrgIds, registerPatientParamScopeGuard, patientWritableInScope } from '../middleware/org-scope';
import { generateCareManagementNote } from '../llm/care-documentation';
import { handleOutboundCallRequest } from './voice';
import { fetchHfProfile, extractHfProfileContext, fetchPatientMedications, mergePatientMedications } from '../lib/hf-profile-context';
import { applyMedicationEdit, discontinueMedication } from '../lib/medication-edit';
import { maybeScheduleMedChangeSafetyCall } from '../lib/protocol-event-inserts';
import { resolvePatientContextField } from '../lib/patient-context-resolver';
import { emitTranscriptUpdated } from '../lib/escalation-events';
import { getRecentReviewCommentNotifications } from '../lib/review-comment-notify';
import { getRecentCadenceOrchestratorNotifications } from '../lib/cadence-orchestrator-notify';
import { parseDischargeSummaryWithSuggestions } from '../lib/discharge-parser';
import { findScopedDischargeMatches } from '../lib/discharge-matches';
import {
  dischargeMedicationBucketsToPersist,
  shouldSyncDischargeMedicationRows,
} from '../lib/discharge-upload-buckets';
import { applyParsedDischargeSummary } from '../lib/discharge-summary-apply';
import { interactionChecklistRepository } from '../../../../packages/storage/src/repositories/interaction-checklist-repository';
import { protocolTemplateRepository } from '../../../../packages/storage/src/repositories/protocol-template-repository';
import { patientProtocolRepository } from '../../../../packages/storage/src/repositories/patient-protocol-repository';
import { retrieveKnowledge } from '../../../../packages/models/src/rag';
import { eq, gte, lte, desc, asc, inArray, and, count, sql } from 'drizzle-orm';
import { db, interactionChecklists, escalations, transcripts, scheduledProtocolTouchpoints, patientProtocols, protocolTouchpoints, protocolTemplates } from '../../../../packages/storage/src/db';
import { scheduledAppointmentRepository, type ScheduledAppointmentStatus, type AppointmentSource } from '../../../../packages/storage/src/repositories/scheduled-appointment-repository';
import { campaignRepository } from '../../../../packages/storage/src/repositories/campaign-repository';
import { patientCampaignRepository } from '../../../../packages/storage/src/repositories/patient-campaign-repository';
import { caseContextForModel } from '../lib/paper-facts/read';
import { readStoredAudio } from '../lib/private-audio-store';
import {
  buildScheduledInterventionsFromPreset,
  type CampaignPresetId,
  type RecurrenceOption,
} from '../lib/campaign-scheduler';

const ENGAGEMENT_PLAN_CAMPAIGN_NAME = 'System: Patient Engagement Plans';
const logger = createLogger('dashboard-api');
const router = express.Router();
// Org isolation (doc 12): every :patientId route on this router 404s for
// scoped users when the patient is outside their organizations.
registerPatientParamScopeGuard(router);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 }, // 8MB max to avoid huge uploads
});

// Simple in-memory rate limiter to prevent runaway OpenAI spend
// Tracks requests per user/IP with a sliding window
interface RateLimitEntry {
  count: number;
  resetAt: number;
}
const rateLimitStore = new Map<string, RateLimitEntry>();
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute window
const RATE_LIMIT_MAX_REQUESTS = 30; // 30 requests per minute per user

function checkRateLimit(identifier: string): { allowed: boolean; remaining: number; resetIn: number } {
  const now = Date.now();
  const entry = rateLimitStore.get(identifier);

  if (!entry || now > entry.resetAt) {
    // Reset or create new entry
    rateLimitStore.set(identifier, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return { allowed: true, remaining: RATE_LIMIT_MAX_REQUESTS - 1, resetIn: RATE_LIMIT_WINDOW_MS };
  }

  if (entry.count >= RATE_LIMIT_MAX_REQUESTS) {
    const resetIn = entry.resetAt - now;
    logger.warn('Rate limit exceeded', { identifier, count: entry.count, resetIn });
    return { allowed: false, remaining: 0, resetIn };
  }

  entry.count++;
  return { allowed: true, remaining: RATE_LIMIT_MAX_REQUESTS - entry.count, resetIn: entry.resetAt - now };
}

// Cleanup stale rate limit entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitStore.entries()) {
    // Clean up entries whose window has already passed
    if (now > entry.resetAt) {
      rateLimitStore.delete(key);
    }
  }
}, 5 * 60 * 1000);

function normalizePhoneNumber(phone: string): string {
  return phone.replace(/[\s\-\.\(\)]/g, '');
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

const E164_PHONE_REGEX = /^\+?[1-9]\d{9,14}$/;

function isValidE164(phone?: string | null): phone is string {
  if (!phone) return false;
  const normalized = normalizePhoneNumber(phone);
  return E164_PHONE_REGEX.test(normalized);
}

function derivePatientNameFromCaseContext(caseContext: unknown): { firstName?: string; lastName?: string } {
  try {
    const raw = typeof caseContext === 'string' ? caseContext : JSON.stringify(caseContext);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};

    const firstName = typeof (parsed as any).firstName === 'string' ? (parsed as any).firstName.trim() : '';
    const lastName = typeof (parsed as any).lastName === 'string' ? (parsed as any).lastName.trim() : '';

    if (firstName || lastName) {
      return { firstName: firstName || undefined, lastName: lastName || undefined };
    }

    // Fallback: allow a single "name" field and best-effort split
    const fullName = typeof (parsed as any).name === 'string' ? (parsed as any).name.trim() : '';
    if (!fullName) return {};
    const parts = fullName.split(/\s+/).filter(Boolean);
    if (parts.length === 1) return { firstName: parts[0] };
    return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
  } catch {
    return {};
  }
}

function buildEscalationPatientPayload(patient: Patient): {
  id: string;
  phone: string;
  language: string;
  consentedAt?: string;
  firstName?: string;
  lastName?: string;
} {
  const derived = derivePatientNameFromCaseContext(patient.caseContext);
  const firstName = (patient.firstName && String(patient.firstName).trim()) || derived.firstName;
  const lastName = (patient.lastName && String(patient.lastName).trim()) || derived.lastName;
  return {
    id: patient.id,
    phone: patient.phone,
    language: patient.language,
    ...(patient.consentedAt ? { consentedAt: patient.consentedAt.toISOString() } : {}),
    ...(firstName ? { firstName } : {}),
    ...(lastName ? { lastName } : {}),
  };
}

function buildPatientNamePayload(patient: Patient): {
  id: string;
  phone: string;
  firstName: string | null;
  lastName: string | null;
} {
  const derived = derivePatientNameFromCaseContext(patient.caseContext);
  return {
    id: patient.id,
    phone: patient.phone,
    firstName: (patient.firstName && String(patient.firstName).trim()) || derived.firstName || null,
    lastName: (patient.lastName && String(patient.lastName).trim()) || derived.lastName || null,
  };
}

async function findPatientsByRecordIds<T extends { patientId: string }>(records: T[]): Promise<Map<string, Patient>> {
  return patientRepository.findByIds(records.map((record) => record.patientId));
}

/**
 * Last-resort fallback when the LLM produces no usable text.
 * Intentionally generic and safe — never concatenates patient messages.
 */
function buildFallbackMessage(_messages: ChatCompletionMessageParam[]): string {
  return "I'm here to help. Could you tell me a bit more? If it's urgent, please call 911 or your care team directly.";
}

function isRecentSmsTranscript(transcript: { updatedAt?: Date | string | null } | undefined): boolean {
  if (!transcript?.updatedAt) {
    return false;
  }
  const updatedAt = new Date(transcript.updatedAt).getTime();
  return Number.isFinite(updatedAt) && Date.now() - updatedAt <= SMS_CONVERSATION_INACTIVITY_MS;
}

function triageStatusMayHaveEscalation(status: string): boolean {
  return status === 'created' || status === 'duplicate_existing' || status === 'emergency_guidance_required';
}

async function processConversationTriageToolCall(params: {
  patientId: string;
  transcriptId?: string;
  conversationId?: string;
  functionArgs: string | object;
  aiResponse: string;
  /** FEATURE_SYMPTOM_CHECK (dark): the simulator's check, for the RED rules it owns. */
  symptomCheck?: Parameters<typeof processTriageEscalationToolCall>[0]['symptomCheck'];
}) {
  const result = await processTriageEscalationToolCall({
    patientId: params.patientId,
    transcriptId: params.transcriptId,
    conversationId: params.conversationId,
    functionArgs: params.functionArgs,
    ...(params.symptomCheck ? { symptomCheck: params.symptomCheck } : {}),
    createEscalation: (escalationArgs) =>
      processEscalationToolCall(
        params.patientId,
        params.transcriptId,
        escalationArgs,
        params.aiResponse,
        { returnDetailed: true }
      ),
  });

  if (params.conversationId && triageStatusMayHaveEscalation(result.status)) {
    conversationManager.markEscalationDetected(params.conversationId);
  }

  return result;
}

// Initialize SMS client for enrollment
let smsClient: ReturnType<typeof createSMSClient>;
try {
  smsClient = createSMSClient();
} catch (error) {
  logger.error('Failed to initialize SMS client', error);
}

// Initialize OpenAI client for patient conversations
let openaiClient: OpenAIClient;
try {
  openaiClient = createOpenAIClient();
} catch (error) {
  logger.error('Failed to initialize OpenAI client', error);
}

// =============================================================================
// CARE MANAGER QUEUES
// =============================================================================

interface QueueItem {
  id: string;
  type: 'escalation' | 'unreachable' | 'due_item' | 'low_score';
  priority: 'urgent' | 'high' | 'medium' | 'low';
  patientId: string;
  patientName?: string;
  patientPhone?: string;
  title: string;
  description: string;
  createdAt: Date;
  metadata?: Record<string, unknown>;
}

/**
 * GET /api/dashboard/queues
 * Get aggregated task queues for care managers
 */
router.get('/queues', requireAuth, async (req: Request, res: Response) => {
  try {
    const { types } = req.query;
    const requestedTypes = types
      ? (types as string).split(',')
      : ['escalations', 'unreachable', 'due_items', 'low_score'];

    const queues: Record<string, { count: number; items: QueueItem[] }> = {};
    const combined: QueueItem[] = [];

    // 1. Escalations Queue
    if (requestedTypes.includes('escalations')) {
      const unreviewedEscalations = await escalationRepository.findUnreviewed();
      const escalationPatients = await findPatientsByRecordIds(unreviewedEscalations);
      const escalationItems: QueueItem[] = [];

      for (const esc of unreviewedEscalations) {
        const patient = escalationPatients.get(esc.patientId);

        escalationItems.push({
          id: esc.id,
          type: 'escalation',
          priority: esc.level === 'emergency' ? 'urgent' : esc.level === 'urgent' ? 'high' : 'medium',
          patientId: esc.patientId,
          patientName: patient ? `${patient.firstName || ''} ${patient.lastName || ''}`.trim() : undefined,
          patientPhone: patient?.phone,
          title: `${esc.level.charAt(0).toUpperCase() + esc.level.slice(1)} Escalation`,
          description: esc.reason,
          createdAt: esc.createdAt,
          metadata: {
            level: esc.level,
            promptType: esc.promptType,
          },
        });
      }

      queues.escalations = { count: escalationItems.length, items: escalationItems };
      combined.push(...escalationItems);
    }

    // 2. Unreachable Patients Queue
    if (requestedTypes.includes('unreachable')) {
      const unreachable = await interactionChecklistRepository.findRecentUnreachable(20);
      const unreachablePatients = await patientRepository.findByIds(unreachable.map((entry) => entry.patientId));
      const unreachableItems: QueueItem[] = [];

      for (const entry of unreachable) {
        const patient = unreachablePatients.get(entry.patientId);

        unreachableItems.push({
          id: entry.lastChecklist.id,
          type: 'unreachable',
          priority: entry.consecutiveAttempts >= 3 ? 'high' : 'medium',
          patientId: entry.patientId,
          patientName: patient ? `${patient.firstName || ''} ${patient.lastName || ''}`.trim() : undefined,
          patientPhone: patient?.phone,
          title: `Unable to Reach (${entry.consecutiveAttempts} attempts)`,
          description: `Last attempt: ${entry.lastAttemptAt.toLocaleDateString()}`,
          createdAt: entry.lastAttemptAt,
          metadata: {
            consecutiveAttempts: entry.consecutiveAttempts,
            lastOutcome: entry.lastChecklist.outcome,
          },
        });
      }

      queues.unreachable = { count: unreachableItems.length, items: unreachableItems };
      combined.push(...unreachableItems);
    }

    // 3. Due Items Queue
    if (requestedTypes.includes('due_items')) {
      const dueItems = await pendingItemRepository.findPendingWithPatients();
      const dueItemsQueue: QueueItem[] = [];

      for (const item of dueItems.slice(0, 20)) {
        const dueDateObj = item.dueDate ? new Date(item.dueDate) : new Date();
        const overdueDays = Math.floor((Date.now() - dueDateObj.getTime()) / (1000 * 60 * 60 * 24));

        dueItemsQueue.push({
          id: item.id,
          type: 'due_item',
          priority: overdueDays > 7 ? 'high' : overdueDays > 0 ? 'medium' : 'low',
          patientId: item.patientId,
          patientName: item.patient ? `${item.patient.firstName || ''} ${item.patient.lastName || ''}`.trim() : undefined,
          patientPhone: item.patient?.phone,
          title: item.title,
          description: item.description || `Due: ${dueDateObj.toLocaleDateString()}`,
          createdAt: item.createdAt,
          metadata: {
            type: item.type,
            dueDate: item.dueDate,
            overdueDays: Math.max(0, overdueDays),
          },
        });
      }

      queues.due_items = { count: dueItemsQueue.length, items: dueItemsQueue };
      combined.push(...dueItemsQueue);
    }

    // 4. Low Score Follow-ups Queue
    if (requestedTypes.includes('low_score')) {
      const lowScoreChecklists = await interactionChecklistRepository.findLowScoreInteractions(60, 20);
      const lowScorePatients = await findPatientsByRecordIds(lowScoreChecklists);
      const lowScoreItems: QueueItem[] = [];

      for (const checklist of lowScoreChecklists) {
        const patient = lowScorePatients.get(checklist.patientId);
        const score = parseFloat(checklist.overallScore || '0');

        lowScoreItems.push({
          id: checklist.id,
          type: 'low_score',
          priority: score < 40 ? 'high' : 'medium',
          patientId: checklist.patientId,
          patientName: patient ? `${patient.firstName || ''} ${patient.lastName || ''}`.trim() : undefined,
          patientPhone: patient?.phone,
          title: `Follow-up Required (Score: ${Math.round(score)})`,
          description: (checklist.scoreExplanation as { summary?: string })?.summary || 'Interaction needs review',
          createdAt: checklist.startedAt,
          metadata: {
            severity: checklist.severity,
            overallScore: score,
            outcome: checklist.outcome,
          },
        });
      }

      queues.low_score = { count: lowScoreItems.length, items: lowScoreItems };
      combined.push(...lowScoreItems);
    }

    // Sort combined queue by priority
    const priorityOrder = { urgent: 0, high: 1, medium: 2, low: 3 };
    combined.sort((a, b) => {
      const priorityDiff = priorityOrder[a.priority] - priorityOrder[b.priority];
      if (priorityDiff !== 0) return priorityDiff;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });

    // Calculate summary
    const summary = {
      total: combined.length,
      urgent: combined.filter(i => i.priority === 'urgent').length,
      high: combined.filter(i => i.priority === 'high').length,
      medium: combined.filter(i => i.priority === 'medium').length,
      low: combined.filter(i => i.priority === 'low').length,
    };

    res.json({
      queues,
      combined: combined.slice(0, 50), // Limit combined to 50 items
      summary,
    });
  } catch (error) {
    logger.error('Error fetching queues', error);
    res.status(500).json({ error: 'Failed to fetch queues' });
  }
});

/**
 * GET /api/dashboard/queues/summary
 * Get just the queue counts for badges
 */
router.get('/queues/summary', requireAuth, async (_req: Request, res: Response) => {
  try {
    const [escalations, unreachable, dueItems, lowScore] = await Promise.all([
      escalationRepository.findUnreviewed().then((e: Escalation[]) => e.length),
      interactionChecklistRepository.findRecentUnreachable(20).then(u => u.length),
      pendingItemRepository.findPendingWithPatients().then((p: PendingItemWithPatient[]) => Math.min(p.length, 20)),
      interactionChecklistRepository.findLowScoreInteractions(60, 20).then(l => l.length),
    ]);

    res.json({
      escalations,
      unreachable,
      dueItems,
      lowScore,
      total: escalations + unreachable + dueItems + lowScore,
    });
  } catch (error) {
    logger.error('Error fetching queue summary', error);
    res.status(500).json({ error: 'Failed to fetch queue summary' });
  }
});

// =============================================================================
// ENROLLMENT & PATIENT MANAGEMENT
// =============================================================================

/**
 * POST /api/enroll
 * Enroll a patient and send double opt-in confirmation
 */
/**
 * Public web opt-in (public/opt-in/consent.html, cited in the A2P 10DLC
 * campaign registration), so it stays unauthenticated outside wcm-pilot.
 * Security review 2026-11-16: rate-limited per client, the name that goes into
 * the text must look like a name (no links or free text from MedComm's
 * number), no phone or name in the logs, and no patient id in the response
 * (it used to look up any patient's id by phone number).
 */
const OPT_IN_NAME_PATTERN = /^[\p{L}][\p{L}\p{M} .'-]{0,39}$/u;

/**
 * Nov 23, 2026 (code review): iPhones type ’ (and sometimes ‘ or ʼ) for an
 * apostrophe, so "O’Brien" failed "letters only". Those count as ' here.
 */
export function isOptInName(value: unknown): boolean {
  return typeof value === 'string' && OPT_IN_NAME_PATTERN.test(value.trim().replace(/[‘’ʼ]/g, "'"));
}

router.post('/enroll', requirePilotWorkforceAuth, publicEnrollRateLimit, async (req: Request, res: Response) => {
  try {
    const { phone, firstName, lastName, language, channel } = req.body;

    logger.info('Patient enrollment request', { language, channel });

    if (!phone || !firstName || !lastName) {
      res.status(400).json({ error: 'Missing required fields: phone, firstName, lastName' });
      return;
    }
    if (!isOptInName(firstName) || !isOptInName(lastName)) {
      res.status(400).json({ error: 'Please enter your first and last name using letters only.' });
      return;
    }
    if (typeof phone !== 'string') {
      res.status(400).json({ error: 'Missing required fields: phone, firstName, lastName' });
      return;
    }

    // Validate phone format (basic validation)
    const cleanPhone = phone.trim();
    if (!cleanPhone.match(/^\+?[1-9]\d{1,14}$/)) {
      res
        .status(400)
        .json({ error: 'Invalid phone number format. Use E.164 format (e.g., +14155550101)' });
      return;
    }

    // Create or find patient
    const langCode = language === 'Spanish' ? 'es' : 'en';
    const patient = await patientRepository.findOrCreate(cleanPhone, langCode);

    // Checked BEFORE the confirmation is written to the thread: a refused
    // message never sent must not sit there as "reply YES", or the patient's
    // next "YES" would be read as this enrollment's confirmation.
    const enrollGuard = await assertAutomatedContactAllowed({
      patientId: patient.id,
      organizationId: patient.organizationId,
      to: cleanPhone,
    });
    if (!enrollGuard.allowed) {
      logger.warn('Enrollment confirmation blocked by the contact policy', {
        patientId: patient.id,
        reason: enrollGuard.reason,
      });
      const refusal = contactRefusalResponse(enrollGuard.reason);
      res.status(refusal.status).json(refusal.body);
      return;
    }

    // Send double opt-in confirmation message
    const confirmationMessage = `MedComm Consult: ${firstName.trim()}, reply YES to confirm enrollment in our heart failure monitoring program. Msg frequency varies. Reply HELP for help, STOP to cancel. Msg&data rates may apply.`;

    await messageRepository.create({
      patientId: patient.id,
      direction: 'outbound',
      content: confirmationMessage,
      channel: 'sms',
      createdAt: new Date(),
    });

    await smsClient.sendSMS({
      to: cleanPhone,
      body: confirmationMessage,
    });

    logger.info('Enrollment confirmation sent', { patientId: patient.id });

    res.json({
      success: true,
      message: 'Confirmation SMS sent. Patient should reply YES to complete enrollment.',
    });
  } catch (error) {
    logger.error('Error enrolling patient', error);
    res.status(500).json({ error: 'Failed to enroll patient' });
  }
});

// NOTE: GET /patients was removed here. It was dead/shadowed — patientsRoutes
// is mounted at /api/patients BEFORE dashboardRoutes at /api (see server.ts), so
// GET /api/patients is served by routes/patients.ts (server-side pagination /
// search / sort), and nothing calls GET /dashboard/patients. The old handler
// returned a 100-row cap (the H1 finding). The real endpoint is the one in
// routes/patients.ts; the frontend list uses api.getPatientsPage with params.

/**
 * POST /api/patients/bulk-import
 * Bulk import patients from CSV/Excel upload
 * Supports optional protocol assignment
 * IMPORTANT: This route must be defined BEFORE /patients to ensure proper route matching
 */
router.post('/patients/bulk-import', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patients, protocolId } = req.body;

    if (!Array.isArray(patients) || patients.length === 0) {
      res.status(400).json({ error: 'patients array is required and must not be empty' });
      return;
    }

    const results: Array<{ success: boolean; patientId?: string; error?: string }> = [];
    let imported = 0;
    let failed = 0;

    for (const patientData of patients) {
      try {
        const { firstName, lastName, phone, language, dob, caseContext, hfProfile } = patientData;

        if (!phone) {
          results.push({ success: false, error: 'Phone is required' });
          failed++;
          continue;
        }

        // Basic phone validation and normalization
        const cleanPhone = String(phone).replace(/[\s\-\.\(\)]/g, '');
        if (!cleanPhone.match(/^\+?[0-9]{7,20}$/)) {
          results.push({ success: false, error: `Invalid phone: ${phone}` });
          failed++;
          continue;
        }

        // Build case context with additional fields
        const contextObj: Record<string, any> = {};
        if (dob) contextObj.dob = dob;
        if (caseContext && typeof caseContext === 'object') {
          Object.assign(contextObj, caseContext);
        }

        // Create patient
        const patient = await patientRepository.create({
          phone: cleanPhone,
          language: language === 'es' ? 'es' : 'en',
          firstName: firstName || null,
          lastName: lastName || null,
          caseContext: Object.keys(contextObj).length > 0 ? JSON.stringify(contextObj) : undefined,
        });

        logger.info('Bulk import: created patient', { patientId: patient.id, phone: cleanPhone });

        // Optionally create HF profile from bulk import payload
        if (hfProfile && typeof hfProfile === 'object') {
          try {
            await hfPatientProfileRepository.upsertForPatient(patient.id, hfProfile);
          } catch (hfError) {
            logger.warn('Bulk import: failed to create HF profile', {
              patientId: patient.id,
              error: hfError instanceof Error ? hfError.message : 'Unknown error',
            });
          }
        }

        results.push({ success: true, patientId: patient.id });
        imported++;

        // Assign protocol if specified (optional - will be handled in separate endpoint if needed)
        if (protocolId) {
          try {
            // Import protocol repositories dynamically to avoid circular dependencies
            const { patientProtocolRepository } = await import('../../../../packages/storage/src/repositories/patient-protocol-repository');
            const { protocolTemplateRepository } = await import('../../../../packages/storage/src/repositories/protocol-template-repository');

            // Verify template exists
            const templateResult = await protocolTemplateRepository.findWithTouchpoints(protocolId);
            if (templateResult) {
              await patientProtocolRepository.create({
                patientId: patient.id,
                templateId: protocolId,
                startDate: new Date(),
                status: 'active',
                language: patient.language || 'en',
                assignedBy: req.user?.id || undefined,
              });
              logger.info('Bulk import: assigned protocol', { patientId: patient.id, protocolId });
            }
          } catch (protocolError) {
            logger.warn('Failed to assign protocol during bulk import', { patientId: patient.id, protocolId, error: protocolError });
            // Don't fail the import, just log the warning
          }
        }
      } catch (patientError) {
        const errorMessage = patientError instanceof Error ? patientError.message : 'Unknown error';
        logger.error('Bulk import: failed to create patient', { error: errorMessage, patientData });
        results.push({ success: false, error: errorMessage });
        failed++;
      }
    }

    logger.info('Bulk import complete', { imported, failed, total: patients.length });

    res.json({
      imported,
      failed,
      results,
    });
  } catch (error) {
    logger.error('Error in bulk import', error);
    res.status(500).json({ error: 'Failed to process bulk import' });
  }
});

/**
 * POST /api/patients
 * Create a new patient record (dashboard)
 */
router.post('/patients', requireAuth, async (req: Request, res: Response) => {
  try {
    const {
      firstName,
      lastName,
      phone,
      mrn,
      language,
      diseasePhase,
      dischargeDate,
      baselineWeightLbs,
      riskScore,
      diagnosis,
      dob,
      caseContext,
      // Optional HF profile fields for structured patient creation
      hfProfile,
    } = req.body;

    if (!phone) {
      res.status(400).json({ error: 'phone is required' });
      return;
    }

    // Basic E.164-ish validation but allow arbitrary numbers per request
    // Normalize: remove spaces, hyphens, dots, parentheses
    const cleanPhone = String(phone).replace(/[\s\-\.\(\)]/g, '');

    if (!cleanPhone.match(/^\+?[0-9]{7,20}$/)) {
      res.status(400).json({ error: 'Invalid phone number format. Use digits, spaces, or hyphens (e.g., +15551234567).' });
      return;
    }

    const langCode = language === 'es' ? 'es' : 'en';
    const validDiseasePhases = ['post-acute-followup', 'active-disease', 'preventive-wellness', 'unknown'];
    const diseasePhaseValue = validDiseasePhases.includes(diseasePhase) ? diseasePhase : 'unknown';
    const validRiskScores = ['red', 'yellow', 'green'];
    const riskScoreValue = validRiskScores.includes(riskScore) ? riskScore : null;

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

    const patient = await patientRepository.create({
      phone: cleanPhone,
      language: langCode,
      firstName: firstName || null,
      lastName: lastName || null,
      mrn: mrn || null,
      diseasePhase: diseasePhaseValue,
      dischargeDate: dischargeDate ? new Date(dischargeDate) : undefined,
      baselineWeightLbs:
        baselineWeightLbs !== undefined && baselineWeightLbs !== null && baselineWeightLbs !== ''
          ? String(baselineWeightLbs)
          : undefined,
      // 4.1 / 0087: an enrollment-form baseline is clinician-entered.
      baselineWeightSource:
        baselineWeightLbs !== undefined && baselineWeightLbs !== null && baselineWeightLbs !== ''
          ? 'clinician'
          : undefined,
      riskScore: riskScoreValue,
      caseContext: caseContextString,
    });

    logger.info('Created patient from dashboard', { patientId: patient.id, phone: cleanPhone });

    // If HF profile data is provided, upsert it into structured table
    if (hfProfile && typeof hfProfile === 'object') {
      try {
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
      } catch (profileError) {
        logger.warn('Failed to create HF profile during patient creation', {
          patientId: patient.id,
          error: profileError instanceof Error ? profileError.message : 'Unknown error',
        });
      }
    }

    res.json({ patient });
  } catch (error) {
    logger.error('Error creating patient', error);
    res.status(500).json({ error: 'Failed to create patient' });
  }
});

/**
 * POST /api/patient-case
 * Upload and store patient case document with background information
 */
router.post('/patient-case', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId, caseDocument } = req.body;

    logger.info('Patient case upload request', { patientId });

    if (!patientId || !caseDocument) {
      res.status(400).json({ error: 'Missing required fields: patientId, caseDocument' });
      return;
    }

    // Find patient
    const patient = await patientRepository.findById(patientId);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    // Parse case document (simple JSON parsing for now, could add LLM extraction later)
    try {
      // Validate it's valid JSON or create a simple structure
      let parsedContext;
      try {
        parsedContext = JSON.parse(caseDocument);
      } catch {
        // If not JSON, treat as plain text and structure it
        parsedContext = {
          rawDocument: caseDocument,
          uploadedAt: new Date().toISOString(),
        };
      }

      // Store as JSON string
      const contextStr = JSON.stringify(parsedContext);
      await patientRepository.updateCaseContext(patientId, contextStr);

      logger.info('Patient case uploaded successfully', { patientId });

      res.json({
        success: true,
        message: 'Patient case document uploaded successfully',
        patientId,
      });
    } catch (error) {
      logger.error('Error parsing case document', error);
      res.status(400).json({ error: 'Invalid case document format' });
    }
  } catch (error) {
    logger.error('Error uploading patient case', error);
    res.status(500).json({ error: 'Failed to upload patient case' });
  }
});

/**
 * POST /api/patient-discharge-summary
 * Upload discharge summary file (PDF or text), extract content, and update patient case context
 */
router.post(
  '/patient-discharge-summary',
  requireAuth,
  // Security fix (enrollment scan PLAN 3.13): care-team roles only, checked
  // before multer so nothing is buffered for a refused request.
  requireClinicalStaff,
  upload.single('file'),
  async (req: Request & { file?: any }, res: Response) => {
    try {
      const { patientId } = req.body;
      const file = req.file;

      if (!patientId || !file) {
        res.status(400).json({ error: 'Missing required fields: patientId and file' });
        return;
      }

      const patient = await patientRepository.findById(patientId);
      // Org isolation (PLAN 3.13): only a patient in one of the uploader's orgs
      // (or with no org). 404, never 403: no existence leakage.
      if (!patient || !patientWritableInScope(req.orgScope?.organizationIds, patient)) {
        res.status(404).json({ error: 'Patient not found' });
        return;
      }

      const read = await parseDischargeSummaryWithSuggestions(file);
      const matches = await findScopedDischargeMatches(read.parsed, scopeOrgIds(req));

      // PAPER_FACTS (paper-facts PLAN section 3.3, item 2; on by default): the
      // patient's own number leaves every copy the chart write makes, and the
      // paper-facts pass plus its page check add `paperFacts` to what is
      // written. Switch off or any failure (loading the step included):
      // exactly the parse as read. The response keeps today's shape (no
      // paperFacts in it).
      let toApply = read.parsed;
      let suggestions = read.suggestions;
      let paperFactsStep: typeof import('../lib/paper-facts/extract') | null = null;
      try {
        const step = await import('../lib/paper-facts/extract');
        paperFactsStep = step;
        const withFacts = await step.withUploadPaperFacts(
          { parsed: read.parsed, suggestions: read.suggestions, patient },
          {
            extract: (pages) =>
              step.extractPaperFacts(pages, { chat: step.realPaperFactsChat }, { timeoutMs: step.PAPER_FACTS_UPLOAD_TIMEOUT_MS }),
          }
        );
        toApply = withFacts.parsed;
        suggestions = withFacts.suggestions;
      } catch (paperFactsError) {
        toApply = read.parsed;
        suggestions = read.suggestions;
        logger.warn('Paper facts step failed; the upload continues as before', {
          callflowEvent: 'paper_facts.upload_failed',
          patientId,
          errorName: paperFactsError instanceof Error ? paperFactsError.name : typeof paperFactsError,
        });
      }
      const { paperFacts: _paperFacts, ...parsed } = toApply;

      // ADD-G G3 gate: read once, use for both the bucket selection and the row sync.
      const edTransitionsEnabled = isFeatureEnabled('FEATURE_ED_TRANSITIONS');

      // The post-parse apply (caseContext merge, patient fields, HF profile,
      // medication rows) is shared with EHR ingest (close the loop, C3.4) so the
      // two paths can never drift: see lib/discharge-summary-apply.ts.
      await applyParsedDischargeSummary({
        patient,
        parsed: toApply,
        suggestions,
        medicationBuckets: dischargeMedicationBucketsToPersist(edTransitionsEnabled),
        syncMedicationRows: shouldSyncDischargeMedicationRows(edTransitionsEnabled),
      });
      // PAPER_FACTS: the paper medicine names go to the medicine database gather (fire-and-forget).
      try {
        paperFactsStep?.gatherPaperFactsMedicines(toApply, patient);
      } catch {
        // Never fails the upload.
      }
      // ED pilot (WS-D, FEATURE_ED_CALL_PLAN): rebuild the papers-first call plan.
      // Flag first; fire-and-forget; the runner never throws and never blocks this reply.
      if (isFeatureEnabled('FEATURE_ED_CALL_PLAN')) {
        void import('../lib/call-plan/runner')
          .then(({ requestCallPlanRebuild }) => requestCallPlanRebuild(patientId, { trigger: 'upload' }))
          .catch(() => undefined);
      }

      logger.info('Discharge summary uploaded and parsed', {
        patientId,
        contentType: file.mimetype,
        byteSize: file.size,
        hasDiagnoses: parsed.diagnoses?.length,
        hasMedications: parsed.medications?.length,
      });

      res.json({
        success: true,
        patientId,
        parsed,
        suggestions,
        matches,
      });
    } catch (error) {
      logger.error('Error processing discharge summary upload', error);
      res.status(500).json({ error: 'Failed to process discharge summary' });
    }
  }
);

/**
 * POST /api/send-proactive-checkin
 * Send a proactive check-in message from case manager to patient
 */
router.post('/send-proactive-checkin', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId, messageType } = req.body;

    logger.info('Proactive check-in request', { patientId, messageType });

    if (!patientId) {
      res.status(400).json({ error: 'Missing required field: patientId' });
      return;
    }

    // Find patient
    const patient = await patientRepository.findById(patientId);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    // Get patient name from case context if available
    let patientName = 'there';
    if (patient.caseContext) {
      try {
        const context = JSON.parse(patient.caseContext);
        patientName = context.name || context.firstName || 'there';
      } catch (e) {
        // Use default
      }
    }

    const englishIntro =
      patientName !== 'there'
        ? `Hi ${patientName}, I'm Heather, your AI care companion from Weill Cornell Medicine.`
        : CARE_COMPANION_INTRO_EN;
    const spanishIntro =
      patientName !== 'there'
        ? `Hola ${patientName}, soy Heather, su asistente de cuidado de IA del Hospital Weill Cornell Medicine.`
        : CARE_COMPANION_INTRO_ES;
    const intro = patient.language === 'es' ? spanishIntro : englishIntro;

    // Generate message based on type
    let message = '';
    switch (messageType) {
      case 'daily-checkin':
        message =
          patient.language === 'es'
            ? `${intro} ¿Cómo te sientes ahora mismo? Cuéntame si tienes falta de aire, hinchazón o un aumento rápido de peso.`
            : `${intro} How are you feeling right now? Please tell me if you have shortness of breath, swelling, or sudden weight gain.`;
        break;
      case 'weight-reminder':
        message =
          patient.language === 'es'
            ? `${intro} Pésate hoy y dime si el número cambió más de 1 kilo (2 libras).`
            : `${intro} Please weigh yourself today and tell me if the number changed by 2 or more pounds.`;
        break;
      case 'medication-reminder':
        message =
          patient.language === 'es'
            ? `${intro} ¿Tomaste tus medicamentos para el corazón hoy? Responde SI o NO.`
            : `${intro} Did you take your heart medicines today? Reply YES or NO.`;
        break;
      default:
        message =
          patient.language === 'es'
            ? `${intro} ¿Cómo te sientes ahora mismo?`
            : `${intro} How are you feeling right now?`;
    }

    // Save as outbound message
    await messageRepository.create({
      patientId,
      direction: 'outbound',
      content: message,
      channel: 'sms',
      createdAt: new Date(),
    });

    logger.info('Proactive check-in sent', { patientId, messageType });

    res.json({
      success: true,
      message: 'Proactive check-in sent',
      content: message,
      patientId,
    });
  } catch (error) {
    logger.error('Error sending proactive check-in', error);
    res.status(500).json({ error: 'Failed to send proactive check-in' });
  }
});

/**
 * GET /api/patient-conversation/:patientId
 * Get all messages and escalations for a patient
 */
router.get('/patient-conversation/:patientId', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId } = req.params;

    logger.info('Loading patient conversation', { patientId });

    const patient = await patientRepository.findById(patientId);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const messages = await messageRepository.findByPatientId(patientId);
    const escalations = await escalationRepository.findByPatientId(patientId);

    res.json({
      patient,
      messages,
      escalations,
    });
  } catch (error) {
    logger.error('Error loading patient conversation', error);
    res.status(500).json({ error: 'Failed to load patient conversation' });
  }
});

/**
 * POST /api/patient-message
 * Process patient message with LLM integration and patient context
 */
router.post('/patient-message', requireAuth, async (req: Request, res: Response) => {
  logger.info('POST /api/patient-message endpoint hit', {
    body: req.body,
    hasPatientId: !!req.body?.patientId,
    hasMessage: !!req.body?.message,
  });

  // Rate limiting to prevent runaway OpenAI spend
  const rateLimitId = req.user?.id || req.ip || 'anonymous';
  const rateCheck = checkRateLimit(`patient-message:${rateLimitId}`);
  if (!rateCheck.allowed) {
    logger.warn('Rate limit exceeded for patient-message', { userId: req.user?.id, ip: req.ip });
    res.status(429).json({
      error: 'Too many requests. Please wait before sending more messages.',
      retryAfterMs: rateCheck.resetIn,
    });
    return;
  }

  try {
    const { patientId, message } = req.body;

    logger.info('Patient message received', { patientId, messageLength: message?.length });

    if (!patientId || !message) {
      res.status(400).json({ error: 'Missing required fields: patientId, message' });
      return;
    }

    // Find patient
    const patient = await patientRepository.findById(patientId);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    // Save inbound message
    await messageRepository.create({
      patientId,
      direction: 'inbound',
      content: message,
      channel: 'sms',
      createdAt: new Date(),
    });

    // Determine the active conversation (reuse latest SMS transcript only while the window is active)
    let activeConversationId: string | undefined;
    const latestSmsTranscript = await transcriptRepository.findLatestByPatientIdAndChannel(
      patient.id,
      'sms'
    );
    if (latestSmsTranscript && isRecentSmsTranscript(latestSmsTranscript)) {
      activeConversationId = latestSmsTranscript.conversationId;
    }

    // Get or create conversation
    const { conversationId, messages, transcriptId } = await conversationManager.getConversation(
      patient.id,
      activeConversationId
    );

    // Build enhanced system prompt with patient context using HFPromptBuilder
    let currentMessages = messages;

    // Pull recent patient memories, HF profile, and medications table in parallel
    const [memoryPromptState, hfProfile, medsTableMeds] = await Promise.all([
      buildPatientMemoryAgenda(patient.id),
      fetchHfProfile(patientId),
      fetchPatientMedications(patientId),
    ]);
        const hfContext = hfProfile ? extractHfProfileContext(hfProfile) : null;

    let diseasePhase: string | undefined;
    let fullPatientContext: PatientContext | undefined;

    if (patient.caseContext) {
      try {
        const caseContext = JSON.parse(patient.caseContext);

        // Build comprehensive history from all caseContext fields
        const historyParts: string[] = [];
        if (caseContext.backgroundInfo) historyParts.push(caseContext.backgroundInfo);
        if (caseContext.socialContext) historyParts.push(`Social context: ${caseContext.socialContext}`);
        if (caseContext.familyInfo) historyParts.push(`Family: ${caseContext.familyInfo}`);
        if (caseContext.emotionalState) historyParts.push(`Emotional state: ${caseContext.emotionalState}`);
        if (caseContext.caseManagerNotes) historyParts.push(`Case manager notes: ${caseContext.caseManagerNotes}`);
        if (caseContext.diseasePhase) historyParts.push(`Disease phase: ${caseContext.diseasePhase}`);
        if (caseContext.ejectionFraction) historyParts.push(`Ejection fraction: ${caseContext.ejectionFraction}`);
        if (caseContext.keyConcerns?.length) historyParts.push(`Key concerns: ${caseContext.keyConcerns.join(', ')}`);
        if (caseContext.recentHospitalizations?.length) {
          const hospInfo = caseContext.recentHospitalizations.map((h: { date: string; reason: string }) =>
            `${h.date}: ${h.reason}`
          ).join('; ');
          historyParts.push(`Recent hospitalizations: ${hospInfo}`);
        }
        appendCaseContextHistoryFields(caseContext as Record<string, unknown>, historyParts);

        // Merge HF profile clinical data into history
        const caseContextMeds: string[] = caseContext.medications || [];
        if (hfContext?.clinicalSummary) historyParts.push(`Clinical profile:\n${hfContext.clinicalSummary}`);
        if (hfContext?.briefNarrative) historyParts.push(`Patient narrative: ${hfContext.briefNarrative}`);

        // Merge medications from all sources
        const medications = mergePatientMedications(
          patient,
          medsTableMeds,
          caseContextMeds,
          hfContext?.medications || []
        );

        // Build PatientContext for HFPromptBuilder
        fullPatientContext = {
          firstName: patient.firstName || caseContext.firstName,
          lastName: patient.lastName || caseContext.lastName,
          dateOfBirth: extractDateOfBirthFromCaseContext(caseContext as Record<string, unknown>),
          age: hfContext?.age,
          medications,
          history: historyParts.join('\n\n') || caseContext.backgroundInfo || 'No detailed history provided',
          condition: 'heart failure',
          rawDocument: JSON.stringify(caseContextForModel(caseContext), null, 2),
          patientMemoryContext: memoryPromptState.criticalContext,
          hfClinicalSummary: hfContext?.clinicalSummary,
          hfSocialDeterminants: hfContext?.socialDeterminants,
          hfDischargeInstructions: hfContext?.dischargeInstructions,
          hfBriefNarrative: hfContext?.briefNarrative,
          hfFullProfileText: hfContext?.fullProfileText,
          ...patientRowFieldsForPromptContext(patient),
        };

        diseasePhase = caseContext.diseasePhase || patient.diseasePhase;

        // Build system prompt using HFPromptBuilder
        const basePrompt = HFPromptBuilder.build({
          language: (patient.language as 'en' | 'es') || 'en',
          channel: 'web',
          diseasePhase,
          patientContext: fullPatientContext,
          includeTools: true,
        });
        const enhancedPrompt = buildSystemPromptWithEscalations(basePrompt, diseasePhase);

        logger.info('Building system prompt with patient context', {
          patientId,
          hasMedications: fullPatientContext.medications?.length || 0 > 0,
          medicationCount: fullPatientContext.medications?.length || 0,
          medications: fullPatientContext.medications,
          diseasePhase,
          historyLength: fullPatientContext.history?.length || 0,
        });

        // Always update/add system prompt with patient context
        if (currentMessages.length === 0) {
          currentMessages = conversationManager.addMessage(currentMessages, 'system', enhancedPrompt);
          logger.info('Added system prompt with patient context to new conversation', { patientId });
        } else {
          const systemMessageIndex = currentMessages.findIndex(msg => msg.role === 'system');
          if (systemMessageIndex >= 0) {
            (currentMessages[systemMessageIndex] as { role: 'system'; content: string }).content = enhancedPrompt;
            logger.info('Updated existing system prompt with patient context', { patientId });
          } else {
            currentMessages = [{ role: 'system' as const, content: enhancedPrompt }, ...currentMessages];
            logger.info('Added system prompt with patient context to existing conversation', { patientId });
          }
        }
      } catch (e) {
        logger.warn('Failed to parse patient case context', { patientId, error: (e as Error).message });
        // Fallback: use HF profile data if caseContext parsing fails
        if (currentMessages.length === 0) {
          const historyParts: string[] = [];
          if (hfContext?.clinicalSummary) historyParts.push(`Clinical profile:\n${hfContext.clinicalSummary}`);
          if (hfContext?.briefNarrative) historyParts.push(`Patient narrative: ${hfContext.briefNarrative}`);
          fullPatientContext = {
            firstName: patient.firstName || undefined,
            age: hfContext?.age,
            medications: mergePatientMedications(patient, medsTableMeds, [], hfContext?.medications || []),
            history: historyParts.join('\n\n') || 'No detailed history provided',
            condition: 'heart failure',
            patientMemoryContext: memoryPromptState.criticalContext,
            hfClinicalSummary: hfContext?.clinicalSummary,
            hfSocialDeterminants: hfContext?.socialDeterminants,
            hfDischargeInstructions: hfContext?.dischargeInstructions,
            hfBriefNarrative: hfContext?.briefNarrative,
            hfFullProfileText: hfContext?.fullProfileText,
            ...patientRowFieldsForPromptContext(patient),
          };
          const basePrompt = HFPromptBuilder.build({
            language: (patient.language as 'en' | 'es') || 'en',
            channel: 'web',
            patientContext: fullPatientContext,
            includeTools: true,
          });
          const enhancedPrompt = buildSystemPromptWithEscalations(basePrompt);
          currentMessages = conversationManager.addMessage(currentMessages, 'system', enhancedPrompt);
        }
      }
    } else {
      // No caseContext — use HF profile data if available
      if (!fullPatientContext) {
        const historyParts: string[] = [];
        if (hfContext?.clinicalSummary) historyParts.push(`Clinical profile:\n${hfContext.clinicalSummary}`);
        if (hfContext?.briefNarrative) historyParts.push(`Patient narrative: ${hfContext.briefNarrative}`);
        fullPatientContext = {
          firstName: patient.firstName || undefined,
          age: hfContext?.age,
          medications: mergePatientMedications(patient, medsTableMeds, [], hfContext?.medications || []),
          history: historyParts.join('\n\n') || 'No detailed history provided',
          condition: 'heart failure',
          patientMemoryContext: memoryPromptState.criticalContext,
          hfClinicalSummary: hfContext?.clinicalSummary,
          hfSocialDeterminants: hfContext?.socialDeterminants,
          hfDischargeInstructions: hfContext?.dischargeInstructions,
          hfBriefNarrative: hfContext?.briefNarrative,
          hfFullProfileText: hfContext?.fullProfileText,
          ...patientRowFieldsForPromptContext(patient),
        };
      }
      if (currentMessages.length === 0) {
        diseasePhase = patient.diseasePhase ?? undefined;
        const basePrompt = HFPromptBuilder.build({
          language: (patient.language as 'en' | 'es') || 'en',
          channel: 'web',
          diseasePhase,
          patientContext: fullPatientContext,
          includeTools: true,
        });
        const enhancedPrompt = buildSystemPromptWithEscalations(basePrompt);
        currentMessages = conversationManager.addMessage(currentMessages, 'system', enhancedPrompt);
      }
    }

    // Verify patient context is in messages before proceeding
    const systemMsg = currentMessages.find(msg => msg.role === 'system');
    if (systemMsg && typeof systemMsg.content === 'string') {
      const hasMedications = systemMsg.content.includes('Current Medications') &&
        (systemMsg.content.includes('Lisinopril') || systemMsg.content.includes('Metoprolol'));
      logger.info('System prompt verification', {
        patientId,
        hasSystemPrompt: !!systemMsg,
        hasMedicationsInPrompt: hasMedications,
        promptLength: systemMsg.content.length,
      });
    }

    // Add patient message
    currentMessages = conversationManager.addMessage(currentMessages, 'user', message);

    // Symptom check (FEATURE_SYMPTOM_CHECK; null = inactive): the simulator runs
    // the same pathway as texts, so test conversations show real behaviour. The
    // simulator always builds the HF prompt.
    const simCheck = await beginSmsSymptomCheck({
      patient,
      transcriptId,
      conversationKey: transcriptId ?? conversationId,
      body: message,
      builtLane: 'non_ed',
      surface: 'dashboard_sim',
    });
    const listenerCandidate = clinicalMonitoringListener.selectEscalationCandidate(simCheck ? simCheck.listenerText : message);
    let listenerEscalationId: string | null = null;
    if (listenerCandidate) {
      const created = await processEscalationToolCall(
        patient.id,
        transcriptId,
        {
          promptType: listenerCandidate.promptType,
          level: listenerCandidate.level,
          reason: listenerCandidate.reason,
          patientMessage: simCheck ? message.trim() : listenerCandidate.patientMessage,
        },
        `Clinical monitoring listener detected ${listenerCandidate.criterionId} during dashboard conversation ingestion.`
      );
      listenerEscalationId = typeof created === 'string' ? created : null;
    }
    if (simCheck) {
      await simCheck.afterListener(listenerCandidate ? { escalationId: listenerEscalationId, level: listenerCandidate.level } : null);
    }

    // Build patient context string for RAG
    let patientContextStr = '';
    if (patient.caseContext) {
      try {
        const caseContext = JSON.parse(patient.caseContext);
        // Extract key patient info for RAG context
        const contextParts: string[] = [];
        if (caseContext.diseasePhase) contextParts.push(`Disease phase: ${caseContext.diseasePhase}`);
        if (caseContext.ejectionFraction) contextParts.push(`Ejection fraction: ${caseContext.ejectionFraction}`);
        if (caseContext.medications?.length) contextParts.push(`Medications: ${caseContext.medications.join(', ')}`);
        if (caseContext.recentHospitalizations?.length) {
          const hospCount = caseContext.recentHospitalizations.length;
          const recentHosp = caseContext.recentHospitalizations[0];
          const hospInfo = recentHosp?.reason
            ? `${hospCount} recent hospitalization(s), most recent: ${recentHosp.reason}`
            : `${hospCount} recent hospitalization(s)`;
          contextParts.push(`Recent hospitalizations: ${hospInfo}`);
        }
        if (caseContext.keyConcerns?.length) contextParts.push(`Key concerns: ${caseContext.keyConcerns.join(', ')}`);
        patientContextStr = contextParts.join('. ');

        logger.info('Extracted patient context for RAG', {
          patientId,
          contextStr: patientContextStr,
          hasDiseasePhase: !!caseContext.diseasePhase,
          hasEjectionFraction: !!caseContext.ejectionFraction,
          medicationCount: caseContext.medications?.length || 0,
        });
      } catch (e) {
        logger.warn('Failed to parse patient case context for RAG', { patientId });
      }
    } else {
      logger.info('No patient caseContext available for RAG', { patientId });
    }

    // Truncate if needed
    currentMessages = conversationManager.truncateConversation(currentMessages, 20);

    // Get AI response - LLM can use query_clinical_knowledge tool if it needs clinical info
    const aiResult = await openaiClient.chat({
      feature: 'dashboard_patient_message',
      usageContext: { patientId: patient.id, transcriptId },
      // FEATURE_SYMPTOM_CHECK (dark): the policy and the open-check block, for this call only.
      messages: simCheck
        ? [...currentMessages.slice(0, -1), { role: 'system' as const, content: simCheck.systemBlock(null) ?? '' }, ...currentMessages.slice(-1)]
        : currentMessages,
      temperature: 0.7,
      maxTokens: 500,
      // FEATURE_SYMPTOM_CHECK (dark): check_symptom while the simulator's check runs; today's list otherwise.
      tools: simCheck ? [...getAllAITools(), ...simCheck.tools()] : getAllAITools(),
      toolChoice: 'auto',
    });

    logger.info('OpenAI response received', {
      finishReason: aiResult.finishReason,
      hasToolCalls: !!aiResult.toolCalls,
    });

    let aiContent: string;

    // Handle tool calls with follow-up loop so read-only retrieval tools affect the final reply
    if (aiResult.toolCalls && aiResult.toolCalls.length > 0) {
      const escalationContent =
        typeof aiResult.message.content === 'string' ? aiResult.message.content : '';
      const toolResultMap: Record<string, string> = {};
      for (const toolCall of aiResult.toolCalls) {
        let toolArgs: any;
        try {
          toolArgs = typeof toolCall.function.arguments === 'string'
            ? JSON.parse(toolCall.function.arguments)
            : toolCall.function.arguments;
        } catch (parseError) {
          if (toolCall.function.name !== 'triage_escalation') {
            throw parseError;
          }
          toolArgs = {};
        }

        if (toolCall.function.name === 'create_escalation') {
          const simCreated = await processEscalationToolCall(
            patient.id,
            transcriptId,
            toolCall.function.arguments,
            escalationContent
          );
          if (simCheck) await simCheck.noteModelEscalation(simCreated, toolArgs?.level, toolArgs?.promptType);
          toolResultMap[toolCall.id] = 'Escalation created successfully. The care team will be notified.';
        } else if (toolCall.function.name === 'triage_escalation') {
          const triageResult = await processConversationTriageToolCall({
            patientId: patient.id,
            transcriptId,
            conversationId,
            functionArgs: toolCall.function.arguments,
            aiResponse: escalationContent,
            ...(simCheck ? { symptomCheck: (i: { text: string; promptType: string }) => simCheck!.triageDelegate(i) } : {}),
          });
          toolResultMap[toolCall.id] = JSON.stringify(triageResult);
        } else if (toolCall.function.name === 'log_daily_weight') {
          await processWeightLogToolCall(
            patient.id,
            toolCall.function.arguments
          );
          toolResultMap[toolCall.id] = 'Weight logged successfully.';
        } else if (toolCall.function.name === 'log_medication_adherence') {
          await processMedicationAdherenceToolCall(
            patient.id,
            toolCall.function.arguments
          );
          toolResultMap[toolCall.id] = 'Medication adherence logged successfully.';
        } else if (toolCall.function.name === 'query_clinical_knowledge') {
          const knowledgeResult = await retrieveKnowledge(toolArgs.query, 3, patientContextStr);
          toolResultMap[toolCall.id] =
            knowledgeResult || 'No specific clinical knowledge found for this query.';
        } else if (toolCall.function.name === 'get_patient_context') {
          const resolution = await resolvePatientContextField({
            field: toolArgs.field,
            patientId: patient.id,
            cachedContext: fullPatientContext,
            channel: 'dashboard',
            includeRawCaseContextDocument: true,
          });
          toolResultMap[toolCall.id] = resolution.result;
        } else if (toolCall.function.name === 'get_patient_memory_topic') {
          const memorySummary = await getPatientMemoryTopicToolResult(
            patient.id,
            toolArgs.topic,
            toolArgs.includeHistory !== false
          );
          toolResultMap[toolCall.id] = JSON.stringify(memorySummary);
        } else if (simCheck && toolCall.function.name === CHECK_SYMPTOM_TOOL_NAME) {
          toolResultMap[toolCall.id] = JSON.stringify(await simCheck.handleTool(toolArgs));
        } else {
          toolResultMap[toolCall.id] = 'Done.';
        }

        // Update interaction checklist if active
        if (transcriptId) {
          try {
            const checklist = await interactionChecklistRepository.findByTranscriptId(transcriptId);
            if (checklist) {
              const itemKey = interactionChecklistRepository.mapToolToChecklistItem(toolCall.function.name, toolArgs);
              if (itemKey) {
                await interactionChecklistRepository.markItemComplete(checklist.id, itemKey, toolArgs, 'tool_call');
                logger.info('Updated interaction checklist from tool call', {
                  checklistId: checklist.id,
                  toolName: toolCall.function.name,
                  itemKey,
                });
              }
            }
          } catch (checklistError) {
            logger.warn('Failed to update interaction checklist', {
              transcriptId,
              toolName: toolCall.function.name,
              error: checklistError instanceof Error ? checklistError.message : 'Unknown error',
            });
          }
        }
      }

      currentMessages.push({
        role: 'assistant',
        content: aiResult.message.content ?? null,
        tool_calls: aiResult.toolCalls.map((toolCall) => ({
          id: toolCall.id,
          type: 'function' as const,
          function: {
            name: toolCall.function.name,
            arguments:
              typeof toolCall.function.arguments === 'string'
                ? toolCall.function.arguments
                : JSON.stringify(toolCall.function.arguments),
          },
        })),
      } as ChatCompletionMessageParam);

      for (const toolCall of aiResult.toolCalls) {
        currentMessages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: toolResultMap[toolCall.id] || 'Done.',
        } as ChatCompletionMessageParam);
      }

      const followUpResult = await openaiClient.chat({
        feature: 'dashboard_patient_message',
        usageContext: { patientId: patient.id, transcriptId },
        messages: currentMessages,
        temperature: 0.7,
        maxTokens: 500,
      });

      const followUpContent = followUpResult.message.content;
      aiContent =
        typeof followUpContent === 'string' && followUpContent.length > 0
          ? followUpContent
          : buildFallbackMessage(currentMessages);
    } else {
      const fallbackMessage = buildFallbackMessage(currentMessages);
      const aiContentRaw = aiResult.message.content || fallbackMessage;
      aiContent =
        typeof aiContentRaw === 'string'
          ? aiContentRaw
          : fallbackMessage;
    }

    // CHECK OVERRIDE (symptom check, active patients only): same rules as texts.
    if (simCheck) aiContent = await simCheck.override(aiContent);

    // Add AI response to conversation
    currentMessages = conversationManager.addMessage(currentMessages, 'assistant', aiContent);

    // Save conversation
    const savedTranscriptId = await conversationManager.saveConversation(
      patient.id,
      conversationId,
      currentMessages,
      transcriptId,
      req.user?.id,
      'sms'
    );
    setImmediate(() => emitTranscriptUpdated(savedTranscriptId));

    // Save outbound message
    await messageRepository.create({
      patientId,
      direction: 'outbound',
      content: aiContent,
      channel: 'sms',
      createdAt: new Date(),
    });

    logger.info('Patient message processed successfully', { patientId });

    res.json({
      success: true,
      reply: aiContent,
      response: aiContent, // Keep for backward compatibility
      patientId,
    });
  } catch (error) {
    logger.error('Error processing patient message', error);
    res.status(500).json({ error: 'Failed to process patient message' });
  }
});

/**
 * GET /api/patient-memory-summaries/:patientId
 * Fetch derived Patient Memory V2 topic states.
 */
router.get('/patient-memory-summaries/:patientId', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId } = req.params;

    const patient = await patientRepository.findById(patientId);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const summaries = await patientMemoryV2Repository.findTopicStatesByPatientId(patientId);
    res.json(summaries);
  } catch (error) {
    logger.error('Error fetching patient Memory V2 topic states', error);
    res.status(500).json({ error: 'Failed to fetch patient Memory V2 topic states' });
  }
});

/**
 * POST /api/weight-log
 * Create a new weight log entry with alert logic
 */
router.post('/weight-log', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId, weightLbs, loggedAt, source } = req.body;

    logger.info('Weight log request', { patientId, weightLbs });

    if (!patientId || !weightLbs) {
      res.status(400).json({ error: 'Missing required fields: patientId, weightLbs' });
      return;
    }

    // Find patient
    const patient = await patientRepository.findById(patientId);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    // Get previous weight log
    const previousLog = await weightLogRepository.findLatestByPatientId(patientId);

    // Calculate changes
    let changeFromBaseline = null;
    let changeFromPrevious = null;
    let alertTriggered = false;

    if (patient.baselineWeightLbs) {
      changeFromBaseline = weightLbs - parseFloat(patient.baselineWeightLbs as string);
    }

    if (previousLog) {
      changeFromPrevious = weightLbs - parseFloat(previousLog.weightLbs as string);

      // Check if alert should be triggered
      // Alert if: ≥3 lbs in 24h OR ≥5 lbs from baseline
      const hoursSincePrevious =
        (new Date(loggedAt || new Date()).getTime() - new Date(previousLog.loggedAt).getTime()) /
        (1000 * 60 * 60);

      if (changeFromPrevious >= 3 && hoursSincePrevious <= 24) {
        alertTriggered = true;
      } else if (changeFromBaseline && changeFromBaseline >= 5) {
        alertTriggered = true;
      }
    }

    // Create weight log
    const weightLog = await weightLogRepository.create({
      patientId,
      weightLbs: weightLbs.toString(),
      loggedAt: loggedAt ? new Date(loggedAt) : new Date(),
      source: source || 'patient',
      changeFromBaseline: changeFromBaseline !== null ? changeFromBaseline.toString() : null,
      changeFromPrevious: changeFromPrevious !== null ? changeFromPrevious.toString() : null,
      alertTriggered,
      createdAt: new Date(),
    });

    logger.info('Weight log created', { weightLogId: weightLog.id, alertTriggered });

    res.json({
      weightLog,
      alerts: alertTriggered
        ? [
          {
            type: 'weight_gain',
            severity: changeFromPrevious !== null && changeFromPrevious >= 5 ? 'high' : 'medium',
            message: `Weight gain of ${changeFromPrevious?.toFixed(1)} lbs detected`,
          },
        ]
        : [],
      changeFromBaseline,
      changeFromPrevious,
    });
  } catch (error) {
    logger.error('Error creating weight log', error);
    res.status(500).json({ error: 'Failed to create weight log' });
  }
});

/**
 * GET /api/weight-logs/:patientId
 * Get weight logs for a patient with trend analysis
 */
router.get('/weight-logs/:patientId', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId } = req.params;
    const { days } = req.query;

    const limit = days ? parseInt(days as string) : undefined;

    const patient = await patientRepository.findById(patientId);
    await refreshTrialPatientIfNeeded(patient);

    // Get weight logs
    const logs = await weightLogRepository.findByPatientId(patientId, limit);

    // Calculate trend
    const trend = await weightLogRepository.calculateTrend(patientId, limit || 7);

    // Get alerts
    const alerts = await weightLogRepository.findAlertsForPatient(patientId);

    res.json({
      logs,
      trend,
      alerts,
      count: logs.length,
    });
  } catch (error) {
    logger.error('Error fetching weight logs', error);
    res.status(500).json({ error: 'Failed to fetch weight logs' });
  }
});

/**
 * GET /api/weight-analysis/:patientId
 * Get detailed weekly weight analysis for a patient
 * Includes trend detection and threshold analysis
 */
router.get('/weight-analysis/:patientId', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId } = req.params;
    const days = req.query.days ? parseInt(req.query.days as string, 10) : 7;

    logger.info('Weight analysis request', { patientId, days });

    // Get detailed weekly analysis
    const analysis = await weightLogRepository.analyzeWeightGainOverPeriod(patientId, days);

    // Get trend direction
    const trend = await weightLogRepository.calculateTrend(patientId, days);
    const triage = classifyWeightTrendFromReadings(
      analysis.logs.map((log) => ({
        weightLbs: Number(log.weightLbs),
        loggedAt: log.loggedAt,
      }))
    );

    res.json({
      ...analysis,
      // Back-compatible fields retained for existing consumers. They now come
      // from the shared Daniels policy instead of storage-layer inference.
      exceedsThreshold: triage.zone === 'yellow',
      thresholdLbs: triage.thresholdLbs,
      triageZone: triage.zone,
      matchedWindowHours: triage.windowHours,
      trend,
      patientId,
    });
  } catch (error) {
    logger.error('Error analyzing weight', error);
    res.status(500).json({ error: 'Failed to analyze weight data' });
  }
});

/**
 * GET /api/medications/:patientId
 * Get all medications for a patient
 */
router.get('/medications/:patientId', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId } = req.params;
    const { activeOnly } = req.query;

    // 3.3 (2026-08-20): the dedupe no longer runs on every page load — a READ
    // must not delete rows. It runs where duplicates are actually created (the
    // discharge medication sync), with directive-bearing rows protected.

    const medications = await medicationRepository.findByPatientId(
      patientId,
      activeOnly === 'true'
    );

    const adherenceRate = await medicationRepository.calculatePatientAdherenceRate(patientId);

    res.json({
      medications,
      adherenceRate,
      count: medications.length,
    });
  } catch (error) {
    logger.error('Error fetching medications', error);
    res.status(500).json({ error: 'Failed to fetch medications' });
  }
});

/**
 * POST /api/medications
 * Create a new medication for a patient
 */
router.post('/medications', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId, medicationName, dosage, frequency, prescribedDate, dischargeDirective } = req.body;

    if (!patientId || !medicationName) {
      res.status(400).json({ error: 'Missing required fields: patientId, medicationName' });
      return;
    }
    // Nov 6, 2026 (profile "Add medicine"): optional, so "new from this visit"
    // marks it the way the discharge reader does and Heather goes over it.
    if (
      dischargeDirective !== undefined &&
      dischargeDirective !== null &&
      !['start', 'continue', 'change', 'stop'].includes(dischargeDirective)
    ) {
      res.status(400).json({ error: 'dischargeDirective must be one of: start, continue, change, stop' });
      return;
    }
    // Org isolation, as on the other patient writes: 404, never 403.
    const patient = await patientRepository.findById(patientId);
    if (!patient || !patientWritableInScope(req.orgScope?.organizationIds, patient)) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const medication = await medicationRepository.create({
      patientId,
      medicationName,
      dosage,
      frequency,
      prescribedDate: prescribedDate || undefined,
      ...(dischargeDirective ? { dischargeDirective } : {}),
      isActive: true,
      missedDosesCount: 0,
      adherenceRate: '100.00',
      createdAt: new Date(),
    });

    logger.info('Medication created', { medicationId: medication.id });

    res.json(medication);
  } catch (error) {
    logger.error('Error creating medication', error);
    res.status(500).json({ error: 'Failed to create medication' });
  }
});

/**
 * PATCH /api/medications/:id/log-adherence
 * Log medication adherence (taken or missed)
 */
router.patch('/medications/:id/log-adherence', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { taken, timestamp } = req.body;

    if (typeof taken !== 'boolean') {
      res.status(400).json({ error: 'Missing required field: taken (boolean)' });
      return;
    }

    const medication = await medicationRepository.logAdherence(
      id,
      taken,
      timestamp ? new Date(timestamp) : new Date()
    );

    logger.info('Medication adherence logged', { medicationId: id, taken });

    res.json(medication);
  } catch (error) {
    logger.error('Error logging medication adherence', error);
    res.status(500).json({ error: 'Failed to log medication adherence' });
  }
});

/**
 * PATCH /api/medications/:id
 * Edit a medication (CC-8). Editable fields: medicationName, dosage,
 * frequency, isActive — anything else is rejected with 400. Every field
 * change appends a medication_changes audit row atomically with the update.
 * Soft delete is a dedicated endpoint: DELETE /api/medications/:id
 * (equivalent to PATCH { isActive: false }).
 */
router.patch('/medications/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const outcome = await applyMedicationEdit(
      medicationRepository,
      id,
      req.body,
      req.user?.id || 'dashboard'
    );

    if (!outcome.ok) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    logger.info('Medication updated', {
      medicationId: id,
      changedFields: outcome.auditedChanges.map((c) => c.changeType),
      userId: req.user?.id,
    });

    // Doc 11 PR-4 (dark behind FEATURE_PROTOCOL_EVENT_INSERTS): a GDMT
    // regimen change books a +7d safety call. Fire-and-forget.
    if (outcome.medication && outcome.auditedChanges.length > 0) {
      void maybeScheduleMedChangeSafetyCall({
        patientId: outcome.medication.patientId,
        medicationName: outcome.medication.medicationName,
        medicationClass: outcome.medication.medicationClass,
        changeTypes: outcome.auditedChanges.map((c) => c.changeType),
      });
    }

    res.json({ medication: outcome.medication, changes: outcome.auditedChanges.length });
  } catch (error) {
    logger.error('Error updating medication', error);
    res.status(500).json({ error: 'Failed to update medication' });
  }
});

/**
 * DELETE /api/medications/:id
 * Discontinue (soft-delete) a medication: sets isActive=false and appends a
 * 'removed' audit row. The row is kept for history; activeOnly queries — and
 * therefore the next call's medication context — no longer include it.
 */
router.delete('/medications/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const outcome = await discontinueMedication(
      medicationRepository,
      id,
      req.user?.id || 'dashboard'
    );

    if (!outcome.ok) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    logger.info('Medication discontinued', { medicationId: id, userId: req.user?.id });

    // Doc 11 PR-4: stopping a GDMT med is a regimen change too.
    if (outcome.medication) {
      void maybeScheduleMedChangeSafetyCall({
        patientId: outcome.medication.patientId,
        medicationName: outcome.medication.medicationName,
        medicationClass: outcome.medication.medicationClass,
        changeTypes: ['removed'],
      });
    }

    res.json({ medication: outcome.medication });
  } catch (error) {
    logger.error('Error discontinuing medication', error);
    res.status(500).json({ error: 'Failed to discontinue medication' });
  }
});

/**
 * GET /api/pending-items/:patientId
 * Get pending items for a patient
 */
router.get('/pending-items/:patientId', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId } = req.params;

    const items = await pendingItemRepository.findByPatientId(patientId);
    const counts = await pendingItemRepository.getStatusCounts(patientId);

    // Update overdue statuses
    await pendingItemRepository.updateOverdueStatuses(patientId);

    res.json({
      items,
      counts,
    });
  } catch (error) {
    logger.error('Error fetching pending items', error);
    res.status(500).json({ error: 'Failed to fetch pending items' });
  }
});

/**
 * POST /api/pending-items
 * Create a new pending item
 */
router.post('/pending-items', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId, itemType, description, dueDate } = req.body;

    if (!patientId || !itemType || !description) {
      res.status(400).json({
        error: 'Missing required fields: patientId, itemType, description',
      });
      return;
    }

    const item = await pendingItemRepository.create({
      patientId,
      itemType,
      description,
      dueDate: dueDate || undefined,
      status: 'pending',
      createdAt: new Date(),
    });

    logger.info('Pending item created', { itemId: item.id });

    res.json(item);
  } catch (error) {
    logger.error('Error creating pending item', error);
    res.status(500).json({ error: 'Failed to create pending item' });
  }
});

/**
 * PATCH /api/pending-items/:id/complete
 * Mark a pending item as completed
 */
/**
 * POST /api/pending-items/:id/approve-medication (2026-08-21)
 * The ✓ on an 'add_medication' approval item: adds the patient-reported
 * medication to the list (the ONE human-approved create path — voice tools
 * never create med rows, per 3.3) and completes the item.
 */
router.post(
  '/pending-items/:id/approve-medication',
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const item = await pendingItemRepository.findById(id);
      if (!item) {
        res.status(404).json({ error: 'Pending item not found' });
        return;
      }
      if (item.itemType !== 'add_medication') {
        res.status(400).json({ error: 'Not a medication approval item' });
        return;
      }
      if (item.status !== 'pending') {
        res.status(409).json({ error: `Item already ${item.status}`, item });
        return;
      }

      const medicationName = extractReportedMedicationName(item.description ?? '');
      if (!medicationName) {
        res.status(422).json({ error: 'Could not read the medication name from this item' });
        return;
      }

      // Dedup against the current list by the same brand→generic key the
      // voice tool resolves with — approving "Lasix" when furosemide exists
      // must not create a second row.
      const existingMeds = await medicationRepository.findByPatientId(item.patientId, false);
      const key = medicationResolutionKey(medicationName);
      const alreadyOnFile = existingMeds.find(
        (row) => medicationResolutionKey(row.medicationName) === key
      );

      let medication = alreadyOnFile ?? null;
      if (!medication) {
        medication = await medicationRepository.create({
          patientId: item.patientId,
          medicationName,
          isActive: true,
          createdAt: new Date(),
        });
      } else if (!medication.isActive) {
        medication = await medicationRepository.update(medication.id, { isActive: true });
      }

      const completed = await pendingItemRepository.markCompleted(id, req.user?.id ?? 'dashboard');

      logger.info('Approved patient-reported medication onto the list', {
        callflowEvent: 'medication.add_approval.approved',
        pendingItemId: id,
        patientId: item.patientId,
        medicationName,
        medicationId: medication.id,
        alreadyOnFile: Boolean(alreadyOnFile),
      });

      res.json({ item: completed, medication, alreadyOnFile: Boolean(alreadyOnFile) });
    } catch (error) {
      logger.error('Error approving medication pending item', error);
      res.status(500).json({ error: 'Failed to approve medication' });
    }
  }
);

router.patch('/pending-items/:id/complete', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const item = await pendingItemRepository.markCompleted(id);

    logger.info('Pending item marked complete', { itemId: id });

    res.json(item);
  } catch (error) {
    logger.error('Error completing pending item', error);
    res.status(500).json({ error: 'Failed to complete pending item' });
  }
});

/**
 * GET /api/escalations/poll
 * Poll for new escalations (for real-time notifications)
 */
router.get('/escalations/poll', requireAuth, resolveOrgScope, async (req: Request, res: Response) => {
  try {
    const { since } = req.query;
    const organizationIds = scopeOrgIds(req); // org isolation (undefined = unscoped legacy)

    let escalations;
    if (since) {
      // Get escalations created after the timestamp
      const sinceDate = new Date(since as string);
      const allEscalations = await escalationRepository.findAll({ organizationIds });
      escalations = allEscalations.filter((e) => new Date(e.createdAt) > sinceDate && isClinicalEscalation(e.promptType));
    } else {
      // Get all unreviewed escalations
      const allUnreviewed = await escalationRepository.findAll({ status: 'unreviewed', organizationIds });
      escalations = allUnreviewed.filter((e) => isClinicalEscalation(e.promptType));
    }

    // Enrich with patient data
    const patientsById = await findPatientsByRecordIds(escalations);
    const enriched = escalations.map((escalation) => {
      const patient = patientsById.get(escalation.patientId);
      return {
        ...escalation,
        patient: patient ? buildEscalationPatientPayload(patient) : null,
      };
    });

    res.json(enriched);
  } catch (error) {
    logger.error('Error polling escalations', error);
    res.status(500).json({ error: 'Failed to poll escalations' });
  }
});

/**
 * GET /api/dashboard/notifications/poll
 * Poll for escalations and scheduling events (HTTP fallback for dashboard WS).
 */
router.get('/dashboard/notifications/poll', requireAuth, resolveOrgScope, async (req: Request, res: Response) => {
  try {
    const { since } = req.query;
    const sinceDate = since ? new Date(since as string) : null;
    const organizationIds = scopeOrgIds(req); // org isolation (undefined = unscoped legacy)

    let escalations;
    let scheduling: Awaited<ReturnType<typeof scheduledAppointmentRepository.findCreatedSince>> = [];

    if (sinceDate && !Number.isNaN(sinceDate.getTime())) {
      const allEscalations = await escalationRepository.findAll({ organizationIds });
      escalations = allEscalations.filter((e) => new Date(e.createdAt) > sinceDate && isClinicalEscalation(e.promptType));
      scheduling = await scheduledAppointmentRepository.findCreatedSince(sinceDate);
    } else {
      const allUnreviewed = await escalationRepository.findAll({ status: 'unreviewed', organizationIds });
      escalations = allUnreviewed.filter((e) => isClinicalEscalation(e.promptType));
    }

    const patientIds = new Set<string>();
    for (const record of [...escalations, ...scheduling]) {
      patientIds.add(record.patientId);
    }
    const patientsById = await patientRepository.findByIds([...patientIds]);

    // Org isolation for the scheduling feed too: findCreatedSince is not
    // org-aware, so drop records whose patient is outside the user's scope.
    if (organizationIds) {
      const visible = (patientId: string) =>
        patientVisibleInScope(req, patientsById.get(patientId) ?? null);
      scheduling = scheduling.filter((s) => visible(s.patientId));
    }

    const enrichPatient = (patientId: string) => {
      const patient = patientsById.get(patientId);
      return patient ? buildEscalationPatientPayload(patient) : null;
    };

    res.json({
      escalations: escalations.map((escalation) => ({
        ...escalation,
        patient: enrichPatient(escalation.patientId),
      })),
      memories: [],
      scheduling: scheduling.map((appointment) => ({
        ...appointment,
        patient: enrichPatient(appointment.patientId),
      })),
      // CC-11: reviewer comment pings (in-memory recents; WS fallback only).
      reviews: getRecentReviewCommentNotifications(sinceDate),
      cadenceOrchestrator: getRecentCadenceOrchestratorNotifications(sinceDate),
    });
  } catch (error) {
    logger.error('Error polling dashboard notifications', error);
    res.status(500).json({ error: 'Failed to poll dashboard notifications' });
  }
});

/**
 * Serve React SPA for all dashboard routes
 * The React app handles routing on the client side
 */
// Only serve the SPA when this router is mounted at /dashboard, not /api
const serveReactApp = (req: Request, res: Response, next: NextFunction) => {
  // When mounted at /api we should fall through to API handlers defined later
  if (req.baseUrl === '/api') {
    return next();
  }
  const indexPath = path.resolve(process.cwd(), 'apps/dashboard/dist/index.html');
  res.sendFile(indexPath);
};

router.get('/', serveReactApp);
router.get('/patients', serveReactApp);
router.get('/analytics', serveReactApp);
router.get('/patient/:id', serveReactApp);
router.get('/patient-app', serveReactApp);

/**
 * GET /api/escalations
 * Get all escalations with optional filtering
 */
router.get('/escalations', requireAuth, resolveOrgScope, async (req: Request, res: Response) => {
  try {
    const { status, level, patientId } = req.query;

    const filters: any = {};
    if (status) filters.status = status as string;
    if (level) filters.level = level as string;
    if (patientId) filters.patientId = patientId as string;
    // Org isolation: scoped users only see their orgs' escalations.
    const organizationIds = scopeOrgIds(req);
    if (organizationIds) filters.organizationIds = organizationIds;

    // Add timeout to prevent hanging - increased for Neon cold starts
    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('Database query timeout')), 30000);
    });

    let escalations = (await Promise.race([
      escalationRepository.findAll(filters),
      timeoutPromise,
    ])) as any[];

    if (req.query.includeAll !== 'true') {
      escalations = escalations.filter((e) => isClinicalEscalation(e.promptType));
    }

    // Batch lookup patients to avoid N+1 queries
    const patientIds = [...new Set(escalations.map(e => e.patientId))];
    const patientsMap = await patientRepository.findByIds(patientIds);

    // Enrich with patient data
    const enriched = escalations.map((escalation) => {
      const patient = patientsMap.get(escalation.patientId);
      return {
        ...escalation,
        // The dashboard "What happened" card renders the patient's verbatim words
        // from `messageContext`; the DB column is `patientMessage`. Map it so the
        // clinician sees exactly what the patient said, not just the summary line.
        messageContext: escalation.patientMessage ?? null,
        patient: patient ? buildEscalationPatientPayload(patient) : null,
      };
    });

    res.json(enriched);
  } catch (error) {
    logger.error('Error fetching escalations', error);
    const errorMessage = error instanceof Error ? error.message : 'Failed to fetch escalations';
    res.status(500).json({
      error: 'Failed to fetch escalations',
      message: errorMessage,
      hint: errorMessage.includes('timeout')
        ? 'Database connection issue. Please check if the database is running.'
        : undefined,
    });
  }
});

/**
 * GET /api/escalations/:id
 * Get single escalation by ID
 */
router.get('/escalations/:id', requireAuth, resolveOrgScope, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const escalation = await escalationRepository.findById(id);

    if (!escalation) {
      res.status(404).json({ error: 'Escalation not found' });
      return;
    }

    const patient = await patientRepository.findById(escalation.patientId);

    // Org isolation: an escalation for an out-of-scope patient 404s (not 403)
    // so cross-org probing can't confirm the id exists.
    if (!patientVisibleInScope(req, patient)) {
      res.status(404).json({ error: 'Escalation not found' });
      return;
    }

    // CC-4: surface the originating call SID (via the linked transcript) so the
    // alert detail can render a copyable call ID chip. Null for SMS/web alerts.
    const linkedCallRecord = escalation.transcriptId
      ? await callRecordRepository.findByTranscriptId(escalation.transcriptId).catch(() => undefined)
      : undefined;

    // Disposition routing (flag on): the org's active care map so the card can
    // render accept/override choices. Flag off → field absent, payload unchanged.
    let careMap: Array<{ id: string; settingType: string; label: string }> | undefined;
    if (isDispositionRoutingEnabled() && patient?.organizationId) {
      const active = await careSettingRepository
        .listByOrganization(patient.organizationId, { activeOnly: true })
        .catch(() => []);
      careMap = active.map((s) => ({
        id: s.id,
        settingType: s.settingType,
        label: s.label || CARE_SETTING_TYPE_LABELS[s.settingType],
      }));
    }

    // Nov 25, 2026: the triage decision behind this alert, when one answered on
    // the same conversation (the card's "why"). Never fails the page.
    const decisionBasis = escalation.transcriptId
      ? pickAlertDecisionBasis(
          escalation,
          await triageDecisionRepository.listForTranscript(escalation.transcriptId).catch(() => [])
        )
      : null;

    res.json({
      ...escalation,
      // Surface the patient's verbatim words in the "What happened" card.
      messageContext: escalation.patientMessage ?? null,
      callSid: linkedCallRecord?.twilioCallSid ?? null,
      ...(decisionBasis ? { decisionBasis } : {}),
      patient: patient ? buildEscalationPatientPayload(patient) : null,
      ...(careMap ? { careMap } : {}),
    });
  } catch (error) {
    logger.error('Error fetching escalation', error);
    res.status(500).json({ error: 'Failed to fetch escalation' });
  }
});

/**
 * PATCH /api/escalations/:id/review
 * Mark escalation as reviewed
 */
router.patch('/escalations/:id/review', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { notes } = req.body;

    logger.info('Marking escalation as reviewed', { id, hasNotes: !!notes });

    const escalation = await escalationRepository.markAsReviewed(id, notes, req.user?.id);
    res.json(escalation);
  } catch (error) {
    logger.error('Error marking escalation as reviewed', error);
    res.status(500).json({ error: 'Failed to update escalation' });
  }
});

/**
 * POST /api/escalations/:id/cm-feedback
 * Add Case Manager feedback and effectiveness rating for escalation
 */
router.post('/escalations/:id/cm-feedback', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { feedback, promptEffectivenessRating } = req.body;

    logger.info('Adding CM feedback to escalation', { id, rating: promptEffectivenessRating });

    if (!feedback) {
      res.status(400).json({ error: 'Missing required field: feedback' });
      return;
    }

    if (
      promptEffectivenessRating &&
      (promptEffectivenessRating < 1 || promptEffectivenessRating > 5)
    ) {
      res.status(400).json({ error: 'promptEffectivenessRating must be between 1 and 5' });
      return;
    }

    // Update escalation with CM feedback
    const escalation = await escalationRepository.findById(id);
    if (!escalation) {
      res.status(404).json({ error: 'Escalation not found' });
      return;
    }

    // Note: escalationRepository doesn't have an update method, so we'll need to add one
    // For now, we'll use the generic approach
    const updatedEscalation = await escalationRepository.markAsReviewed(id, feedback, req.user?.id);

    logger.info('CM feedback added', { escalationId: id });

    res.json({
      success: true,
      escalation: updatedEscalation,
    });
  } catch (error) {
    logger.error('Error adding CM feedback', error);
    res.status(500).json({ error: 'Failed to add CM feedback' });
  }
});

/**
 * PATCH /api/escalations/:id/status
 * Update escalation status
 */
router.patch('/escalations/:id/status', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    logger.info('Updating escalation status', { id, status });

    if (!status || !['unreviewed', 'reviewed', 'resolved'].includes(status)) {
      res.status(400).json({ error: 'Invalid status. Must be: unreviewed, reviewed, or resolved' });
      return;
    }

    const escalation = await escalationRepository.findById(id);
    if (!escalation) {
      res.status(404).json({ error: 'Escalation not found' });
      return;
    }

    // Update the status based on the requested status
    let updatedEscalation;
    if (status === 'reviewed') {
      updatedEscalation = await escalationRepository.markAsReviewed(id, undefined, req.user?.id);
    } else if (status === 'resolved') {
      updatedEscalation = await escalationRepository.markAsResolved(id, undefined, req.user?.id);
      // Resolving the escalation resolves its linked clinical concern, so the
      // voice memory agenda stops raising it as a PRIOR concern. Non-blocking.
      if (escalation.concernId) {
        try {
          await clinicalConcernRepository.resolveByEscalationId({
            concernId: escalation.concernId,
            escalationId: id,
            createdBy: req.user?.id || 'dashboard',
          });
        } catch (concernError) {
          logger.error('Failed to resolve linked clinical concern (non-blocking)', concernError, {
            escalationId: id,
            concernId: escalation.concernId,
          });
        }
      }
    } else {
      // For 'unreviewed', we need to update the status directly
      updatedEscalation = await escalationRepository.updateStatus(id, status);
    }

    res.json(updatedEscalation);
  } catch (error) {
    logger.error('Error updating escalation status', error);
    res.status(500).json({ error: 'Failed to update escalation status' });
  }
});

/**
 * PATCH /api/escalations/:id/level
 * Update escalation level
 */
router.patch('/escalations/:id/level', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { level } = req.body;

    logger.info('Updating escalation level', { id, level });

    if (!level || !['moderate', 'urgent', 'emergency'].includes(level)) {
      res.status(400).json({ error: 'Invalid level. Must be: moderate, urgent, or emergency' });
      return;
    }

    const escalation = await escalationRepository.findById(id);
    if (!escalation) {
      res.status(404).json({ error: 'Escalation not found' });
      return;
    }

    const { escalation: updatedEscalation, escalatedToEmergency } =
      await escalationRepository.updateLevel(id, level);

    // Emergency-override fix: a moderate/urgent escalation upgraded to emergency
    // must re-page the on-call RN — previously the original (lower-level) page
    // was the only notification ever sent.
    if (escalatedToEmergency) {
      try {
        const patient = await patientRepository.findById(updatedEscalation.patientId);
        if (patient?.phone) {
          const { notifyEscalationContacts } = await import(
            '../../../../packages/triage/src/escalation-notify'
          );
          await notifyEscalationContacts({
            patientId: updatedEscalation.patientId,
            patientName:
              [patient.firstName, patient.lastName].filter(Boolean).join(' ') || 'Patient',
            patientPhone: patient.phone,
            level: 'emergency',
            reason: `LEVEL UPGRADED TO EMERGENCY — ${updatedEscalation.reason}`,
          });
          logger.info('Re-paged on-call RN after emergency upgrade', { id });
        }
      } catch (pageErr) {
        // Never fail the level update if paging fails — log loudly instead.
        logger.error('Failed to re-page on emergency upgrade', pageErr);
      }
    }

    res.json(updatedEscalation);
  } catch (error) {
    logger.error('Error updating escalation level', error);
    res.status(500).json({ error: 'Failed to update escalation level' });
  }
});

/**
 * PATCH /api/escalations/:id/precision
 * RN escalation-precision label (clinically warranted or false positive).
 * This single action labels the pilot precision metric + stamps acknowledgment.
 */
router.patch('/escalations/:id/precision', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { clinicallyWarranted } = req.body;
    if (typeof clinicallyWarranted !== 'boolean') {
      res.status(400).json({ error: 'clinicallyWarranted (boolean) is required' });
      return;
    }
    const escalation = await escalationRepository.setPrecisionLabel(
      id,
      clinicallyWarranted,
      req.user?.id
    );
    res.json(escalation);
  } catch (error) {
    logger.error('Error labeling escalation precision', error);
    res.status(500).json({ error: 'Failed to label escalation precision' });
  }
});

/**
 * PATCH /api/escalations/:id/disposition
 * One-tap disposition confirm (Laura's units, Wave 4). Handler lives in
 * lib/escalation-disposition.ts so it can be unit-tested with fake req/res.
 */
router.patch('/escalations/:id/disposition', requireAuth, resolveOrgScope, confirmEscalationDispositionHandler);

/**
 * PATCH /api/escalations/:id/verify
 * Care team records what happened at the arranged destination (Wave 5).
 */
router.patch('/escalations/:id/verify', requireAuth, resolveOrgScope, verifyEscalationOutcomeHandler);

/**
 * PATCH /api/patients/:id/profile
 * Update patient profile (firstName, lastName)
 * IMPORTANT: More specific routes must come BEFORE general /patients/:id route
 */
router.patch('/patients/:id/profile', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { firstName, lastName } = req.body;

    logger.info('Updating patient profile', { id, firstName, lastName });

    const patient = await patientRepository.updateProfile(id, { firstName, lastName });

    res.json({ patient });
  } catch (error) {
    logger.error('Error updating patient profile', error);
    res.status(500).json({ error: 'Failed to update patient profile' });
  }
});

/**
 * PATCH /api/patients/:id
 * Update patient demographic fields (name, language, discharge date, context, phone).
 * Can accept full caseContext string from frontend.
 */
router.patch('/patients/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      firstName,
      lastName,
      language,
      dischargeDate,
      diagnosis,
      dob,
      phone,
      caseContext,
      status,
      // Optional HF profile payload from dashboard
      hfProfile,
    } = req.body;

    const patient = await patientRepository.findById(id);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    // Handle caseContext - either use provided JSON string or merge individual fields
    let finalCaseContext: Record<string, any> = {};

    // Start with existing caseContext
    if (patient.caseContext) {
      try {
        finalCaseContext = JSON.parse(patient.caseContext);
      } catch (e) {
        logger.warn('Failed to parse existing caseContext, resetting', { id, error: (e as Error).message });
        finalCaseContext = {};
      }
    }

    // If full caseContext is provided, parse and merge it
    if (caseContext) {
      try {
        const providedContext = typeof caseContext === 'string' ? JSON.parse(caseContext) : caseContext;
        finalCaseContext = { ...finalCaseContext, ...providedContext };
      } catch (e) {
        logger.warn('Failed to parse provided caseContext', { id, error: (e as Error).message });
      }
    }

    // Also handle individual legacy fields if provided
    if (diagnosis !== undefined) finalCaseContext.diagnosis = diagnosis;
    if (dob !== undefined) finalCaseContext.dob = dob;

    const updatePayload: Record<string, any> = {
      firstName,
      lastName,
      language: language === 'es' ? 'es' : language === 'en' ? 'en' : undefined,
      dischargeDate: dischargeDate ? new Date(dischargeDate) : dischargeDate === null ? null : undefined,
      caseContext: Object.keys(finalCaseContext).length > 0 ? JSON.stringify(finalCaseContext) : null,
      status: status !== undefined ? status : undefined,
    };

    // Handle phone update if provided
    if (phone !== undefined) {
      const cleanPhone = normalizePhoneNumber(String(phone));
      if (cleanPhone !== patient.phone) {
        updatePayload.phone = cleanPhone;
      }
    }

    const updated = await patientRepository.updatePatient(id, updatePayload);

    // Optionally update HF profile if dashboard sends structured data
    if (hfProfile && typeof hfProfile === 'object') {
      try {
        await hfPatientProfileRepository.upsertForPatient(id, hfProfile);
      } catch (profileError) {
        logger.warn('Failed to update HF profile from dashboard', {
          patientId: id,
          error: profileError instanceof Error ? profileError.message : 'Unknown error',
        });
      }
    }

    // Trigger protocol assignment if status changed to one of the defined statuses
    if (status && status !== 'Not Assigned' && status !== patient.status) {
      const statusToPreset: Record<string, string> = {
        'Post Discharge Follow-up': '48h',
        'Schedule a Visit': '2week',
        'Medication Reconciliation': '1month',
      };

      const presetKey = statusToPreset[status];
      if (presetKey) {
        try {
          // Check if patient already has an active protocol of this type
          const activeProtocols = await patientProtocolRepository.findActiveByPatientId(id);
          let hasSameActive = false;
          for (const ap of activeProtocols) {
            const template = await protocolTemplateRepository.findById(ap.templateId);
            if (template?.presetKey === presetKey) {
              hasSameActive = true;
              break;
            }
          }

          if (!hasSameActive) {
            const templates = await protocolTemplateRepository.findPresets();
            const template = templates.find((t) => t.presetKey === presetKey);

            if (template) {
              const fullTemplate = await protocolTemplateRepository.findWithTouchpoints(template.id);
              if (fullTemplate) {
                const startDate = updated.dischargeDate || new Date();
                const patientProtocol = await patientProtocolRepository.create({
                  patientId: id,
                  templateId: template.id,
                  startDate,
                  status: 'active',
                  language: updated.language || 'en',
                  assignedBy: req.user?.id,
                });

                await patientProtocolRepository.scheduleTemplateTouchpoints(
                  patientProtocol.id,
                  startDate,
                  fullTemplate.template,
                  fullTemplate.touchpoints
                );

                logger.info('Auto-assigned protocol based on status change', {
                  patientId: id,
                  status,
                  presetKey,
                  protocolId: patientProtocol.id,
                });

                // Also trigger immediate execution for Day 0 touchpoints if any
                try {
                  const { executeProtocolSequence } = await import('../../../../packages/scheduler/src/protocol-executor');
                  await executeProtocolSequence(patientProtocol.id);
                } catch (execError) {
                  logger.error('Error in immediate execution for auto-assigned protocol', execError);
                }
              }
            }
          }
        } catch (assignError) {
          logger.error('Failed to auto-assign protocol on status change', {
            patientId: id,
            status,
            error: (assignError as Error).message,
          });
        }
      }
    }

    res.json({ patient: updated });
  } catch (error) {
    // The patients_phone_unique constraint was dropped (migrations 0020 / 0023)
    // so multiple patients can share a phone number; there's no longer a
    // duplicate-phone failure mode to special-case here.
    logger.error('Error updating patient', error);
    res.status(500).json({ error: 'Failed to update patient' });
  }
});

/**
 * PATCH /api/patients/:id/phone
 * Update patient phone number with audit trail
 */
router.patch('/patients/:id/phone', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { phone, changedBy, reason } = req.body;

    if (!phone || !changedBy) {
      res.status(400).json({ error: 'phone and changedBy are required' });
      return;
    }

    logger.info('Updating patient phone', { id, phone, changedBy });

    const cleanPhone = normalizePhoneNumber(phone);
    const result = await patientRepository.updatePhone(id, cleanPhone, changedBy, reason);

    res.json({
      patient: result.patient,
      audit: {
        oldPhone: result.audit.oldPhone,
        newPhone: result.audit.newPhone,
        timestamp: result.audit.changedAt,
        changedBy: result.audit.changedBy,
        reason: result.audit.reason,
      },
    });
  } catch (error) {
    logger.error('Error updating patient phone', error);
    res.status(500).json({ error: 'Failed to update patient phone' });
  }
});

/**
 * GET /api/patients/:id/phone-history
 * Get phone number change history for a patient
 */
router.get('/patients/:id/phone-history', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const history = await phoneChangeRepository.findByPatientId(id);

    res.json({
      history: history.map(h => ({
        oldPhone: h.oldPhone,
        newPhone: h.newPhone,
        changedBy: h.changedBy,
        changedAt: h.changedAt,
        reason: h.reason,
      })),
    });
  } catch (error) {
    logger.error('Error fetching phone history', error);
    res.status(500).json({ error: 'Failed to fetch phone history' });
  }
});

/**
 * POST /api/patients/trial/refresh
 * Create or refresh a demo patient with no synthetic weight history. Optional clearHistory.
 * Body: { patientId?, firstName?, lastName?, phone?, clearHistory? }
 * Defaults to John Smith when no patientId or phone is provided.
 */
router.post('/patients/trial/refresh', requireAuth, async (req: Request, res: Response) => {
  // Pilot P0-9: demo/seed surfaces are disabled in study posture — trial-patient
  // refresh must never run against the study database.
  if (isPilotMode()) {
    res.status(403).json({ error: 'Disabled in pilot mode' });
    return;
  }
  try {
    const clearHistory = req.body?.clearHistory === true;
    const patientId = req.body?.patientId ? String(req.body.patientId) : undefined;
    const phoneRaw = req.body?.phone != null && String(req.body.phone).trim() !== ''
      ? String(req.body.phone)
      : undefined;
    const firstNameRaw = req.body?.firstName != null ? String(req.body.firstName) : undefined;
    const lastNameRaw = req.body?.lastName != null ? String(req.body.lastName) : undefined;

    let result;

    if (patientId) {
      const existing = await patientRepository.findById(patientId);
      if (!existing) {
        res.status(404).json({ error: 'Patient not found' });
        return;
      }
      result = await ensureDemoPatient({
        patientId,
        firstName: firstNameRaw?.trim() || existing.firstName || 'Demo',
        lastName: lastNameRaw?.trim() || existing.lastName || 'Patient',
        phone: phoneRaw ? normalizeTrialPhone(phoneRaw) : existing.phone,
        clearHistory,
      });
    } else if (phoneRaw) {
      if (!isValidTrialPhone(normalizeTrialPhone(phoneRaw))) {
        res.status(400).json({
          error: 'Invalid phone number format',
          message: 'Use digits with optional + prefix (e.g. +19995550301)',
        });
        return;
      }
      result = await ensureDemoPatient({
        firstName: firstNameRaw?.trim() || 'Demo',
        lastName: lastNameRaw?.trim() || 'Patient',
        phone: normalizeTrialPhone(phoneRaw),
        clearHistory,
      });
    } else {
      result = await ensureTrialPatientJohnSmith({ clearHistory });
    }

    res.json({
      patient: result.patient,
      created: result.created,
      historyCleared: result.historyCleared,
      weightLoggedAt: result.weightLoggedAt?.toISOString() ?? null,
      weightLbs: result.patient.baselineWeightLbs,
    });
  } catch (error) {
    logger.error('Error refreshing trial patient', error);
    const message = error instanceof Error ? error.message : 'Failed to refresh trial patient';
    const status =
      message.includes('Invalid phone') ||
      message.includes('not marked') ||
      message.includes('already uses')
        ? 400
        : 500;
    res.status(status).json({ error: message });
  }
});

/**
 * POST /api/patients/:id/trial/reset-history
 * Retired: trial/demo patient history is now immutable across profile refreshes.
 */
router.post('/patients/:id/trial/reset-history', requireAuth, async (_req: Request, res: Response) => {
  res.status(410).json({
    error: 'Trial history reset retired',
    message: 'Changing a test patient profile or phone number never clears history. Use the explicit Developer Tools clear-history control only when intended.',
  });
});

/**
 * POST /api/patients/:id/initiate-call
 * Initiate AI-driven outbound call to patient
 */
router.post('/patients/:id/initiate-call', requireAuth, requireCareTeamOrDeveloper, async (req: Request, res: Response) => {
  // Security review 2026-11-16: any signed-in user could call any patient.
  const target = await patientRepository.findById(req.params.id);
  if (target && !patientVisibleInScope(req, target)) {
    res.status(404).json({ error: 'Patient not found' });
    return;
  }
  req.body = {
    ...(req.body && typeof req.body === 'object' ? req.body : {}),
    patientId: req.params.id,
    initiatedBy:
      typeof req.body?.initiatedBy === 'string' && req.body.initiatedBy.trim()
        ? req.body.initiatedBy.trim()
        : req.user?.name?.trim() || req.user?.email?.trim() || 'dashboard',
  };
  await handleOutboundCallRequest(req, res);
});

/**
 * POST /api/patients/:id/send-message
 * Send direct SMS message to patient from dashboard
 */
router.post('/patients/:id/send-message', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { message, sentBy } = req.body;

    if (!message || !sentBy) {
      res.status(400).json({ error: 'message and sentBy are required' });
      return;
    }

    if (!smsClient) {
      res.status(500).json({ error: 'SMS client not initialized' });
      return;
    }

    const patient = await patientRepository.findById(id);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    logger.info('Sending message from dashboard', { patientId: id, sentBy });

    const manualGuard = await assertAutomatedContactAllowed({
      patientId: patient.id,
      organizationId: patient.organizationId,
      to: normalizePhoneNumber(patient.phone),
    });
    if (!manualGuard.allowed) {
      logger.warn('Dashboard message blocked by the contact policy', {
        patientId: id,
        reason: manualGuard.reason,
      });
      const refusal = contactRefusalResponse(manualGuard.reason);
      res.status(refusal.status).json(refusal.body);
      return;
    }

    // Send SMS
    const result = await smsClient.sendSMS({
      to: normalizePhoneNumber(patient.phone),
      body: message,
    });

    // Save message to database
    await messageRepository.create({
      patientId: id,
      content: message,
      direction: 'outbound',
      channel: 'sms',
      twilioSid: result.sid,
      createdAt: new Date(),
    });

    res.json({
      messageSid: result.sid,
      status: 'sent',
    });
  } catch (error) {
    logger.error('Error sending message', error);
    res.status(500).json({ error: 'Failed to send message' });
  }
});

/**
 * GET /api/call-records/:callSid/status
 * Get call status by Call SID
 */
router.get('/call-records/:callSid/status', requireAuth, async (req: Request, res: Response) => {
  try {
    const { callSid } = req.params;

    const callRecord = await callRecordRepository.findByCallSid(callSid);
    if (!callRecord) {
      res.status(404).json({ error: 'Call record not found' });
      return;
    }

    res.json({
      status: callRecord.callStatus,
      duration: callRecord.duration,
      escalationsCount: callRecord.escalationsTriggered,
      transcriptId: callRecord.transcriptId,
      createdAt: callRecord.createdAt,
      completedAt: callRecord.completedAt,
    });
  } catch (error) {
    logger.error('Error fetching call status', error);
    res.status(500).json({ error: 'Failed to fetch call status' });
  }
});

/**
 * GET /api/patients/:id/call-recordings
 * Get mp3 call recordings for a patient (stored in Vercel Blob).
 */
router.get('/patients/:id/call-recordings', requireAuth, requireRecordingAccess, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const recordings = await callRecordingRepository.findByPatientId(id);

    res.json({
      recordings: recordings.map((recording) => ({
        id: recording.id,
        callSid: recording.callSid,
        sessionId: recording.sessionId,
        status: recording.status,
        url: null,
        playbackPath: recording.status === 'stored' && recording.blobUrl
          ? `/api/call-recordings/${recording.id}/playback`
          : null,
        durationSec: recording.durationSec,
        sizeBytes: recording.sizeBytes,
        channels: recording.channels,
        createdAt: recording.createdAt,
        updatedAt: recording.updatedAt,
      })),
    });
  } catch (error) {
    logger.error('Error fetching call recordings', error);
    res.status(500).json({ error: 'Failed to fetch call recordings' });
  }
});

/**
 * Shared body of the playback + download proxies. Same auth, same org-scope
 * check, same byte resolution, same audit row — the only differences are the
 * `Content-Disposition` header and the audit's `access_kind`. The blob URL
 * never reaches the browser, and each successful byte request is attributed
 * to the authenticated user.
 */
export async function serveCallRecordingAudio(
  req: Request,
  res: Response,
  mode: 'play' | 'download',
  opts?: {
    /**
     * Clinical Studio only (CS5): the studio playback route has already
     * verified the recording belongs to a clinical_review_calls session
     * (test-org data by construction), and reviewers carry no org scope, so
     * the patient-visibility check would wrongly 404 them. Never pass this
     * from any route that has not done its own ownership check.
     */
    bypassPatientScope?: boolean;
  }
): Promise<void> {
  try {
    const recording = await callRecordingRepository.findById(req.params.id);
    if (!recording || recording.status !== 'stored' || !recording.blobUrl) {
      res.status(404).json({ error: 'Recording not available' });
      return;
    }
    if (!recording.patientId) {
      res.status(404).json({ error: 'Recording not found' });
      return;
    }
    if (!opts?.bypassPatientScope) {
      const patient = await patientRepository.findById(recording.patientId);
      if (!patient || !patientVisibleInScope(req, patient)) {
        res.status(404).json({ error: 'Recording not found' });
        return;
      }
    }

    // Every locator ever written: local file, private blob (Nov 17, 2026, the
    // default), Twilio-held recording (the private-upload fallback), and
    // legacy public blob URLs until scripts/migrate-public-audio-to-private.ts
    // moves them.
    const stored = await readStoredAudio(recording.blobUrl, {
      localPrefix: 'local-recording:',
      localDir: path.join(process.cwd(), 'tmp', 'recordings'),
      defaultContentType: 'audio/mpeg',
    });
    if (!stored) {
      res.status(502).json({ error: 'Recording storage unavailable' });
      return;
    }
    const bytes = stored.bytes;
    const contentType = stored.contentType;

    await callRecordingPlaybackAuditRepository.record({
      recordingId: recording.id,
      userId: req.user!.id,
      patientId: recording.patientId,
      ipAddress: req.ip || null,
      userAgent: req.get('user-agent') || null,
      accessedAt: new Date(),
      // Playback leaves access_kind to the DB default ('play') so it keeps
      // working even before migration 0081 has applied; only downloads set it.
      ...(mode === 'download' ? { accessKind: 'download' } : {}),
    });

    res.status(200);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('Cache-Control', 'private, no-store');
    if (mode === 'download') {
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${callRecordingDownloadFilename(recording)}"`
      );
    }
    res.send(bytes);
  } catch (error) {
    logger.error('Error proxying call recording', error, { recordingId: req.params.id, mode });
    if (!res.headersSent) {
      res.status(500).json({ error: mode === 'download' ? 'Failed to download recording' : 'Failed to play recording' });
    }
  }
}

/**
 * GET /api/call-recordings/:id/playback
 * Authenticated audio proxy for the in-page player.
 */
router.get('/call-recordings/:id/playback', requireAuth, requireRecordingAccess, (req: Request, res: Response) =>
  serveCallRecordingAudio(req, res, 'play')
);

/**
 * GET /api/call-recordings/:id/download
 * Same proxy, served as an attachment and audited as a download (0081). The
 * dashboard's "Download mp3" control fetches this with the bearer token and
 * saves the blob under `callRecordingDownloadFilename`.
 */
router.get('/call-recordings/:id/download', requireAuth, requireRecordingAccess, (req: Request, res: Response) =>
  serveCallRecordingAudio(req, res, 'download')
);

/**
 * GET /api/patients/:id/call-history
 * Get call history for a patient
 */
router.get('/patients/:id/call-history', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const [callRecords, streamingSessions] = await Promise.all([
      callRecordRepository.findByPatientId(id),
      streamingSessionRepository.findByPatientId(id, 100),
    ]);
    const calls = buildPatientCallHistory(callRecords, streamingSessions);

    res.json({
      calls: calls.map(call => ({
        callSid: call.callSid,
        sessionId: call.sessionId,
        status: call.status,
        duration: call.duration,
        initiatedBy: call.initiatedBy,
        direction: call.direction,
        createdAt: call.createdAt,
        completedAt: call.completedAt,
        escalationsTriggered: call.escalationsTriggered,
        transcriptId: call.transcriptId,
        endReason: call.endReason,
        endDetail: call.endDetail,
      })),
    });
  } catch (error) {
    logger.error('Error fetching call history', error);
    res.status(500).json({ error: 'Failed to fetch call history' });
  }
});

/**
 * GET /api/patients/:id
 * Get patient details with messages and escalations
 * IMPORTANT: This general route must come AFTER all specific /patients/:id/* routes
 */
router.get('/patients/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const patient = await patientRepository.findById(id);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const messages = await messageRepository.findByPatientId(id);
    const escalations = await escalationRepository.findByPatientId(id);
    const transcripts = await transcriptRepository.findByPatientId(id);
    const aiInteractions = await aiInteractionRepository.findByPatientId(id);

    // Load optional HF profile for dashboard detail view
    const hfProfile = await hfPatientProfileRepository.findByPatientId(id);

    res.json({
      patient,
      messages,
      escalations,
      transcripts,
      aiInteractions,
      hfProfile: hfProfile || null,
    });
  } catch (error) {
    logger.error('Error fetching patient details', error);
    res.status(500).json({ error: 'Failed to fetch patient' });
  }
});

/**
 * GET /api/analytics
 * Get analytics and statistics
 */
router.get('/analytics', requireAuth, async (_req: Request, res: Response) => {
  try {
    // Helper to wrap queries with timeout and fallback
    const withTimeout = async <T>(promise: Promise<T>, fallback: T, timeoutMs = 25000): Promise<T> => {
      const timeoutPromise = new Promise<T>((_, reject) => {
        setTimeout(() => reject(new Error('Query timeout')), timeoutMs);
      });
      try {
        return await Promise.race([promise, timeoutPromise]);
      } catch (error) {
        logger.warn('Analytics query timed out or failed, using fallback', { error: (error as Error).message });
        return fallback;
      }
    };

    const [patients, escalations, allMessages, callStats, streamingDurations] = await Promise.all([
      withTimeout(patientRepository.findAll(), []),
      withTimeout(escalationRepository.findAll(), []),
      withTimeout(messageRepository.findRecent(10000), []),
      withTimeout(callRecordRepository.getAggregateStats(), { totalCalls: 0, completedCalls: 0, totalDurationSec: 0 }),
      withTimeout(streamingSessionRepository.getAggregateDurations(), { totalSeconds: 0, activeSeconds: 0 }),
    ]);

    // Calculate escalations by level
    const escalationsByLevel = {
      emergency: escalations.filter((e) => e.level === 'emergency').length,
      urgent: escalations.filter((e) => e.level === 'urgent').length,
      moderate: escalations.filter((e) => e.level === 'moderate').length,
    };

    // Calculate escalations by status
    const escalationsByStatus = {
      unreviewed: escalations.filter((e) => e.status === 'unreviewed').length,
      reviewed: escalations.filter((e) => e.status === 'reviewed').length,
      resolved: escalations.filter((e) => e.status === 'resolved').length,
    };

    // Calculate messages by direction
    const messagesByDirection = {
      inbound: allMessages.filter((m) => m.direction === 'inbound').length,
      outbound: allMessages.filter((m) => m.direction === 'outbound').length,
    };

    const totalVoiceMinutes = Math.round(
      ((callStats.totalDurationSec || 0) + (streamingDurations.totalSeconds || 0)) / 60
    );
    const totalOutboundMessages = messagesByDirection.outbound;
    const escalationsNeedingReview = escalationsByStatus.unreviewed;

    const analytics = {
      totalPatients: patients.length,
      totalMessages: allMessages.length,
      totalEscalations: escalations.length,
      escalationsByLevel,
      escalationsByStatus,
      messagesByDirection,
      averageResponseTime: 0, // TODO: Calculate from message timestamps
      recentActivity: [], // TODO: Group by date
      timestamp: new Date().toISOString(),
      totalVoiceMinutes,
      totalOutboundMessages,
      escalationsNeedingReview,
    };

    res.json(analytics);
  } catch (error) {
    logger.error('Error fetching analytics', error);
    res.status(500).json({ error: 'Failed to fetch analytics' });
  }
});

/**
 * GET /api/reports/escalations
 * Export escalations as JSON
 */
router.get('/reports/escalations', requireAuth, async (req: Request, res: Response) => {
  try {
    const { startDate, endDate } = req.query;
    logger.info('Exporting escalations', { startDate, endDate });

    const escalations = await escalationRepository.findAll();

    // Filter by date if provided
    let filtered = escalations;
    if (startDate) {
      filtered = filtered.filter((e) => new Date(e.createdAt) >= new Date(startDate as string));
    }
    if (endDate) {
      filtered = filtered.filter((e) => new Date(e.createdAt) <= new Date(endDate as string));
    }

    // Enrich with patient data
    const patientsById = await findPatientsByRecordIds(filtered);
    const enriched = filtered.map((escalation) => {
      const patient = patientsById.get(escalation.patientId);
      return {
        ...escalation,
        patientPhone: patient?.phone,
        patientLanguage: patient?.language,
      };
    });

    res.json({
      count: enriched.length,
      startDate: startDate || null,
      endDate: endDate || null,
      exportedAt: new Date().toISOString(),
      escalations: enriched,
    });
  } catch (error) {
    logger.error('Error exporting escalations', error);
    res.status(500).json({ error: 'Failed to export escalations' });
  }
});

/**
 * GET /api/reports/conversations
 * Export conversations as JSON
 */
router.get('/reports/conversations', requireAuth, async (req: Request, res: Response) => {
  try {
    const { patientId } = req.query;

    if (!patientId) {
      res.status(400).json({ error: 'patientId query parameter required' });
      return;
    }

    const messages = await messageRepository.findByPatientId(patientId as string);
    const transcripts = await transcriptRepository.findByPatientId(patientId as string);

    res.json({
      patientId,
      messageCount: messages.length,
      transcriptCount: transcripts.length,
      exportedAt: new Date().toISOString(),
      messages,
      transcripts,
    });
  } catch (error) {
    logger.error('Error exporting conversations', error);
    res.status(500).json({ error: 'Failed to export conversations' });
  }
});

/**
 * POST /api/patients/:id/messages/start
 * Start autonomous AI messaging
 */
router.post('/patients/:id/messages/start', requireAuth, async (req: Request, res: Response) => {
  const { id } = req.params;

  try {
    // Get patient information
    const patient = await patientRepository.findById(id);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    if (!isValidE164(patient.phone)) {
      logger.warn('Invalid patient phone for autonomous messaging', {
        patientId: id,
        phone: patient.phone,
      });
      res.status(400).json({
        error: 'Invalid patient phone number. Please use E.164 format (e.g., +15551234567).',
      });
      return;
    }

    const patientPhone = normalizePhoneNumber(patient.phone);

    // Generate session ID
    const sessionId = `session-${Date.now()}-${Math.random()}`;

    logger.info('Starting autonomous message session', {
      patientId: id,
      sessionId,
      phone: patient.phone,
      language: patient.language
    });

    // Compose language-appropriate initial message
    const patientName = patient.firstName || 'there';
    const englishIntro =
      patientName !== 'there'
        ? `Hi ${patientName}, I'm Heather, your AI care companion from Weill Cornell Medicine.`
        : CARE_COMPANION_INTRO_EN;
    const spanishIntro =
      patientName !== 'there'
        ? `Hola ${patientName}, soy Heather, su asistente de cuidado de IA del Hospital Weill Cornell Medicine.`
        : CARE_COMPANION_INTRO_ES;
    const initialMessage = patient.language === 'es'
      ? `${spanishIntro} ¿Cómo te sientes ahora mismo? Comparte cualquier síntoma importante.`
      : `${englishIntro} How are you feeling right now? Please share any symptoms or concerns you noticed today.`;

    // Send initial message via Twilio
    if (!smsClient) {
      throw new Error('SMS client not initialized');
    }

    const outreachGuard = await assertAutomatedContactAllowed({
      patientId: patient.id,
      organizationId: patient.organizationId,
      to: patientPhone,
    });
    if (!outreachGuard.allowed) {
      logger.warn('Autonomous outreach blocked by the contact policy', {
        patientId: id,
        reason: outreachGuard.reason,
      });
      const refusal = contactRefusalResponse(outreachGuard.reason);
      res.status(refusal.status).json(refusal.body);
      return;
    }

    await smsClient.sendSMS({
      to: patientPhone,
      body: initialMessage,
    });

    // Log the outbound message
    await messageRepository.create({
      patientId: id,
      direction: 'outbound',
      content: initialMessage,
      channel: 'sms',
      createdAt: new Date(),
    });

    logger.info('Autonomous outreach message sent', {
      patientId: id,
      sessionId,
      messageLength: initialMessage.length
    });

    res.json({
      sessionId,
      message: 'Autonomous outreach started successfully',
      initialMessage
    });
  } catch (error) {
    logger.error('Error starting autonomous message session', error);
    res.status(500).json({
      error: 'Failed to start autonomous message session',
      details: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

/**
 * GET /api/patients/:id/transcript
 * Get paginated message transcript (stub)
 */
router.get('/patients/:id/transcript', requireAuth, async (req: Request, res: Response) => {
  const { id } = req.params;
  const page = parseInt(req.query.page as string) || 1;

  try {
    // For now, return the same as getMessages
    const allMessages = await messageRepository.findByPatientId(id, 1000);
    const total = allMessages.length;
    const perPage = 50;
    const start = (page - 1) * perPage;
    const paginated = allMessages.slice(start, start + perPage);

    res.json({ messages: paginated, total });
  } catch (error) {
    logger.error('Error fetching transcript', error);
    res.status(500).json({ error: 'Failed to fetch transcript' });
  }
});

/**
 * GET /api/users/:userId/transcripts
 * Get all transcripts created by a specific user
 */
router.get('/users/:userId/transcripts', requireAuth, async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const { patientId } = req.query;

    // Users can only view their own transcripts (unless admin)
    if (req.user?.id !== userId && req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    let transcripts;
    if (patientId) {
      transcripts = await transcriptRepository.findByPatientIdAndUserId(patientId as string, userId);
    } else {
      transcripts = await transcriptRepository.findByUserId(userId);
    }

    res.json({ transcripts });
  } catch (error) {
    logger.error('Error fetching user transcripts', error);
    res.status(500).json({ error: 'Failed to fetch transcripts' });
  }
});

/**
 * PATCH /api/transcripts/:id
 * Update transcript messages (for playground edits)
 */
router.patch('/transcripts/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { messages } = req.body;

    if (!messages || !Array.isArray(messages)) {
      res.status(400).json({ error: 'Invalid messages format' });
      return;
    }

    // Verify transcript exists and user has access
    const transcript = await transcriptRepository.findById(id);
    if (!transcript) {
      res.status(404).json({ error: 'Transcript not found' });
      return;
    }

    // Users can only edit their own transcripts (unless admin)
    if (transcript.createdByUserId !== req.user?.id && req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    // Update transcript
    await transcriptRepository.update(id, messages);
    setImmediate(() => emitTranscriptUpdated(id));

    logger.info('Transcript updated', {
      transcriptId: id,
      userId: req.user?.id,
      messageCount: messages.length
    });

    res.json({ success: true });
  } catch (error) {
    logger.error('Error updating transcript', error);
    res.status(500).json({ error: 'Failed to update transcript' });
  }
});

/**
 * GET /api/users/:userId/call-records
 * Get all call records initiated by a specific user
 */
router.get('/users/:userId/call-records', requireAuth, async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;

    // Users can only view their own call records (unless admin)
    if (req.user?.id !== userId && req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    const callRecords = await callRecordRepository.findByUserId(userId);

    res.json({ callRecords });
  } catch (error) {
    logger.error('Error fetching user call records', error);
    res.status(500).json({ error: 'Failed to fetch call records' });
  }
});

/**
 * GET /api/users/:userId/activity
 * Get comprehensive activity summary for a user (transcripts, calls, escalations reviewed)
 */
router.get('/users/:userId/activity', requireAuth, async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;

    // Users can only view their own activity (unless admin)
    if (req.user?.id !== userId && req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    const [transcripts, callRecords, reviewedEscalations] = await Promise.all([
      transcriptRepository.findByUserId(userId),
      callRecordRepository.findByUserId(userId),
      escalationRepository.findAll({ reviewedByUserId: userId }),
    ]);

    res.json({
      transcripts: {
        count: transcripts.length,
        items: transcripts,
      },
      callRecords: {
        count: callRecords.length,
        items: callRecords,
      },
      escalationsReviewed: {
        count: reviewedEscalations.length,
        items: reviewedEscalations,
      },
    });
  } catch (error) {
    logger.error('Error fetching user activity', error);
    res.status(500).json({ error: 'Failed to fetch user activity' });
  }
});

/**
 * GET /api/patients/:id/logs
 * Get paginated system logs (stub)
 */
router.get('/patients/:id/logs', requireAuth, async (_req: Request, res: Response) => {
  // TODO: Implement actual system logs from database
  // For now, return empty array
  const logs: any[] = [];

  res.json({ logs, total: 0 });
});

/**
 * GET /api/patients/:id/care-notes
 * Get all care management notes for a patient
 */
router.get('/patients/:id/care-notes', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const patient = await patientRepository.findById(id);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const careNotes = await aiInteractionRepository.findCareNotesByPatientId(id);

    res.json({
      careNotes,
      count: careNotes.length,
    });
  } catch (error) {
    logger.error('Error fetching care notes', error);
    res.status(500).json({ error: 'Failed to fetch care notes' });
  }
});

/**
 * POST /api/patients/:id/generate-care-note
 * Manually generate a care management note from the most recent transcript
 */
router.post('/patients/:id/generate-care-note', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { transcriptId } = req.body;

    const patient = await patientRepository.findById(id);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    // Get the specified transcript or the most recent one
    let transcript;
    if (transcriptId) {
      transcript = await transcriptRepository.findById(transcriptId);
      if (!transcript || transcript.patientId !== id) {
        res.status(404).json({ error: 'Transcript not found' });
        return;
      }
    } else {
      const transcripts = await transcriptRepository.findByPatientId(id);
      if (transcripts.length === 0) {
        res.status(404).json({ error: 'No transcripts found for patient' });
        return;
      }
      transcript = transcripts[0]; // Most recent
    }

    // Check if there are actual conversation messages
    const hasConversation = Array.isArray(transcript.messages) &&
      transcript.messages.some((m: { role: string }) => m.role === 'user' || m.role === 'assistant');

    if (!hasConversation) {
      res.status(400).json({ error: 'Transcript has no conversation messages' });
      return;
    }

    logger.info('Generating care management note manually', {
      patientId: id,
      transcriptId: transcript.id,
      requestedBy: req.user?.id,
    });

    const note = await generateCareManagementNote({
      patient,
      transcript,
      channel: 'sms', // Default to SMS for manual generation
      outcome: 'completed',
      startedAt: transcript.startedAt || new Date(),
      endedAt: transcript.updatedAt || new Date(),
      careManagerName: 'AI Care Companion',
    });

    const interaction = await aiInteractionRepository.create({
      patientId: id,
      interactionType: 'care_mgmt_followup',
      channel: 'sms',
      status: 'completed',
      summary: note,
      clinicalFlags: null,
      sentiment: null,
      startedAt: transcript.startedAt || new Date(),
      endedAt: transcript.updatedAt || new Date(),
    });

    logger.info('Care management note generated manually', {
      patientId: id,
      interactionId: interaction.id,
    });

    void enqueuePatientMemoryV2({ adminNoteId: interaction.id }).catch((memoryError) => {
      logger.warn('Failed to enqueue Patient Memory V2 for generated care note', {
        patientId: id,
        interactionId: interaction.id,
        error: memoryError instanceof Error ? memoryError.message : String(memoryError),
      });
    });

    res.json({
      success: true,
      interaction,
    });
  } catch (error) {
    logger.error('Error generating care note', error);
    res.status(500).json({ error: 'Failed to generate care note' });
  }
});

import { motivationProfileRepository } from '../../../../packages/storage/src/repositories/motivation-profile-repository';

/**
 * GET /api/patients/:id/motivation-profile
 * Get motivation profile for a patient
 */
router.get('/patients/:id/motivation-profile', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const profile = await motivationProfileRepository.findOrCreate(id);
    res.json(profile);
  } catch (error) {
    logger.error('Error fetching motivation profile', error);
    res.status(500).json({ error: 'Failed to fetch motivation profile' });
  }
});

/**
 * PATCH /api/patients/:id/motivation-profile
 * Update motivation profile for a patient
 */
router.patch('/patients/:id/motivation-profile', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const updates = req.body;

    // Ensure we don't update the ID or patientId
    delete updates.id;
    delete updates.patientId;

    const existingProfile = await motivationProfileRepository.findByPatientId(id);
    if (!existingProfile) {
      res.status(404).json({ error: 'Profile not found' });
      return;
    }

    const updatedProfile = await motivationProfileRepository.update(existingProfile.id, updates);
    res.json(updatedProfile);
  } catch (error) {
    logger.error('Error updating motivation profile', error);
    res.status(500).json({ error: 'Failed to update motivation profile' });
  }
});

/**
 * POST /api/patients/:id/motivation-session/start
 * Start a new motivation intake session via SMS
 */
router.post('/patients/:id/motivation-session/start', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const patient = await patientRepository.findById(id);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    // Checked BEFORE anything is written: a refused session must not leave the
    // profile 'in_progress' (the patient's next texts would go to the coach)
    // or an opening message in the thread that never went out.
    const motivationGuard = await assertAutomatedContactAllowed({
      patientId: patient.id,
      organizationId: patient.organizationId,
      to: patient.phone,
    });
    if (!motivationGuard.allowed) {
      logger.warn('Motivation session SMS blocked by the contact policy', {
        patientId: id,
        reason: motivationGuard.reason,
      });
      const refusal = contactRefusalResponse(motivationGuard.reason);
      res.status(refusal.status).json(refusal.body);
      return;
    }

    // Update profile status to in_progress
    const profile = await motivationProfileRepository.findOrCreate(id);
    await motivationProfileRepository.update(profile.id, { status: 'in_progress' });

    // Send initial SMS
    const message = "Hi! I'm your MedComm Coach. I'd love to chat for a few minutes about what motivates you and your health goals. Is now a good time?";

    await messageRepository.create({
      patientId: id,
      direction: 'outbound',
      content: message,
      channel: 'sms',
      createdAt: new Date(),
    });

    await smsClient.sendSMS({
      to: patient.phone,
      body: message,
    });

    res.json({ success: true, message: 'Motivation session started' });
  } catch (error) {
    logger.error('Error starting motivation session', error);
    res.status(500).json({ error: 'Failed to start motivation session' });
  }
});

// =============================================================================
// SCHEDULED APPOINTMENTS (AI-Detected Scheduling)
// =============================================================================

/**
 * GET /api/scheduled-appointments
 * Get all scheduled appointments with optional filtering
 */
router.get('/scheduled-appointments', requireAuth, async (req: Request, res: Response) => {
  try {
    const { status, patientId, source, fromDate, toDate } = req.query;

    const filters: {
      status?: ScheduledAppointmentStatus;
      patientId?: string;
      source?: AppointmentSource;
      fromDate?: Date;
      toDate?: Date;
    } = {};

    if (status) filters.status = status as ScheduledAppointmentStatus;
    if (patientId) filters.patientId = patientId as string;
    if (source) filters.source = source as AppointmentSource;
    if (fromDate) filters.fromDate = new Date(fromDate as string);
    if (toDate) filters.toDate = new Date(toDate as string);

    const appointments = await scheduledAppointmentRepository.findAll(filters);
    const patientsById = await findPatientsByRecordIds(appointments);

    // Enrich with patient names
    const enriched = appointments.map((appt) => {
      const patient = patientsById.get(appt.patientId);
      return {
        ...appt,
        patient: patient ? buildPatientNamePayload(patient) : null,
      };
    });

    res.json({ appointments: enriched, count: enriched.length });
  } catch (error) {
    logger.error('Error fetching scheduled appointments', error);
    res.status(500).json({ error: 'Failed to fetch scheduled appointments' });
  }
});

/**
 * GET /api/scheduled-appointments/pending
 * Get all pending approval appointments
 */
router.get('/scheduled-appointments/pending', requireAuth, async (_req: Request, res: Response) => {
  try {
    const appointments = await scheduledAppointmentRepository.findPendingApproval();
    res.json({ appointments, count: appointments.length });
  } catch (error) {
    logger.error('Error fetching pending appointments', error);
    res.status(500).json({ error: 'Failed to fetch pending appointments' });
  }
});

/**
 * GET /api/scheduled-appointments/upcoming
 * Get upcoming approved/confirmed appointments
 */
router.get('/scheduled-appointments/upcoming', requireAuth, async (req: Request, res: Response) => {
  try {
    const days = parseInt(req.query.days as string) || 14;
    const appointments = await scheduledAppointmentRepository.findUpcoming(days);
    res.json({ appointments, count: appointments.length });
  } catch (error) {
    logger.error('Error fetching upcoming appointments', error);
    res.status(500).json({ error: 'Failed to fetch upcoming appointments' });
  }
});

/**
 * GET /api/scheduled-appointments/statistics
 * Get scheduling statistics
 */
router.get('/scheduled-appointments/statistics', requireAuth, async (_req: Request, res: Response) => {
  try {
    const statistics = await scheduledAppointmentRepository.getStatistics();
    res.json(statistics);
  } catch (error) {
    logger.error('Error fetching scheduling statistics', error);
    res.status(500).json({ error: 'Failed to fetch scheduling statistics' });
  }
});

/**
 * GET /api/scheduled-appointments/:id
 * Get a single scheduled appointment by ID
 */
router.get('/scheduled-appointments/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const appointment = await scheduledAppointmentRepository.findByIdWithPatient(id);

    if (!appointment) {
      res.status(404).json({ error: 'Scheduled appointment not found' });
      return;
    }

    res.json(appointment);
  } catch (error) {
    logger.error('Error fetching scheduled appointment', error);
    res.status(500).json({ error: 'Failed to fetch scheduled appointment' });
  }
});

/**
 * POST /api/scheduled-appointments
 * Manually create a scheduled appointment (by Case Manager)
 */
router.post('/scheduled-appointments', requireAuth, async (req: Request, res: Response) => {
  try {
    const {
      patientId,
      appointmentType,
      suggestedDate,
      suggestedTime,
      provider,
      location,
      reason,
      priority,
    } = req.body;

    if (!patientId || !appointmentType || !reason) {
      res.status(400).json({ error: 'patientId, appointmentType, and reason are required' });
      return;
    }

    // Verify patient exists
    const patient = await patientRepository.findById(patientId);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const appointment = await scheduledAppointmentRepository.create({
      patientId,
      appointmentType,
      suggestedDate: suggestedDate ? new Date(suggestedDate) : null,
      suggestedTime: suggestedTime || null,
      provider: provider || null,
      location: location || null,
      reason,
      patientConfirmed: false,
      status: 'approved', // Manually created appointments are auto-approved
      source: 'cm_scheduled',
      priority: priority || 'normal',
      reviewedAt: new Date(),
      reviewedBy: req.user?.id,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    logger.info('Scheduled appointment created manually', {
      appointmentId: appointment.id,
      patientId,
      createdBy: req.user?.id,
    });

    res.status(201).json(appointment);
  } catch (error) {
    logger.error('Error creating scheduled appointment', error);
    res.status(500).json({ error: 'Failed to create scheduled appointment' });
  }
});

/**
 * PATCH /api/scheduled-appointments/:id
 * Update a scheduled appointment
 */
router.patch('/scheduled-appointments/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const updates = req.body;

    // Don't allow updating these fields directly
    delete updates.id;
    delete updates.patientId;
    delete updates.transcriptId;
    delete updates.createdAt;

    const existing = await scheduledAppointmentRepository.findById(id);
    if (!existing) {
      res.status(404).json({ error: 'Scheduled appointment not found' });
      return;
    }

    const updated = await scheduledAppointmentRepository.update(id, updates);
    res.json(updated);
  } catch (error) {
    logger.error('Error updating scheduled appointment', error);
    res.status(500).json({ error: 'Failed to update scheduled appointment' });
  }
});

/**
 * PATCH /api/scheduled-appointments/:id/approve
 * Approve a pending scheduled appointment
 */
router.patch('/scheduled-appointments/:id/approve', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { confirmedDate, notes } = req.body;

    if (!confirmedDate) {
      res.status(400).json({ error: 'confirmedDate is required' });
      return;
    }

    const existing = await scheduledAppointmentRepository.findById(id);
    if (!existing) {
      res.status(404).json({ error: 'Scheduled appointment not found' });
      return;
    }

    if (existing.status !== 'pending_approval') {
      res.status(400).json({ error: 'Can only approve pending appointments' });
      return;
    }

    const approved = await scheduledAppointmentRepository.approve(
      id,
      new Date(confirmedDate),
      notes,
      req.user?.id
    );

    logger.info('Scheduled appointment approved', {
      appointmentId: id,
      approvedBy: req.user?.id,
      confirmedDate,
    });

    res.json(approved);
  } catch (error) {
    logger.error('Error approving scheduled appointment', error);
    res.status(500).json({ error: 'Failed to approve scheduled appointment' });
  }
});

/**
 * PATCH /api/scheduled-appointments/:id/reject
 * Reject a pending scheduled appointment
 */
router.patch('/scheduled-appointments/:id/reject', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    if (!reason) {
      res.status(400).json({ error: 'reason is required' });
      return;
    }

    const existing = await scheduledAppointmentRepository.findById(id);
    if (!existing) {
      res.status(404).json({ error: 'Scheduled appointment not found' });
      return;
    }

    if (existing.status !== 'pending_approval') {
      res.status(400).json({ error: 'Can only reject pending appointments' });
      return;
    }

    const rejected = await scheduledAppointmentRepository.reject(id, reason, req.user?.id);

    logger.info('Scheduled appointment rejected', {
      appointmentId: id,
      rejectedBy: req.user?.id,
      reason,
    });

    res.json(rejected);
  } catch (error) {
    logger.error('Error rejecting scheduled appointment', error);
    res.status(500).json({ error: 'Failed to reject scheduled appointment' });
  }
});

/**
 * PATCH /api/scheduled-appointments/:id/cancel
 * Cancel a scheduled appointment
 */
router.patch('/scheduled-appointments/:id/cancel', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    if (!reason) {
      res.status(400).json({ error: 'reason is required' });
      return;
    }

    const existing = await scheduledAppointmentRepository.findById(id);
    if (!existing) {
      res.status(404).json({ error: 'Scheduled appointment not found' });
      return;
    }

    const cancelled = await scheduledAppointmentRepository.cancel(id, reason, req.user?.id);

    logger.info('Scheduled appointment cancelled', {
      appointmentId: id,
      cancelledBy: req.user?.id,
      reason,
    });

    res.json(cancelled);
  } catch (error) {
    logger.error('Error cancelling scheduled appointment', error);
    res.status(500).json({ error: 'Failed to cancel scheduled appointment' });
  }
});

/**
 * PATCH /api/scheduled-appointments/:id/complete
 * Mark a scheduled appointment as completed
 */
router.patch('/scheduled-appointments/:id/complete', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const existing = await scheduledAppointmentRepository.findById(id);
    if (!existing) {
      res.status(404).json({ error: 'Scheduled appointment not found' });
      return;
    }

    if (existing.status !== 'approved' && existing.status !== 'confirmed') {
      res.status(400).json({ error: 'Can only complete approved or confirmed appointments' });
      return;
    }

    const completed = await scheduledAppointmentRepository.markCompleted(id);

    logger.info('Scheduled appointment marked as completed', {
      appointmentId: id,
      completedBy: req.user?.id,
    });

    res.json(completed);
  } catch (error) {
    logger.error('Error completing scheduled appointment', error);
    res.status(500).json({ error: 'Failed to complete scheduled appointment' });
  }
});

/**
 * PATCH /api/scheduled-appointments/:id/no-show
 * Mark a scheduled appointment as no-show
 */
router.patch('/scheduled-appointments/:id/no-show', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const existing = await scheduledAppointmentRepository.findById(id);
    if (!existing) {
      res.status(404).json({ error: 'Scheduled appointment not found' });
      return;
    }

    if (existing.status !== 'approved' && existing.status !== 'confirmed') {
      res.status(400).json({ error: 'Can only mark approved or confirmed appointments as no-show' });
      return;
    }

    const noShow = await scheduledAppointmentRepository.markNoShow(id);

    logger.info('Scheduled appointment marked as no-show', {
      appointmentId: id,
      markedBy: req.user?.id,
    });

    res.json(noShow);
  } catch (error) {
    logger.error('Error marking scheduled appointment as no-show', error);
    res.status(500).json({ error: 'Failed to mark appointment as no-show' });
  }
});

/**
 * GET /api/patients/:id/scheduled-appointments
 * Get scheduled appointments for a specific patient
 */
router.get('/patients/:id/scheduled-appointments', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const patient = await patientRepository.findById(id);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const appointments = await scheduledAppointmentRepository.findByPatientId(id);
    res.json({ appointments, count: appointments.length });
  } catch (error) {
    logger.error('Error fetching patient scheduled appointments', error);
    res.status(500).json({ error: 'Failed to fetch patient scheduled appointments' });
  }
});

/**
 * POST /api/patients/:id/engagement-plan
 * Schedule an engagement plan for a patient via campaign interventions
 */
router.post('/patients/:id/engagement-plan', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { actionType, startAt, recurrence, customCadence, notes } = req.body;

    if (!actionType || !startAt || !recurrence) {
      res.status(400).json({ error: 'actionType, startAt, and recurrence are required' });
      return;
    }

    if (!['message', 'call'].includes(actionType)) {
      res.status(400).json({ error: 'actionType must be "message" or "call"' });
      return;
    }

    const validRecurrences = ['daily', 'twice_weekly', 'weekly', 'custom'];
    if (!validRecurrences.includes(recurrence)) {
      res.status(400).json({ error: `recurrence must be one of: ${validRecurrences.join(', ')}` });
      return;
    }

    const patient = await patientRepository.findById(id);
    if (!patient) {
      res.status(404).json({ error: 'Patient not found' });
      return;
    }

    const presetId: CampaignPresetId =
      actionType === 'call' ? 'voice_follow_up' : 'daily_check_in';
    const recurrenceOption: RecurrenceOption =
      recurrence === 'custom' ? 'weekly' : (recurrence as RecurrenceOption);
    const startDate = new Date(startAt);
    if (Number.isNaN(startDate.getTime())) {
      res.status(400).json({ error: 'startAt must be a valid ISO datetime' });
      return;
    }

    let campaign = await campaignRepository.findByName(ENGAGEMENT_PLAN_CAMPAIGN_NAME);
    if (!campaign) {
      campaign = await campaignRepository.create({
        name: ENGAGEMENT_PLAN_CAMPAIGN_NAME,
        description: 'Auto-created campaign bucket for dashboard engagement plans',
        createdBy: req.user?.id,
        isActive: true,
        steps: [],
      });
    }

    const assignment = await patientCampaignRepository.assignCampaign({
      patientId: id,
      campaignId: campaign.id,
      startDate,
      assignedBy: req.user?.id,
    });

    const schedule = buildScheduledInterventionsFromPreset(
      presetId,
      recurrenceOption,
      startDate,
      {
        firstName: patient.firstName,
      }
    );

    const scheduled = await patientCampaignRepository.addScheduledInterventions(
      assignment.id,
      schedule.map((item) => ({
        stepId: item.stepId,
        type: item.type,
        scheduledAt: item.scheduledAt,
        status: item.status,
        content: {
          ...item.content,
          notes: notes || undefined,
          customCadence: recurrence === 'custom' ? customCadence : undefined,
        },
        conditions: item.conditions,
      }))
    );

    logger.info('Engagement plan scheduled for patient', {
      patientId: id,
      actionType,
      startAt,
      recurrence,
      assignmentId: assignment.id,
      interventionCount: scheduled.length,
      scheduledBy: req.user?.id,
    });

    res.status(201).json({
      success: true,
      message: 'Engagement plan scheduled successfully',
      assignment,
      scheduled,
    });
  } catch (error) {
    if (sendIfOutreachStopped(error, res)) return;
    logger.error('Error scheduling engagement plan', error);
    res.status(500).json({ error: 'Failed to schedule engagement plan' });
  }
});

// =============================================================================
// PATIENT FEED - AI Assistant Dashboard Integration
// =============================================================================





/**
 * POST /api/dashboard/command-center/bootstrap
 * Ensure the Arthur Miller queue-anchor demo patient and refresh stable
 * watch-list context for the command-center walkthrough.
 */
router.post('/dashboard/command-center/bootstrap', requireAuth, async (_req: Request, res: Response) => {
  try {
    const patient = await refreshTrialPatientSheldonForDashboard();
    res.json({
      patientId: patient.id,
      firstName: patient.firstName,
      lastName: patient.lastName,
      phone: patient.phone,
    });
  } catch (error) {
    logger.error('Command Center bootstrap failed', error);
    const message = error instanceof Error ? error.message : 'Command Center bootstrap failed';
    res.status(500).json({ error: message });
  }
});

/**
 * GET /api/dashboard/today-stats
 * Lightweight counts for the dashboard "Today" KPI cards.
 * Currently returns the number of completed conversations across all patients today,
 * derived from interaction checklists (the same activity surfaced in Latest Patient Updates).
 */
router.get('/dashboard/today-stats', requireAuth, async (_req: Request, res: Response) => {
  try {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const endOfToday = new Date(startOfToday);
    endOfToday.setDate(endOfToday.getDate() + 1);

    const [{ value: completedConversationsToday }] = await db
      .select({ value: count() })
      .from(interactionChecklists)
      .where(
        and(
          eq(interactionChecklists.outcome, 'completed'),
          gte(interactionChecklists.completedAt, startOfToday),
          lte(interactionChecklists.completedAt, endOfToday)
        )
      );

    res.json({ completedConversationsToday });
  } catch (error) {
    logger.error('Error fetching today stats', error);
    res.status(500).json({ error: 'Failed to fetch today stats' });
  }
});

// ---------------------------------------------------------------------------
// Pilot metrics (TCM-shadow north-star table)
// ---------------------------------------------------------------------------

export const PILOT_PAYERS = ['Medicare', 'Medicaid', 'uninsured', 'commercial'] as const;

// Per-patient telephony + amortized human-review cost assumptions (pilot model:
// "cents not coordinators"). Tunable via env without a redeploy of the math.
const COST_TELEPHONY_PER_PATIENT = Number(process.env.PILOT_COST_TELEPHONY ?? 1.5);
const COST_AI_PER_PATIENT = Number(process.env.PILOT_COST_AI ?? 2.5);
const HUMAN_MINUTES_PER_REVIEW = Number(process.env.PILOT_HUMAN_MIN_PER_REVIEW ?? 3);
const HUMAN_COST_PER_MINUTE = Number(process.env.PILOT_HUMAN_COST_PER_MIN ?? 0.75);

/**
 * Aggregate the pilot scoreboard from real data. The cohort is scoped by the
 * standard ED-demo prefixes for the walkthrough, or all patients in production.
 * Reuses call_outcomes (contact + shadow-billing) and escalations (precision).
 */
async function computePilotMetrics(cohortOnly: boolean) {
  const cohortFilter = cohortOnly
    ? sql`p.mrn LIKE 'EDDEMO-%'`
    : sql`TRUE`;

  // Coverage funnel + payer split. The TCM contact-rate metric is measured
  // over patients whose 2-business-day contact window has OPENED (i.e. an
  // outreach attempt was made), not patients still mid-enrollment. We treat a
  // patient as "attempted" once their status has moved past plain enrollment.
  const funnelRows = await db.execute<{
    payer: string | null;
    enrolled: number;
    attempted: number;
    reached: number;
    completed: number;
  }>(sql`
    SELECT
      p.payer AS payer,
      COUNT(*)::int AS enrolled,
      COUNT(*) FILTER (WHERE p.status IS NULL OR p.status NOT ILIKE 'Enrolled%')::int AS attempted,
      COUNT(*) FILTER (WHERE co.id IS NOT NULL)::int AS reached,
      COUNT(*) FILTER (WHERE co.outcome IN ('successful_contact','assessment_completed','visit_scheduled'))::int AS completed
    FROM patients p
    LEFT JOIN call_outcomes co ON co.patient_id = p.id
    WHERE ${cohortFilter}
    GROUP BY p.payer
  `);

  const byPayer = PILOT_PAYERS.map((payer) => {
    const r = funnelRows.rows.find((x) => x.payer === payer);
    const enrolled = r?.enrolled ?? 0;
    const attempted = r?.attempted ?? 0;
    const reached = r?.reached ?? 0;
    return {
      payer,
      enrolled,
      attempted,
      reached,
      contactRate: attempted > 0 ? reached / attempted : 0,
    };
  });

  const totalEnrolled = funnelRows.rows.reduce((s, r) => s + (r.enrolled ?? 0), 0);
  const totalAttempted = funnelRows.rows.reduce((s, r) => s + (r.attempted ?? 0), 0);
  const totalReached = funnelRows.rows.reduce((s, r) => s + (r.reached ?? 0), 0);
  const totalCompleted = funnelRows.rows.reduce((s, r) => s + (r.completed ?? 0), 0);
  const overallContactRate = totalAttempted > 0 ? totalReached / totalAttempted : 0;

  // Payer gap = spread between best and worst payer contact rate (pts)
  const rates = byPayer.filter((b) => b.attempted > 0).map((b) => b.contactRate);
  const payerGapPts = rates.length > 1 ? (Math.max(...rates) - Math.min(...rates)) * 100 : 0;

  // Shadow-billing counter
  const shadowRows = await db.execute<{ episodes: number; dollars: string | null }>(sql`
    SELECT COUNT(*)::int AS episodes, COALESCE(SUM(co.shadow_dollar_value), 0)::numeric AS dollars
    FROM call_outcomes co JOIN patients p ON p.id = co.patient_id
    WHERE co.cpt_eligible = true AND ${cohortFilter}
  `);
  const shadowDollars = Number(shadowRows.rows[0]?.dollars ?? 0);
  const shadowEpisodes = shadowRows.rows[0]?.episodes ?? 0;

  // Escalation precision (RN-labeled clinically_warranted / total labeled)
  const precRows = await db.execute<{ labeled: number; warranted: number; total: number }>(sql`
    SELECT
      COUNT(*) FILTER (WHERE e.clinically_warranted IS NOT NULL)::int AS labeled,
      COUNT(*) FILTER (WHERE e.clinically_warranted = true)::int AS warranted,
      COUNT(*)::int AS total
    FROM escalations e JOIN patients p ON p.id = e.patient_id
    WHERE ${cohortFilter}
  `);
  const labeled = precRows.rows[0]?.labeled ?? 0;
  const warranted = precRows.rows[0]?.warranted ?? 0;
  const escalationsTotal = precRows.rows[0]?.total ?? 0;
  const escalationPrecision = labeled > 0 ? warranted / labeled : null;

  // Cost + human minutes per patient managed
  const costPerPatient = COST_TELEPHONY_PER_PATIENT + COST_AI_PER_PATIENT;
  const humanMinutesTotal = escalationsTotal * HUMAN_MINUTES_PER_REVIEW;
  const humanMinutesPerPatient = totalReached > 0 ? humanMinutesTotal / totalReached : 0;
  const humanCostPerPatient = humanMinutesPerPatient * HUMAN_COST_PER_MINUTE;

  return {
    funnel: {
      enrolled: totalEnrolled,
      attempted: totalAttempted,
      reached: totalReached,
      completedArc: totalCompleted,
      overallContactRate,
    },
    byPayer,
    payerGapPts,
    shadow: { episodes: shadowEpisodes, dollars: shadowDollars },
    escalations: {
      total: escalationsTotal,
      labeled,
      warranted,
      precision: escalationPrecision,
    },
    cost: {
      costPerPatient: costPerPatient + humanCostPerPatient,
      telephonyAndAi: costPerPatient,
      humanCostPerPatient,
      humanMinutesPerPatient,
    },
    // Pilot exit-criteria targets (for at-a-glance pass/fail in the UI)
    targets: {
      contactRate: 0.7,
      payerGapPts: 10,
      escalationPrecision: 0.8,
      costPerPatient: 8,
      humanMinutesPerPatient: 5,
      shadowDollars: 25000,
    },
  };
}

/**
 * GET /api/dashboard/pilot-metrics
 * The TCM-shadow scoreboard: coverage funnel, payer-split contact rate,
 * shadow-$ counter, escalation precision, cost + human-minutes per patient.
 */
router.get('/dashboard/pilot-metrics', requireAuth, async (req: Request, res: Response) => {
  try {
    const cohortOnly = req.query.cohort !== 'all';
    const metrics = await computePilotMetrics(cohortOnly);
    res.json(metrics);
  } catch (error) {
    logger.error('Error computing pilot metrics', error);
    res.status(500).json({ error: 'Failed to compute pilot metrics' });
  }
});

/**
 * GET /api/dashboard/pilot-metrics/export
 * One row per patient — the table we hand the hospital sponsor.
 */
router.get('/dashboard/pilot-metrics/export', requireAuth, async (req: Request, res: Response) => {
  try {
    const cohortOnly = req.query.cohort !== 'all';
    const cohortFilter = cohortOnly ? sql`p.mrn LIKE 'EDDEMO-%'` : sql`TRUE`;
    const rows = await db.execute<{
      mrn: string | null;
      first_name: string | null;
      last_name: string | null;
      payer: string | null;
      primary_diagnosis: string | null;
      risk_score: string | null;
      discharge_date: Date | null;
      contacted: boolean;
      outcome: string | null;
      escalation_count: number;
      warranted_count: number;
      shadow_dollars: string | null;
      last_contact: Date | null;
    }>(sql`
      SELECT
        p.mrn, p.first_name, p.last_name, p.payer, p.primary_diagnosis, p.risk_score, p.discharge_date,
        (co.id IS NOT NULL) AS contacted,
        co.outcome AS outcome,
        (SELECT COUNT(*)::int FROM escalations e WHERE e.patient_id = p.id) AS escalation_count,
        (SELECT COUNT(*)::int FROM escalations e WHERE e.patient_id = p.id AND e.clinically_warranted = true) AS warranted_count,
        COALESCE(co.shadow_dollar_value, 0)::numeric AS shadow_dollars,
        co.captured_at AS last_contact
      FROM patients p
      LEFT JOIN call_outcomes co ON co.patient_id = p.id
      WHERE ${cohortFilter}
      ORDER BY p.last_name, p.first_name
    `);

    const header = [
      'MRN', 'First Name', 'Last Name', 'Payer', 'Diagnosis', 'Risk',
      'Discharge Date', 'Contacted', 'Outcome', 'Escalations', 'Warranted', 'Shadow $', 'Last Contact',
    ];
    const csvEscape = (v: unknown) => {
      const s = v == null ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [header.join(',')];
    for (const r of rows.rows) {
      lines.push([
        r.mrn, r.first_name, r.last_name, r.payer, r.primary_diagnosis, r.risk_score,
        r.discharge_date ? new Date(r.discharge_date).toISOString().slice(0, 10) : '',
        r.contacted ? 'yes' : 'no',
        r.outcome ?? '',
        r.escalation_count, r.warranted_count,
        Number(r.shadow_dollars ?? 0).toFixed(2),
        r.last_contact ? new Date(r.last_contact).toISOString() : '',
      ].map(csvEscape).join(','));
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="pilot-metrics.csv"');
    res.send(lines.join('\n'));
  } catch (error) {
    logger.error('Error exporting pilot metrics', error);
    res.status(500).json({ error: 'Failed to export pilot metrics' });
  }
});

/**
 * GET /api/feed/updates
 * Get patient updates feed for the AI assistant dashboard
 * Returns recent interactions, escalations, and pending actions
 */
router.get('/feed/updates', requireAuth, async (req: Request, res: Response) => {
  try {
    const requestLimit = parseInt(req.query.limit as string) || 50;
    const daysBack = parseInt(req.query.days as string) || 9; // Default 9 days
    const dateThreshold = new Date();
    dateThreshold.setDate(dateThreshold.getDate() - daysBack);

    // Optimized: Fetch all recent interactions and escalations in batch instead of per-patient loops (N+1 fix)
    // IMPORTANT: Fetch ALL unreviewed escalations regardless of date — they must always appear in the feed.
    // Date filter only applies to interactions and already-reviewed/resolved escalations.
    const [allInteractions, recentEscalations, unreviewedEscalations] = await Promise.all([
      db.select()
        .from(interactionChecklists)
        .where(gte(interactionChecklists.createdAt, dateThreshold))
        .orderBy(desc(interactionChecklists.createdAt))
        .limit(requestLimit * 2), // Fetch more than limit to account for filtering
      db.select()
        .from(escalations)
        .where(gte(escalations.createdAt, dateThreshold))
        .orderBy(desc(escalations.createdAt))
        .limit(requestLimit * 2),
      // Fetch ALL unreviewed escalations (no date limit) so they always appear in the feed
      db.select()
        .from(escalations)
        .where(eq(escalations.status, 'unreviewed'))
        .orderBy(desc(escalations.createdAt))
    ]);

    // Merge escalations, deduplicating by ID (unreviewed ones may overlap with recent ones)
    const escalationMap = new Map<string, typeof recentEscalations[0]>();
    for (const esc of recentEscalations) {
      escalationMap.set(esc.id, esc);
    }
    for (const esc of unreviewedEscalations) {
      if (!escalationMap.has(esc.id)) {
        escalationMap.set(esc.id, esc);
      }
    }
    const allEscalations = Array.from(escalationMap.values());

    // Build a map of patients for quick lookup
    const patientIds = [...new Set([...allInteractions.map(i => i.patientId), ...allEscalations.map(e => e.patientId)])];
    const patientsList = await patientRepository.findByIds(patientIds);
    const patientsMap = patientsList; // It's already a Map<string, Patient> from patientRepository.findByIds

    // Batch fetch all transcripts for these patients to avoid N+1 queries
    // Optimized Batch Fetch: transcripts (only ID and timestamp), protocols, and scheduled calls
    // This avoids fetching huge message blobs and resolves N+1 query issues for 50+ patients

    // 1. Transcripts: select only metadata to find latest transcript ID
    const allRecentTranscripts = await db.select({
      id: transcripts.id,
      patientId: transcripts.patientId,
      startedAt: transcripts.startedAt
    })
      .from(transcripts)
      .where(inArray(transcripts.patientId, patientIds))
      .orderBy(desc(transcripts.startedAt));

    // Group transcripts by patient
    const transcriptsByPatient = new Map<string, any[]>();
    allRecentTranscripts.forEach(t => {
      if (!t.patientId) {
        return;
      }
      if (!transcriptsByPatient.has(t.patientId)) {
        transcriptsByPatient.set(t.patientId, []);
      }
      transcriptsByPatient.get(t.patientId)!.push(t);
    });

    // 2. Protocols: fetch all assigned protocols for these patients
    const allAssignedProtocols = await db.select({
      id: patientProtocols.id,
      patientId: patientProtocols.patientId,
      templateName: protocolTemplates.name,
      status: patientProtocols.status,
      startDate: patientProtocols.startDate
    })
      .from(patientProtocols)
      .innerJoin(protocolTemplates, eq(patientProtocols.templateId, protocolTemplates.id))
      .where(inArray(patientProtocols.patientId, patientIds));

    const assignedProtocolsMap = new Map<string, any[]>();
    allAssignedProtocols.forEach(p => {
      if (!assignedProtocolsMap.has(p.patientId)) assignedProtocolsMap.set(p.patientId, []);
      assignedProtocolsMap.get(p.patientId)!.push({
        id: p.id,
        name: p.templateName,
        status: p.status,
        startDate: p.startDate.toISOString()
      });
    });

    // 3. Scheduled Calls: fetch upcoming pending calls (next 7 days)
    const now = new Date();
    const oneWeekFromNow = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    // Also fetch next pending touchpoint for "next check-in" info (optimization: reuse this query)
    const allScheduledCalls = await db.select({
      id: scheduledProtocolTouchpoints.id,
      patientId: patientProtocols.patientId,
      scheduledAt: scheduledProtocolTouchpoints.scheduledAt,
      purpose: protocolTouchpoints.purpose,
      channel: protocolTouchpoints.channel,
      status: scheduledProtocolTouchpoints.status
    })
      .from(scheduledProtocolTouchpoints)
      .innerJoin(patientProtocols, eq(scheduledProtocolTouchpoints.patientProtocolId, patientProtocols.id))
      .innerJoin(protocolTouchpoints, eq(scheduledProtocolTouchpoints.touchpointId, protocolTouchpoints.id))
      .where(and(
        inArray(patientProtocols.patientId, patientIds),
        eq(scheduledProtocolTouchpoints.status, 'pending'),
        eq(patientProtocols.status, 'active')
      ))
      .orderBy(asc(scheduledProtocolTouchpoints.scheduledAt));

    const scheduledCallsMap = new Map<string, any[]>();
    const nextCheckInByPatient = new Map<string, { touchpointId: string; scheduledAt: Date; channel: string; purpose: string }>();

    allScheduledCalls.forEach(c => {
      // Populate next check-in map (first one found is the earliest because of sort)
      if (!nextCheckInByPatient.has(c.patientId)) {
        nextCheckInByPatient.set(c.patientId, {
          touchpointId: c.id,
          scheduledAt: c.scheduledAt,
          channel: c.channel,
          purpose: c.purpose,
        });
      }

      // Populate upcoming calls list (filter by date range here to simplify query)
      if (c.scheduledAt >= now && c.scheduledAt <= oneWeekFromNow) {
        if (!scheduledCallsMap.has(c.patientId)) scheduledCallsMap.set(c.patientId, []);
        // limit to 5 per patient
        if (scheduledCallsMap.get(c.patientId)!.length < 5) {
          scheduledCallsMap.get(c.patientId)!.push({
            id: c.id,
            scheduledAt: c.scheduledAt.toISOString(),
            purpose: c.purpose,
            channel: c.channel,
            status: c.status
          });
        }
      }
    });

    logger.info('Fetched recent events in batch', {
      interactions: allInteractions.length,
      recentEscalations: recentEscalations.length,
      unreviewedEscalations: unreviewedEscalations.length,
      mergedEscalations: allEscalations.length,
      transcripts: allRecentTranscripts.length,
      dateThreshold: dateThreshold.toISOString(),
    });

    // Build a set of transcriptIds that have escalations
    const transcriptIdsWithEscalations = new Set(
      allEscalations.map(e => e.transcriptId).filter(Boolean)
    );

    logger.info('Filtering interactions with escalations', {
      totalInteractions: allInteractions.length,
      totalEscalations: allEscalations.length,
      transcriptIdsWithEscalations: transcriptIdsWithEscalations.size,
      escalationTranscriptIds: Array.from(transcriptIdsWithEscalations).slice(0, 5), // Sample
      sampleInteractionTranscriptIds: allInteractions.slice(0, 5).map((i: any) => i.transcriptId),
    });

    // Filter out interactions that have associated escalations
    // We only want to show interactions WITHOUT escalations for review
    const interactionsWithoutEscalations = allInteractions.filter(
      (i: any) => !i.transcriptId || !transcriptIdsWithEscalations.has(i.transcriptId)
    );

    logger.info('Filtered interactions', {
      before: allInteractions.length,
      after: interactionsWithoutEscalations.length,
      removed: allInteractions.length - interactionsWithoutEscalations.length,
    });

    // Build a map of escalations by patient for interaction processing
    const escalationsMap = new Map<string, Escalation[]>();
    for (const patientId of patientIds) {
      const patientEscalations = allEscalations
        .filter(e => e.patientId === patientId)
        .sort((a, b) => {
          const dateA = a.createdAt || new Date(0);
          const dateB = b.createdAt || new Date(0);
          return dateB.getTime() - dateA.getTime();
        })
        .slice(0, 5);
      escalationsMap.set(patientId, patientEscalations);
    }

    // Helper function to build patient info from caseContext
    const buildPatientInfo = (patient: Patient) => {
      const derived = derivePatientNameFromCaseContext(patient.caseContext);
      const firstName = (patient.firstName && String(patient.firstName).trim()) || derived.firstName || 'Unknown';
      const lastName = (patient.lastName && String(patient.lastName).trim()) || derived.lastName || 'Patient';
      const fullName = `${firstName} ${lastName}`;
      const initials = `${firstName.charAt(0)}${lastName.charAt(0)}`.toUpperCase();

      // Calculate age and format DOB
      let age = 0;
      let dobString = '';
      try {
        const ctx = typeof patient.caseContext === 'string' ? JSON.parse(patient.caseContext) : patient.caseContext;
        const dobValue = ctx?.dob || ctx?.dateOfBirth || ctx?.date_of_birth || ctx?.birthdate || ctx?.birth_date;
        if (dobValue) {
          const dob = new Date(dobValue);
          if (!isNaN(dob.getTime())) {
            const month = String(dob.getMonth() + 1).padStart(2, '0');
            const day = String(dob.getDate()).padStart(2, '0');
            const year = dob.getFullYear();
            dobString = `${month}/${day}/${year}`;

            const today = new Date();
            age = today.getFullYear() - dob.getFullYear();
            const monthDiff = today.getMonth() - dob.getMonth();
            if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < dob.getDate())) {
              age--;
            }
          }
        }
      } catch { }

      // Get conditions
      let conditions: string[] = [];
      try {
        const ctx = typeof patient.caseContext === 'string' ? JSON.parse(patient.caseContext) : patient.caseContext;
        if (ctx && ctx.conditions) {
          conditions = Array.isArray(ctx.conditions) ? ctx.conditions : [ctx.conditions];
        } else if (ctx && ctx.diagnosis) {
          conditions = Array.isArray(ctx.diagnosis) ? ctx.diagnosis : [ctx.diagnosis];
        }
      } catch { }

      return { fullName, initials, age, dobString, conditions };
    };

    // Transform interactions WITHOUT escalations into PatientUpdate format
    const interactionUpdates = await Promise.all(
      interactionsWithoutEscalations.map(async (interaction: any) => {
        const patient = patientsMap.get(interaction.patientId);
        if (!patient) return null;

        // Get patient info
        const { fullName, initials, age, dobString, conditions } = buildPatientInfo(patient);

        // Determine encounter type from interaction
        let encounterType: 'follow-up-call' | 'check-in' | 'medication-review' | 'post-discharge' = 'check-in';
        if (interaction.channel === 'call') {
          encounterType = 'follow-up-call';
        }
        if (patient.dischargeDate) {
          const daysSinceDischarge = (new Date().getTime() - new Date(patient.dischargeDate).getTime()) / (1000 * 60 * 60 * 24);
          if (daysSinceDischarge < 30) {
            encounterType = 'post-discharge';
          }
        }

        // Get summary from care management note or generate from completed items
        let summary = interaction.careManagementNote || '';
        if (!summary && interaction.completedItems && Array.isArray(interaction.completedItems)) {
          const items = interaction.completedItems.map((item: any) => item.value || item.label).filter(Boolean);
          summary = items.length > 0 ? `Patient reported: ${items.slice(0, 3).join(', ')}` : 'Interaction completed';
        }

        // Determine priority from escalations and interaction outcome
        let priority: 'normal' | 'attention' | 'urgent' = 'normal';
        const patientEscalations = escalationsMap.get(interaction.patientId) || [];
        const hasEmergencyEscalation = patientEscalations.some(e => e.level === 'emergency' && e.status === 'unreviewed');
        const hasUrgentEscalation = patientEscalations.some(e => e.level === 'urgent' && e.status === 'unreviewed');

        if (hasEmergencyEscalation || interaction.severity === 'red') {
          priority = 'urgent';
          // Use the emergency escalation reason if available
          if (hasEmergencyEscalation) {
            const emergencyEsc = patientEscalations.find(e => e.level === 'emergency' && e.status === 'unreviewed');
            if (emergencyEsc) {
              summary = emergencyEsc.reason || summary;
            }
          }
        } else if (hasUrgentEscalation) {
          priority = 'urgent';
          const urgentEsc = patientEscalations.find(e => e.level === 'urgent' && e.status === 'unreviewed');
          if (urgentEsc) {
            summary = urgentEsc.reason || summary;
          }
        } else if (interaction.severity === 'yellow' || interaction.outcome === 'escalated') {
          priority = 'attention';
        } else {
          const moderateEsc = patientEscalations.find(e => e.level === 'moderate' && e.status === 'unreviewed');
          if (moderateEsc) {
            priority = 'attention';
            summary = moderateEsc.reason || summary;
          }
        }

        // Generate actions based on escalations and interaction status
        const actions: Array<{ label: string; type: string; href: string }> = [];

        // Add escalation-based actions
        if (hasEmergencyEscalation) {
          actions.push({
            label: 'Review urgent escalation',
            type: 'urgent',
            href: `#escalation-${interaction.patientId}`,
          });
        }

        // Add interaction-based actions
        if (interaction.outcome === 'no_answer' || interaction.outcome === 'voicemail') {
          actions.push({
            label: 'Schedule follow-up call',
            type: 'call',
            href: `#follow-up-${interaction.patientId}`,
          });
        }

        if (interaction.completionRate && parseFloat(String(interaction.completionRate)) < 80) {
          actions.push({
            label: 'Review incomplete items',
            type: 'review',
            href: `#review-${interaction.patientId}`,
          });
        }

        // Add default action if no specific actions
        if (actions.length === 0 && interaction.outcome === 'completed') {
          actions.push({
            label: 'Review interaction',
            type: 'review',
            href: `#review-${interaction.patientId}`,
          });
        }

        // Get latest transcript for this patient (for transcript link)
        const patientTranscripts = transcriptsByPatient.get(interaction.patientId) || [];
        const latestTranscript = patientTranscripts.length > 0
          ? patientTranscripts[0] // Already sorted by startedAt desc in batch query
          : null;

        // Get patient history from recent interactions and escalations
        const history: Array<{ date: string; event: string; details: string }> = [];

        // Add this interaction
        if (interaction.completedAt) {
          history.push({
            date: interaction.completedAt.toISOString().split('T')[0],
            event: encounterType === 'follow-up-call' ? 'Follow-up Call' : 'Check-in',
            details: summary.substring(0, 150) + (summary.length > 150 ? '...' : ''),
          });
        }

        // Add recent escalations
        patientEscalations.slice(0, 3).forEach((esc: Escalation) => {
          history.push({
            date: (esc.createdAt || new Date()).toISOString().split('T')[0],
            event: `Escalation: ${esc.level}`,
            details: (esc.reason || '').substring(0, 150) + (esc.reason && esc.reason.length > 150 ? '...' : ''),
          });
        });

        return {
          id: interaction.id,
          patientName: fullName,
          patientInitials: initials,
          age,
          conditions,
          encounterType,
          summary,
          actions,
          timestamp: interaction.updatedAt || interaction.createdAt || new Date(),
          priority,
          resolved: false,
          dob: dobString,
          provider: 'AI Care Companion',
          mrn: patient.mrn || `MRN-${patient.id.substring(0, 8)}`,
          phone: patient.phone,
          history: history.sort((a, b) => b.date.localeCompare(a.date)),
          scheduledCalls: scheduledCallsMap.get(patient.id) || [],
          assignedProtocols: assignedProtocolsMap.get(patient.id) || [],
          // Interaction details for review dialog
          interactionStatus: interaction.outcome || 'completed',
          interactionChannel: interaction.channel || 'sms',
          interactionStartedAt: interaction.startedAt,
          interactionCompletedAt: interaction.completedAt,
          transcriptId: latestTranscript?.id || null,
          // Escalation details from associated active escalations
          escalationLevel: hasEmergencyEscalation ? 'emergency' : (hasUrgentEscalation ? 'urgent' : (patientEscalations.some(e => e.level === 'moderate' && e.status === 'unreviewed') ? 'moderate' : undefined)),
          escalationReason: hasEmergencyEscalation
            ? patientEscalations.find((e: any) => e.level === 'emergency' && e.status === 'unreviewed')?.reason
            : (hasUrgentEscalation
              ? patientEscalations.find((e: any) => e.level === 'urgent' && e.status === 'unreviewed')?.reason
              : (patientEscalations.find((e: any) => e.level === 'moderate' && e.status === 'unreviewed')?.reason || undefined)),
          escalationCreatedAt: hasEmergencyEscalation
            ? patientEscalations.find((e: any) => e.level === 'emergency' && e.status === 'unreviewed')?.createdAt
            : (hasUrgentEscalation
              ? patientEscalations.find((e: any) => e.level === 'urgent' && e.status === 'unreviewed')?.createdAt
              : (patientEscalations.find((e: any) => e.level === 'moderate' && e.status === 'unreviewed')?.createdAt || undefined)),
          escalationId: hasEmergencyEscalation
            ? patientEscalations.find((e: any) => e.level === 'emergency' && e.status === 'unreviewed')?.id
            : (hasUrgentEscalation
              ? patientEscalations.find((e: any) => e.level === 'urgent' && e.status === 'unreviewed')?.id
              : (patientEscalations.find((e: any) => e.level === 'moderate' && e.status === 'unreviewed')?.id || undefined)),
          // Added Assessment data
          clinicalSummary: interaction.careManagementNote || undefined,
          // Added Historical transcripts
          historicalTranscripts: patientTranscripts.slice(0, 5).map(t => ({ id: t.id, startedAt: t.startedAt })),

          patientId: patient.id,
          // Next check-in from protocol schedule
          nextCheckIn: nextCheckInByPatient.get(patient.id) || null,
        };
      })
    );

    // Transform escalations into PatientUpdate format
    const escalationUpdates = await Promise.all(
      allEscalations.map(async (escalation: Escalation) => {
        const patient = patientsMap.get(escalation.patientId);
        if (!patient) return null;

        // Get patient info
        const { fullName, initials, age, dobString, conditions } = buildPatientInfo(patient);

        // Determine encounter type - escalations are always review or urgent
        const encounterType: 'follow-up-call' | 'check-in' | 'medication-review' | 'post-discharge' = 'check-in';

        // Use escalation reason as summary
        const summary = escalation.reason || 'Escalation flagged for review';

        // Determine priority from escalation level
        let priority: 'normal' | 'attention' | 'urgent' = 'normal';
        if (escalation.level === 'emergency' || escalation.level === 'urgent') {
          priority = 'urgent';
        } else if (escalation.level === 'moderate') {
          priority = 'attention';
        }

        // Generate actions for escalation
        const actions: Array<{ label: string; type: string; href: string }> = [];

        if (escalation.status === 'unreviewed') {
          if (escalation.level === 'emergency') {
            actions.push({
              label: 'Review urgent escalation',
              type: 'urgent',
              href: `#escalation-${escalation.id}`,
            });
          } else {
            actions.push({
              label: 'Review escalation',
              type: 'review',
              href: `#escalation-${escalation.id}`,
            });
          }

          actions.push({
            label: 'Schedule follow-up call',
            type: 'call',
            href: `#follow-up-${escalation.patientId}`,
          });
        }

        // Build history with this escalation
        const history: Array<{ date: string; event: string; details: string }> = [];

        // Add this escalation to history
        history.push({
          date: (escalation.createdAt || new Date()).toISOString().split('T')[0],
          event: `Escalation: ${escalation.level}`,
          details: summary.substring(0, 150) + (summary.length > 150 ? '...' : ''),
        });

        // Add patient message if available
        if (escalation.patientMessage) {
          history.push({
            date: (escalation.createdAt || new Date()).toISOString().split('T')[0],
            event: 'Patient Message',
            details: escalation.patientMessage.substring(0, 150) + (escalation.patientMessage.length > 150 ? '...' : ''),
          });
        }

        return {
          id: `escalation-${escalation.id}`,
          patientName: fullName,
          patientInitials: initials,
          age,
          conditions,
          encounterType,
          summary,
          actions,
          timestamp: escalation.createdAt || new Date(),
          priority,
          resolved: escalation.status === 'resolved',
          dob: dobString,
          provider: 'AI Care Companion',
          mrn: patient.mrn || `MRN-${patient.id.substring(0, 8)}`,
          phone: patient.phone,
          history: history.sort((a, b) => b.date.localeCompare(a.date)),
          scheduledCalls: scheduledCallsMap.get(patient.id) || [],
          assignedProtocols: assignedProtocolsMap.get(patient.id) || [],
          escalationLevel: escalation.level, // Include actual escalation level for display
          // Escalation details for review dialog
          escalationId: escalation.id,
          escalationReason: escalation.reason,
          escalationStatus: escalation.status,
          escalationCreatedAt: escalation.createdAt,
          // Added Historical transcripts
          historicalTranscripts: (transcriptsByPatient.get(patient.id) || []).slice(0, 5).map(t => ({ id: t.id, startedAt: t.startedAt })),
          // Added Assessment data - try to find latest interaction for this patient
          clinicalSummary: allInteractions.find(i => i.patientId === patient.id && i.careManagementNote)?.careManagementNote || undefined,
          patientId: patient.id,
          // Next check-in from protocol schedule
          nextCheckIn: nextCheckInByPatient.get(patient.id) || null,
        };
      })
    );

    // Merge and filter out null values
    const allUpdates = [...interactionUpdates, ...escalationUpdates].filter((u: any) => u !== null);

    // Sort: unreviewed escalations first (by urgency), then everything else by timestamp
    const sortedUpdates = allUpdates
      .sort((a: any, b: any) => {
        // Unreviewed escalations always come first
        const aIsUnreviewed = a.escalationStatus === 'unreviewed' ? 1 : 0;
        const bIsUnreviewed = b.escalationStatus === 'unreviewed' ? 1 : 0;
        if (aIsUnreviewed !== bIsUnreviewed) return bIsUnreviewed - aIsUnreviewed;

        // Among unreviewed, sort by priority (urgent > attention > normal)
        if (aIsUnreviewed && bIsUnreviewed) {
          const priorityOrder: Record<string, number> = { urgent: 0, attention: 1, normal: 2 };
          const aPrio = priorityOrder[a.priority] ?? 2;
          const bPrio = priorityOrder[b.priority] ?? 2;
          if (aPrio !== bPrio) return aPrio - bPrio;
        }

        // Then by timestamp (most recent first)
        const dateA = a.timestamp instanceof Date ? a.timestamp : new Date(a.timestamp);
        const dateB = b.timestamp instanceof Date ? b.timestamp : new Date(b.timestamp);
        return dateB.getTime() - dateA.getTime();
      })
      .slice(0, requestLimit);

    logger.info('Retrieved patient feed updates', {
      interactionsWithoutEscalations: interactionUpdates.filter((u: any) => u !== null).length,
      escalations: escalationUpdates.filter((u: any) => u !== null).length,
      totalFiltered: allInteractions.length,
      totalShown: sortedUpdates.length
    });
    res.json(sortedUpdates);
  } catch (error) {
    logger.error('Error fetching feed updates', {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    res.status(500).json({ error: 'Failed to fetch feed updates' });
  }
});

export { router as dashboardRoutes };
