/**
 * Conversation Manager
 * Manages conversation history and state for patient interactions
 */

import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { v4 as uuidv4 } from 'uuid';
import { transcriptRepository } from '../../storage/src/repositories/transcript-repository';
import { createLogger } from '../../common/src/logger';

const logger = createLogger('conversation-manager');

// In-memory escalation state tracking (for legacy TwiML system)
interface EscalationState {
  detected: boolean;
  followUpCount: number;
  maxFollowUps: number;
}

const escalationStateMap = new Map<string, EscalationState>();

/**
 * Drop `tool` messages whose call is not in an earlier assistant message of the
 * same list. OpenAI rejects a request with such a message ("messages with role
 * 'tool' must be a response to a preceeding message with 'tool_calls'"), which
 * a history window cut in the middle of a tool exchange produces.
 */
export function dropOrphanToolMessages(
  messages: ChatCompletionMessageParam[]
): ChatCompletionMessageParam[] {
  const calledIds = new Set<string>();
  const kept: ChatCompletionMessageParam[] = [];
  for (const message of messages) {
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) calledIds.add(call.id);
    }
    if (message.role === 'tool' && !calledIds.has(message.tool_call_id)) continue;
    kept.push(message);
  }
  return kept;
}

export class ConversationManager {
  /**
   * Load or create conversation for a patient
   */
  async getConversation(patientId: string, conversationId?: string): Promise<{
    conversationId: string;
    messages: ChatCompletionMessageParam[];
    transcriptId?: string;
  }> {
    const convId = conversationId || uuidv4();

    logger.info('Loading conversation', { patientId, conversationId: convId });

    // Try to load existing transcript
    const existing = await transcriptRepository.findActiveConversation(patientId, convId);

    if (existing) {
      logger.info('Found existing transcript', { transcriptId: existing.id });
      return {
        conversationId: convId,
        messages: existing.messages as ChatCompletionMessageParam[],
        transcriptId: existing.id,
      };
    }

    // Create new conversation with system prompt
    logger.info('Creating new conversation', { patientId, conversationId: convId });
    return {
      conversationId: convId,
      messages: [],
      transcriptId: undefined,
    };
  }

  /**
   * Save conversation history to database
   */
  async saveConversation(
    patientId: string,
    conversationId: string,
    messages: ChatCompletionMessageParam[],
    transcriptId?: string,
    userId?: string,
    channel?: string
  ): Promise<string> {
    logger.info('Saving conversation', { 
      patientId, 
      conversationId, 
      messageCount: messages.length,
      isUpdate: !!transcriptId,
      channel,
    });

    if (transcriptId) {
      // Update existing transcript
      await transcriptRepository.update(transcriptId, messages, channel ? { channel } : undefined);
      // If this transcript wasn't linked to a user yet, link it now (best-effort).
      if (userId) {
        await transcriptRepository.setCreatedByUserIdIfNull(transcriptId, userId);
      }
      return transcriptId;
    } else {
      // Create new transcript
      const transcript = await transcriptRepository.create({
        patientId,
        conversationId,
        messages: messages as unknown as Record<string, unknown>,
        startedAt: new Date(),
        updatedAt: new Date(),
        createdByUserId: userId,
        ...(channel ? { channel } : {}),
      });
      return transcript.id;
    }
  }

  /**
   * Add message to conversation
   */
  addMessage(
    messages: ChatCompletionMessageParam[],
    role: 'user' | 'assistant' | 'system',
    content: string
  ): ChatCompletionMessageParam[] {
    return [...messages, { role, content }];
  }

  /**
   * Get recent message history (last N messages)
   */
  getRecentMessages(
    messages: ChatCompletionMessageParam[],
    count: number
  ): ChatCompletionMessageParam[] {
    // Always keep system message if present
    const systemMessage = messages.find(m => m.role === 'system');
    const otherMessages = messages.filter(m => m.role !== 'system');
    
    const recent = dropOrphanToolMessages(otherMessages.slice(-count));
    
    return systemMessage ? [systemMessage, ...recent] : recent;
  }

  /**
   * Truncate conversation to manage token limits
   */
  truncateConversation(
    messages: ChatCompletionMessageParam[],
    maxMessages: number = 20
  ): ChatCompletionMessageParam[] {
    if (messages.length <= maxMessages) {
      return messages;
    }

    logger.info('Truncating conversation', { 
      originalLength: messages.length, 
      maxMessages 
    });

    // Keep system message + most recent messages
    const systemMessage = messages.find(m => m.role === 'system');
    const otherMessages = messages.filter(m => m.role !== 'system');
    
    // The cut can land between an assistant's tool_calls and its tool results;
    // a result left without its call makes the API reject the whole request.
    const recent = dropOrphanToolMessages(otherMessages.slice(-(maxMessages - 1)));
    
    return systemMessage ? [systemMessage, ...recent] : recent;
  }

  /**
   * Mark escalation detected for a conversation
   */
  markEscalationDetected(conversationId: string): void {
    const existing = escalationStateMap.get(conversationId);
    if (existing) {
      existing.detected = true;
    } else {
      escalationStateMap.set(conversationId, {
        detected: true,
        followUpCount: 0,
        maxFollowUps: 3,
      });
    }
    
    logger.info('Escalation marked for conversation', { conversationId });
  }

  /**
   * Increment escalation follow-up count
   */
  incrementEscalationFollowUp(conversationId: string): number {
    const state = escalationStateMap.get(conversationId);
    if (!state) {
      logger.warn('No escalation state found for conversation', { conversationId });
      return 0;
    }

    state.followUpCount++;
    logger.info('Escalation follow-up incremented', {
      conversationId,
      followUpCount: state.followUpCount,
      maxFollowUps: state.maxFollowUps,
    });

    return state.followUpCount;
  }

  /**
   * Get escalation state for a conversation
   */
  getEscalationState(conversationId: string): EscalationState {
    return escalationStateMap.get(conversationId) || {
      detected: false,
      followUpCount: 0,
      maxFollowUps: 3,
    };
  }

  /**
   * Check if escalation follow-ups are complete
   */
  isEscalationComplete(conversationId: string): boolean {
    const state = escalationStateMap.get(conversationId);
    if (!state || !state.detected) {
      return false;
    }

    return state.followUpCount >= state.maxFollowUps;
  }

  /**
   * Clear escalation state (when conversation ends)
   */
  clearEscalationState(conversationId: string): void {
    escalationStateMap.delete(conversationId);
    logger.info('Escalation state cleared', { conversationId });
  }
}

export const conversationManager = new ConversationManager();
