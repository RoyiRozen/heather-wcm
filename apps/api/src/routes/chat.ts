import { randomUUID } from 'crypto';
import express from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '../../../../packages/common/src/logger';
import { transcriptRepository } from '../../../../packages/storage/src/repositories/transcript-repository';
import { userRepository } from '../../../../packages/storage/src/repositories/user-repository';
import { createOpenAIClient, type OpenAIClient } from '../../../../packages/models/src/openai-client';
import {
  enforcePatientResponseGuardrails,
  sanitizeInboundUserMessage,
} from '../../../../packages/models/src/patient-response-guardrails';
import { createEmailClient } from '../../../../packages/transport/src/email-client';
import { createTTSClient } from '../../../../packages/transport/src/tts-client';
import { optionalAuth } from '../middleware/auth';
import { resolveChatSessionContext } from '../lib/chat-session-context';
import {
  generateAnchoredFollowups,
  getStarterFollowups,
  type ChatHistoryMessage,
} from '../lib/chat-followups';
import {
  normalizePublicChatLanguage,
  type PublicChatLanguage,
} from '../lib/chat-language';
import { runPublicChatToolTurn } from '../lib/public-chat-tools';
import { translatePatientFacingTexts } from '../lib/chat-translation';
import posthog from '../lib/posthog';
import { safeError } from '../lib/safe-error';
import { checkPatientAccess } from '../lib/patient-access';
import { ensureVisitorCookie } from '../lib/visitor-cookie';
import {
  getChatSession,
  setChatSession,
  touchChatSession,
  deleteChatSession,
  incrementSessionTokenUsage,
  type ChatSessionRecord,
  type ChatSessionMessage,
} from '../lib/chat-session-store';
import {
  chatContactRateLimit,
  chatConversationsRateLimit,
  chatMediaRateLimit,
  chatMessageRateLimit,
  chatSessionRateLimit,
  chatWaitlistRateLimit,
} from '../middleware/rate-limit';

const logger = createLogger('public-chat-api');
const router = express.Router();

const CHAT_TERMS_VERSION = '2026-04-18';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Conversation-history cap sent to OpenAI (H1). Older turns are still persisted
// to the transcript DB; we just don't re-send them on every turn.
const MAX_HISTORY_MESSAGES_TO_LLM = 20;

// Per-session daily completion-token ceiling (H1 cost-DoS defense).
const PER_SESSION_TOKEN_BUDGET = 50_000;

// Per-message content cap applied to the raw body before sanitization (H1).
const MAX_MESSAGE_BYTES = 4096;

let openaiClient: OpenAIClient;

try {
  openaiClient = createOpenAIClient();
} catch (error) {
  logger.error('Failed to initialize OpenAI client for public chat', error);
}

function parseOptionalDate(value: unknown): Date | undefined {
  if (typeof value !== 'string' || !value.trim()) {
    return undefined;
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return undefined;
  }

  return parsed;
}

function normalizeOptionalUuid(value: unknown): string | undefined {
  return typeof value === 'string' && UUID_REGEX.test(value.trim()) ? value.trim() : undefined;
}

function normalizeOptionalText(value: unknown, maxLength = 300): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : undefined;
}

function normalizeRequiredText(value: unknown, maxLength = 4000): string {
  if (typeof value !== 'string') {
    return '';
  }

  return value.trim().slice(0, maxLength);
}

function normalizeOptionalEmail(value: unknown): string | undefined {
  const normalized = normalizeOptionalText(value, 255)?.toLowerCase();
  if (!normalized) {
    return undefined;
  }

  if (!EMAIL_REGEX.test(normalized)) {
    throw new Error('A valid email address is required.');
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

function getContactNotificationTargets(): string[] {
  return String(process.env.CHAT_CONTACT_TO ?? process.env.DEMO_REQUEST_TO ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

function getWaitlistNotificationTargets(): string[] {
  return String(process.env.CHAT_WAITLIST_TO ?? process.env.CHAT_CONTACT_TO ?? process.env.DEMO_REQUEST_TO ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

function normalizeOptionalStars(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }

  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > 5) {
    throw new Error('Stars must be an integer between 1 and 5.');
  }

  return numeric;
}

function buildChatContactHtml(payload: {
  name: string;
  email?: string;
  message: string;
  language: PublicChatLanguage;
  patientId?: string;
  transcriptId?: string;
  conversationId?: string;
  userId?: string;
}): string {
  const rows = [
    ['Name', payload.name],
    ['Email', payload.email || 'Not provided'],
    ['Language', payload.language],
    ['Patient ID', payload.patientId || 'Not provided'],
    ['Transcript ID', payload.transcriptId || 'Not provided'],
    ['Conversation ID', payload.conversationId || 'Not provided'],
    ['User ID', payload.userId || 'Not provided'],
  ]
    .map(
      ([label, value]) => `<tr>
  <td style="padding:12px 16px;border:1px solid #e5e7eb;background:#f8fafc;font-weight:600;color:#0f172a;">${escapeHtml(label)}</td>
  <td style="padding:12px 16px;border:1px solid #e5e7eb;color:#1e293b;">${escapeHtml(value)}</td>
</tr>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
  <body style="margin:0;padding:32px;background:#fff7f4;font-family:Arial,sans-serif;">
    <div style="max-width:720px;margin:0 auto;background:#ffffff;border:1px solid #fed7cc;border-radius:20px;overflow:hidden;">
      <div style="padding:24px 28px;background:#f27f68;color:#ffffff;">
        <div style="font-size:12px;letter-spacing:0.18em;text-transform:uppercase;opacity:0.9;">MedComm</div>
        <h1 style="margin:10px 0 0;font-size:24px;line-height:1.3;">New Heather chat contact message</h1>
      </div>
      <div style="padding:28px;">
        <p style="margin:0 0 18px;color:#475569;line-height:1.6;">
          A visitor sent feedback from the Heather chat sidebar contact form.
        </p>
        <table style="width:100%;border-collapse:collapse;border-spacing:0;margin-bottom:20px;">
          ${rows}
        </table>
        <div style="border:1px solid #e5e7eb;border-radius:16px;padding:18px;background:#ffffff;">
          <div style="font-size:12px;letter-spacing:0.12em;text-transform:uppercase;color:#64748b;font-weight:700;margin-bottom:10px;">Message</div>
          <div style="white-space:pre-wrap;color:#0f172a;line-height:1.7;">${escapeHtml(payload.message)}</div>
        </div>
      </div>
    </div>
  </body>
</html>`;
}

function buildChatWaitlistHtml(payload: {
  name: string;
  email: string;
  phone?: string;
  message?: string;
  stars?: number;
  language: PublicChatLanguage;
  patientId?: string;
  transcriptId?: string;
  conversationId?: string;
  userId?: string;
}): string {
  const rows = [
    ['Name', payload.name],
    ['Email', payload.email],
    ['Phone', payload.phone || 'Not provided'],
    ['Stars', payload.stars ? `${payload.stars}/5` : 'Not provided'],
    ['Language', payload.language],
    ['Patient ID', payload.patientId || 'Not provided'],
    ['Transcript ID', payload.transcriptId || 'Not provided'],
    ['Conversation ID', payload.conversationId || 'Not provided'],
    ['User ID', payload.userId || 'Not provided'],
  ]
    .map(
      ([label, value]) => `<tr>
  <td style="padding:12px 16px;border:1px solid #e5e7eb;background:#f8fafc;font-weight:600;color:#0f172a;">${escapeHtml(label)}</td>
  <td style="padding:12px 16px;border:1px solid #e5e7eb;color:#1e293b;">${escapeHtml(value)}</td>
</tr>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
  <body style="margin:0;padding:32px;background:#fff7f4;font-family:Arial,sans-serif;">
    <div style="max-width:720px;margin:0 auto;background:#ffffff;border:1px solid #fed7cc;border-radius:20px;overflow:hidden;">
      <div style="padding:24px 28px;background:#f27f68;color:#ffffff;">
        <div style="font-size:12px;letter-spacing:0.18em;text-transform:uppercase;opacity:0.9;">MedComm</div>
        <h1 style="margin:10px 0 0;font-size:24px;line-height:1.3;">New Heather waitlist signup</h1>
      </div>
      <div style="padding:28px;">
        <p style="margin:0 0 18px;color:#475569;line-height:1.6;">
          A visitor joined the early waitlist for the phone-call and text-message companion.
        </p>
        <table style="width:100%;border-collapse:collapse;border-spacing:0;margin-bottom:20px;">
          ${rows}
        </table>
        <div style="border:1px solid #e5e7eb;border-radius:16px;padding:18px;background:#ffffff;">
          <div style="font-size:12px;letter-spacing:0.12em;text-transform:uppercase;color:#64748b;font-weight:700;margin-bottom:10px;">Feedback</div>
          <div style="white-space:pre-wrap;color:#0f172a;line-height:1.7;">${escapeHtml(payload.message || 'Not provided')}</div>
        </div>
      </div>
    </div>
  </body>
</html>`;
}

async function resolveTermsConsent(options: {
  userId?: string;
  termsAcceptedAt?: Date;
  termsVersion?: string;
}): Promise<{ acceptedAt: Date; version: string } | null> {
  const { userId, termsAcceptedAt, termsVersion } = options;

  if (userId) {
    const user = await userRepository.findById(userId);
    if (user?.termsAccepted) {
      return {
        acceptedAt: user.termsAcceptedAt || termsAcceptedAt || new Date(),
        version: termsVersion || CHAT_TERMS_VERSION,
      };
    }
  }

  if (termsAcceptedAt && termsVersion === CHAT_TERMS_VERSION) {
    return {
      acceptedAt: termsAcceptedAt,
      version: termsVersion,
    };
  }

  return null;
}

async function findExistingTranscriptForSession(session: Pick<ChatSessionRecord, 'conversationId' | 'userId' | 'visitorId'>) {
  if (session.userId) {
    return transcriptRepository.findByConversationIdAndUserId(session.conversationId, session.userId);
  }

  if (session.visitorId) {
    return transcriptRepository.findByConversationIdAndVisitorId(session.conversationId, session.visitorId);
  }

  return undefined;
}

async function ensureTranscriptForSession(session: ChatSessionRecord) {
  if (session.transcriptId) {
    return session.transcriptId;
  }

  const transcript = await transcriptRepository.create({
    patientId: session.patientId,
    conversationId: session.conversationId,
    messages: session.messages,
    channel: 'web',
    createdByUserId: session.userId,
    visitorId: session.visitorId,
    experience: session.experience,
    termsAcceptedAt: new Date(session.termsAcceptedAt),
    termsVersion: session.termsVersion,
    systemPatientPrompt: session.patientContextSummary || undefined,
    assistantPrompt: session.assistantPromptSummary || undefined,
  });

  session.transcriptId = transcript.id;
  return transcript.id;
}

/**
 * Persist session messages to DB using the owner-predicate update.
 *
 * Fixes H7: previously we called transcriptRepository.update(id, messages)
 * which ran a bare `WHERE id = ?` — anyone who knew a transcript ID could
 * overwrite it by driving a chat session pointed at the same transcriptId.
 * We now go through updateOwned() which requires the caller to be the
 * createdByUserId OR the signed visitorId.
 */
async function saveTranscriptToDatabase(session: ChatSessionRecord) {
  if (!session.transcriptId) {
    return;
  }

  const result = await transcriptRepository.updateOwned(
    session.transcriptId,
    { userId: session.userId, visitorId: session.visitorId },
    session.messages
  );

  if (!result) {
    logger.warn('Refusing transcript save; owner predicate did not match', {
      sessionId: session.id,
      transcriptId: session.transcriptId,
    });
  }
}

async function finalizeSession(session: ChatSessionRecord) {
  try {
    if (session.transcriptId) {
      await saveTranscriptToDatabase(session);
    }
  } finally {
    await deleteChatSession(session.id);
  }
}

/**
 * Build the per-turn message window we send to OpenAI (H1).
 * Always keeps the system prompt, then the most recent N messages.
 */
function buildLlmWindow(messages: ChatSessionMessage[]): ChatSessionMessage[] {
  if (messages.length === 0) return messages;
  const system = messages[0].role === 'system' ? messages[0] : null;
  const rest = system ? messages.slice(1) : messages;
  const tail = rest.slice(-MAX_HISTORY_MESSAGES_TO_LLM);
  return system ? [system, ...tail] : tail;
}

/**
 * POST /api/chat/session
 *
 * Starts a public-chat session. Anonymous callers get a generic-education
 * experience with no patient record, no write tools, and no free-text prompt
 * overrides. Authenticated clinicians may attach a `patientId`; ownership is
 * verified via checkPatientAccess() before any PHI loads.
 *
 * SECURITY NOTES:
 *   - The `protocol` and `patientContext` body fields are no longer accepted
 *     (see C2 / chat-session-context.ts). Any caller sending them gets a 400.
 *   - `visitorId` is derived from the signed `heather_vid` cookie, never the
 *     body (H2). The cookie is minted on first contact.
 */
router.post('/session', optionalAuth, chatSessionRateLimit, async (req: Request, res: Response) => {
  try {
    // Reject the legacy prompt-injection body fields so old clients get a loud
    // error instead of silently being pinned to a safer prompt.
    if (req.body?.protocol != null || req.body?.patientContext != null) {
      res.status(400).json({
        error:
          'Free-text `protocol` and `patientContext` fields are no longer accepted on this endpoint. Use the authenticated playground to override session context.',
      });
      return;
    }

    const visitorId = ensureVisitorCookie(req, res);

    const requestedLanguage = normalizePublicChatLanguage(req.body.language);
    const requestedPatientId =
      typeof req.body.patientId === 'string' && req.body.patientId.trim()
        ? req.body.patientId.trim()
        : undefined;
    const requestedConversationId = normalizeOptionalUuid(req.body.conversationId) || randomUUID();
    const termsAcceptedAt = parseOptionalDate(req.body.termsAcceptedAt);
    const termsVersion =
      typeof req.body.termsVersion === 'string' && req.body.termsVersion.trim()
        ? req.body.termsVersion.trim()
        : undefined;
    const consent = await resolveTermsConsent({
      userId: req.user?.id,
      termsAcceptedAt,
      termsVersion,
    });

    if (!consent) {
      res.status(403).json({
        error: 'Terms of Use must be accepted before starting chat.',
        termsVersion: CHAT_TERMS_VERSION,
      });
      return;
    }

    // C1: reject PHI-attached sessions from anonymous callers before any DB
    // lookup. If authenticated, run the full access check.
    let resolvedPatientIdForContext: string | undefined;
    if (requestedPatientId) {
      const access = await checkPatientAccess({
        userId: req.user?.id,
        userRole: req.user?.role,
        patientId: requestedPatientId,
      });
      if (!access.allowed) {
        res.status(access.status).json({ error: access.publicMessage });
        return;
      }
      resolvedPatientIdForContext = access.patient.id;
    }

    const resolvedContext = await resolveChatSessionContext({
      patientId: resolvedPatientIdForContext,
      language: requestedLanguage,
    });

    const sessionId = `chat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const nowIso = new Date().toISOString();
    const session: ChatSessionRecord = {
      id: sessionId,
      patientId: resolvedContext.resolvedPatientId,
      language: requestedLanguage,
      messages: [
        {
          role: 'system',
          content: resolvedContext.systemPrompt,
        },
      ],
      createdAt: nowIso,
      lastActivityAt: nowIso,
      conversationId: requestedConversationId,
      userId: req.user?.id,
      visitorId,
      experience: 'patient-chat',
      termsAcceptedAt: consent.acceptedAt.toISOString(),
      termsVersion: consent.version,
      patientDisplayName: resolvedContext.patientDisplayName,
      patientContextForPrompt: resolvedContext.patientContextForPrompt,
    };

    const existingTranscript = await findExistingTranscriptForSession(session);
    if (existingTranscript) {
      session.transcriptId = existingTranscript.id;
      const restoredMessages = Array.isArray(existingTranscript.messages)
        ? existingTranscript.messages
            .filter(
              (
                message
              ): message is ChatSessionMessage =>
                Boolean(
                  message &&
                  typeof message === 'object' &&
                  ((message as { role?: unknown }).role === 'system' ||
                    (message as { role?: unknown }).role === 'user' ||
                    (message as { role?: unknown }).role === 'assistant') &&
                  typeof (message as { content?: unknown }).content === 'string'
                )
            )
            .filter((message) => message.role !== 'system')
        : [];

      session.messages = [
        {
          role: 'system',
          content: resolvedContext.systemPrompt,
        },
        ...restoredMessages,
      ];
    }

    await setChatSession(session);

    posthog.capture({
      distinctId: req.user?.id || visitorId,
      event: 'chat_session_started',
      properties: {
        session_id: session.id,
        patient_id: session.patientId,
        language: requestedLanguage,
        is_authenticated: !!req.user,
        resumed_conversation: !!existingTranscript,
      },
    });

    res.json({
      sessionId: session.id,
      transcriptId: session.transcriptId,
      patientId: session.patientId,
      patientDisplayName: session.patientDisplayName,
      followups: getStarterFollowups(requestedLanguage),
      termsVersion: CHAT_TERMS_VERSION,
    });
  } catch (error) {
    safeError(res, {
      status: 500,
      publicMessage: 'Failed to create chat session.',
      logMessage: 'Failed to create public chat session',
      logger,
      error,
    });
  }
});

router.post('/message', optionalAuth, chatMessageRateLimit, async (req: Request, res: Response) => {
  try {
    if (!openaiClient) {
      res.status(503).json({ error: 'AI service is not configured' });
      return;
    }

    const sessionId =
      typeof req.body.sessionId === 'string' && req.body.sessionId.trim()
        ? req.body.sessionId.trim()
        : '';
    const rawMessage =
      typeof req.body.message === 'string' ? req.body.message : '';
    const mode = req.body.mode === 'voice' ? 'voice' : 'text';

    if (!sessionId || !rawMessage.trim()) {
      res.status(400).json({ error: 'sessionId and message are required' });
      return;
    }

    // H1: per-message content cap.
    if (rawMessage.length > MAX_MESSAGE_BYTES) {
      res.status(413).json({ error: 'Message is too long.' });
      return;
    }

    const session = await getChatSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    // Defense-in-depth: a session obtained by one visitor must not be usable by
    // another. We re-check the owner on every turn using the signed cookie /
    // auth token.
    const visitorId = ensureVisitorCookie(req, res);
    const callerUserId = req.user?.id;
    const sessionBelongsToCaller = session.userId
      ? session.userId === callerUserId
      : session.visitorId === visitorId;
    if (!sessionBelongsToCaller) {
      logger.warn('Chat session owner mismatch on /message', {
        sessionId,
        hasAuth: !!callerUserId,
      });
      res.status(403).json({ error: 'Session does not belong to this caller.' });
      return;
    }

    // H1: per-session completion-token budget check.
    const currentUsage = session.tokenUsage?.completionTokens ?? 0;
    if (currentUsage >= PER_SESSION_TOKEN_BUDGET) {
      res.status(429).json({
        error:
          'This chat session has reached its daily usage limit. Please start a new conversation tomorrow or contact support.',
      });
      return;
    }

    // H6: inbound prompt-injection sanitizer.
    const sanitized = sanitizeInboundUserMessage(rawMessage.trim());
    if (sanitized.flagged) {
      posthog.capture({
        distinctId: callerUserId || session.visitorId || session.id,
        event: 'chat_guardrail_triggered',
        properties: {
          session_id: session.id,
          direction: 'inbound',
          reasons: sanitized.reasons,
          truncated: sanitized.truncated,
        },
      });
    }

    session.lastActivityAt = new Date().toISOString();
    session.messages.push({ role: 'user', content: sanitized.sanitized });

    if (!session.transcriptId) {
      await ensureTranscriptForSession(session);
    }

    const completionStartedAt = Date.now();

    // C3: write tools only available when both a patientId is attached AND the
    // caller is authenticated. Anonymous sessions see only read-only tools.
    const isAuthenticatedOwner = !!callerUserId && !!session.patientId;

    const toolTurn = await runPublicChatToolTurn({
      openaiClient,
      messages: buildLlmWindow(session.messages),
      patientId: session.patientId,
      transcriptId: session.transcriptId,
      patientContext: session.patientContextForPrompt,
      isAuthenticatedOwner,
      maxTokens: 500,
    });

    const guardrailResult = enforcePatientResponseGuardrails({
      response: toolTurn.response.trim(),
      language: session.language,
      userMessage: sanitized.sanitized,
    });

    if (guardrailResult.action !== 'allow') {
      posthog.capture({
        distinctId: callerUserId || session.visitorId || session.id,
        event: 'chat_guardrail_triggered',
        properties: {
          session_id: session.id,
          direction: 'outbound',
          action: guardrailResult.action,
          reasons: guardrailResult.reasons,
        },
      });
    }

    const assistantText =
      guardrailResult.response ||
      (session.language === 'es'
        ? 'Lo siento, no pude generar una respuesta útil.'
        : session.language === 'zh'
          ? '抱歉，我没能生成有帮助的回答。'
          : 'I am sorry, I could not generate a helpful response.');

    session.messages.push({ role: 'assistant', content: assistantText });
    session.lastActivityAt = new Date().toISOString();

    // Rough token accounting — 4 chars ~= 1 token. Good enough for rate-limit
    // purposes; we're not billing off this number.
    const approxCompletionTokens = Math.ceil(assistantText.length / 4);
    session.tokenUsage = {
      completionTokens: currentUsage + approxCompletionTokens,
    };
    await incrementSessionTokenUsage(session.id, approxCompletionTokens).catch((e) =>
      logger.warn('Failed to increment session token usage', { error: e instanceof Error ? e.message : 'unknown' })
    );

    await touchChatSession(session);
    await saveTranscriptToDatabase(session);

    posthog.capture({
      distinctId: callerUserId || session.visitorId || session.id,
      event: 'chat_message_sent',
      properties: {
        session_id: sessionId,
        transcript_id: session.transcriptId,
        patient_id: session.patientId,
        language: session.language,
        mode,
        latency_ms: Date.now() - completionStartedAt,
        used_knowledge: toolTurn.usedKnowledge,
      },
    });

    const followups = generateAnchoredFollowups({
      language: session.language,
      history: session.messages as ChatHistoryMessage[],
      patientContext: session.patientContextForPrompt,
      limit: 4,
    });

    res.json({
      response: assistantText,
      transcriptId: session.transcriptId,
      followups,
      aiActions: toolTurn.aiActions.length > 0 ? toolTurn.aiActions : undefined,
      usedKnowledge: toolTurn.usedKnowledge,
      messageId: randomUUID(),
      latencyMs: Date.now() - completionStartedAt,
      mode,
    });
  } catch (error) {
    safeError(res, {
      status: 500,
      publicMessage: 'Failed to generate a response.',
      logMessage: 'Failed to handle public chat message',
      logger,
      error,
    });
  }
});

router.post('/tts', optionalAuth, chatMediaRateLimit, async (req: Request, res: Response) => {
  try {
    ensureVisitorCookie(req, res);
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    if (!text) {
      res.status(400).json({ error: 'text is required' });
      return;
    }
    if (text.length > 2048) {
      res.status(413).json({ error: 'Text is too long.' });
      return;
    }

    const ttsClient = createTTSClient();
    const audioUrl = await ttsClient.textToSpeechUrl(text);
    res.json({ audioUrl });
  } catch (error) {
    safeError(res, {
      status: 500,
      publicMessage: 'Failed to generate audio.',
      logMessage: 'Failed to generate public chat TTS',
      logger,
      error,
    });
  }
});

router.post('/translate', optionalAuth, chatMediaRateLimit, async (req: Request, res: Response) => {
  try {
    ensureVisitorCookie(req, res);
    const targetLanguage = normalizePublicChatLanguage(req.body.targetLanguage);
    const rawTexts = Array.isArray(req.body.texts)
      ? req.body.texts.map((value: unknown) => (typeof value === 'string' ? value : ''))
      : [];

    if (rawTexts.length === 0) {
      res.status(400).json({ error: 'texts is required' });
      return;
    }

    if (rawTexts.length > 50) {
      res.status(413).json({ error: 'Too many texts in a single request.' });
      return;
    }

    const totalBytes = rawTexts.reduce((sum: number, t: string) => sum + t.length, 0);
    if (totalBytes > 20_000) {
      res.status(413).json({ error: 'Translation payload is too large.' });
      return;
    }

    const translations = await translatePatientFacingTexts({
      texts: rawTexts,
      targetLanguage,
    });
    res.json({ translations });
  } catch (error) {
    safeError(res, {
      status: 500,
      publicMessage: 'Failed to translate content.',
      logMessage: 'Failed to translate public chat content',
      logger,
      error,
    });
  }
});

router.post('/contact', optionalAuth, chatContactRateLimit, async (req: Request, res: Response) => {
  try {
    ensureVisitorCookie(req, res);
    const message = normalizeRequiredText(req.body.message, 5000);
    const name = normalizeOptionalText(req.body.name, 120) || req.user?.name?.trim() || 'Chat visitor';
    const email = normalizeOptionalEmail(req.body.email) || req.user?.email?.trim() || undefined;
    const language = normalizePublicChatLanguage(req.body.language);
    const patientId = normalizeOptionalUuid(req.body.patientId);
    const transcriptId = normalizeOptionalUuid(req.body.transcriptId);
    const conversationId = normalizeOptionalUuid(req.body.conversationId);

    if (!message) {
      res.status(400).json({ error: 'message is required' });
      return;
    }

    const notificationTargets = getContactNotificationTargets();
    if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM || notificationTargets.length === 0) {
      res.status(503).json({
        error: 'Email delivery is not configured',
      });
      return;
    }

    const emailClient = createEmailClient();
    const subject = email
      ? `Heather chat contact from ${name} (${email})`
      : `Heather chat contact from ${name}`;

    const text = [
      'A new Heather chat contact form message was submitted.',
      '',
      `Name: ${name}`,
      `Email: ${email || 'Not provided'}`,
      `Language: ${language}`,
      `Patient ID: ${patientId || 'Not provided'}`,
      `Transcript ID: ${transcriptId || 'Not provided'}`,
      `Conversation ID: ${conversationId || 'Not provided'}`,
      `User ID: ${req.user?.id || 'Not provided'}`,
      '',
      'Message:',
      message,
    ].join('\n');

    await emailClient.sendEmail({
      to: notificationTargets,
      subject,
      text,
      html: buildChatContactHtml({
        name,
        email,
        message,
        language,
        patientId,
        transcriptId,
        conversationId,
        userId: req.user?.id,
      }),
    });

    posthog.capture({
      distinctId: req.user?.id || 'anonymous',
      event: 'chat_contact_submitted',
      properties: {
        language,
        has_email: !!email,
        patient_id: patientId,
        transcript_id: transcriptId,
      },
    });

    res.json({ status: 'sent' });
  } catch (error) {
    safeError(res, {
      status: 500,
      publicMessage: 'Failed to send contact message.',
      logMessage: 'Failed to send chat contact message',
      logger,
      error,
    });
  }
});

router.post('/waitlist', optionalAuth, chatWaitlistRateLimit, async (req: Request, res: Response) => {
  try {
    ensureVisitorCookie(req, res);
    const name = normalizeOptionalText(req.body.name, 120) || req.user?.name?.trim() || 'Chat visitor';
    const phone = normalizeOptionalText(req.body.phone, 40);
    const message = normalizeOptionalText(req.body.message, 5000);
    const language = normalizePublicChatLanguage(req.body.language);
    const patientId = normalizeOptionalUuid(req.body.patientId);
    const transcriptId = normalizeOptionalUuid(req.body.transcriptId);
    const conversationId = normalizeOptionalUuid(req.body.conversationId);
    let email: string | undefined;
    let stars: number | undefined;

    try {
      email = normalizeOptionalEmail(req.body.email) || req.user?.email?.trim() || undefined;
      stars = normalizeOptionalStars(req.body.stars);
    } catch (validationError) {
      res.status(400).json({
        error: validationError instanceof Error ? validationError.message : 'Invalid input.',
      });
      return;
    }

    if (!email) {
      res.status(400).json({ error: 'email is required' });
      return;
    }

    const notificationTargets = getWaitlistNotificationTargets();
    if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM || notificationTargets.length === 0) {
      res.status(503).json({
        error: 'Email delivery is not configured',
      });
      return;
    }

    const emailClient = createEmailClient();
    const subject = `Heather waitlist signup from ${name}${stars ? ` (${stars}/5)` : ''}`;
    const text = [
      'A new Heather waitlist signup was submitted.',
      '',
      `Name: ${name}`,
      `Email: ${email}`,
      `Phone: ${phone || 'Not provided'}`,
      `Stars: ${stars ? `${stars}/5` : 'Not provided'}`,
      `Language: ${language}`,
      `Patient ID: ${patientId || 'Not provided'}`,
      `Transcript ID: ${transcriptId || 'Not provided'}`,
      `Conversation ID: ${conversationId || 'Not provided'}`,
      `User ID: ${req.user?.id || 'Not provided'}`,
      '',
      'Feedback:',
      message || 'Not provided',
    ].join('\n');

    await emailClient.sendEmail({
      to: notificationTargets,
      subject,
      text,
      html: buildChatWaitlistHtml({
        name,
        email,
        phone,
        message,
        stars,
        language,
        patientId,
        transcriptId,
        conversationId,
        userId: req.user?.id,
      }),
    });

    posthog.capture({
      distinctId: req.user?.id || 'anonymous',
      event: 'chat_waitlist_signup',
      properties: {
        language,
        has_phone: !!phone,
        stars: stars ?? null,
        patient_id: patientId,
      },
    });

    res.json({ status: 'sent' });
  } catch (error) {
    safeError(res, {
      status: 500,
      publicMessage: 'Failed to submit waitlist signup.',
      logMessage: 'Failed to send chat waitlist signup',
      logger,
      error,
    });
  }
});

/**
 * GET /api/chat/conversations
 *
 * Returns persisted conversations for the caller.
 *
 * SECURITY (C1): previously we accepted `?visitorId=<anything>` in the query
 * string and returned every transcript for that visitor. Anyone who guessed
 * or stole another browser's visitor UUID could read their PHI. The only
 * trusted identity sources now are:
 *   - The JWT (for authenticated users).
 *   - The signed `heather_vid` cookie (for anonymous visitors).
 * Any query-string or body `visitorId` field is ignored.
 */
router.get('/conversations', optionalAuth, chatConversationsRateLimit, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    const visitorId = ensureVisitorCookie(req, res);

    const transcripts = userId
      ? await transcriptRepository.findByUserId(userId)
      : await transcriptRepository.findByVisitorId(visitorId);

    res.json({
      conversations: transcripts.map((transcript) => ({
        transcriptId: transcript.id,
        conversationId: transcript.conversationId,
        patientId: transcript.patientId,
        startedAt: transcript.startedAt,
        updatedAt: transcript.updatedAt,
        messages: Array.isArray(transcript.messages) ? transcript.messages : [],
      })),
    });
  } catch (error) {
    safeError(res, {
      status: 500,
      publicMessage: 'Failed to load conversations.',
      logMessage: 'Failed to list chat conversations',
      logger,
      error,
    });
  }
});

router.delete('/session/:sessionId', optionalAuth, async (req: Request, res: Response) => {
  const session = await getChatSession(req.params.sessionId);
  if (!session) {
    res.json({ success: true });
    return;
  }

  // C1: the DELETE must only finalize the caller's own session.
  const visitorId = ensureVisitorCookie(req, res);
  const callerUserId = req.user?.id;
  const sessionBelongsToCaller = session.userId
    ? session.userId === callerUserId
    : session.visitorId === visitorId;

  if (!sessionBelongsToCaller) {
    res.status(403).json({ error: 'Session does not belong to this caller.' });
    return;
  }

  try {
    await finalizeSession(session);
    res.json({ success: true });
  } catch (error) {
    safeError(res, {
      status: 500,
      publicMessage: 'Failed to finalize session.',
      logMessage: 'Failed to finalize public chat session',
      logger,
      error,
      context: { sessionId: req.params.sessionId },
    });
  }
});

export default router;
