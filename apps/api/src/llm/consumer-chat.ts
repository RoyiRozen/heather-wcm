/**
 * Consumer chat brain (Wave 3.1): one SMS turn for a consumer patient.
 *
 * runPublicChatToolTurn-style loop with the consumer prompt module and the
 * consumer tool registry (tiered; approval-tier tools never advertised).
 * Output is SMS-shaped: short, one question at a time, numbered options.
 */

import { createLogger } from '../../../../packages/common/src/logger';
import type { OpenAIClient } from '../../../../packages/models/src/openai-client';
import { buildConsumerSystemPrompt } from '../../../../packages/models/src/consumer-system-prompt';
import { messageRepository } from '../../../../packages/storage/src/repositories/message-repository';
import { consumerConnectionRepository } from '../../../../packages/storage/src/repositories/consumer-connection-repository';
import { agentActionRepository, agentGoalRepository } from '../../../../packages/storage/src/repositories/agent-goal-repository';
import { escalationTargetRepository } from '../../../../packages/storage/src/repositories/escalation-target-repository';
import type { AgentGoal, Patient, ConsumerConnectionProvider } from '../../../../packages/storage/src/db';
import { getConsumerCaseContext } from '../../../../packages/storage/src/lib/consumer-patient';
import { consumerConnectionsPageUrl } from '../routes/consumer-connections';
import {
  executeConsumerTool,
  getConsumerChatTools,
  type ConsumerToolRuntime,
} from './consumer-tools';

const logger = createLogger('consumer-chat');

export interface ConsumerChatTurnResult {
  reply: string;
  actions: string[];
  toolNames: string[];
  goalIdsTouched: string[];
}

const TOOL_INSTRUCTIONS = `=== TOOLS (how you work) ===
- To FIND something in their email: search_email (specific query, e.g. from a person, "referral", has:attachment) → read_email or extract_referral_options on the right message ids. Never guess what an email said.
- extract_referral_options creates/updates the goal and returns numbered options — present them as a numbered list and ask which one, or whether they'd like you to research them first.
- To ANSWER questions about a doctor/clinic: research_provider (and crawl_clinic_site for a specific page). Provider names only in queries.
- When they pick an option: set_goal_choice. When they mention when they're free: set_goal_preferences.
- Before ANY call, booking, or calendar write: request_approval, then send exactly the short card it returns and wait.
- If a needed account isn't connected: send_connect_link and explain in one line what you'll use it for.
- Emergency symptoms: 9-1-1 first, then create_escalation.
- Never mention tool names to the user. Describe what you did in plain words.`;

export async function buildConsumerToolRuntime(input: {
  patient: Patient;
  organizationId: string | null;
  openaiClient: OpenAIClient;
  source: 'chat' | 'orchestrator';
  now?: Date;
}): Promise<ConsumerToolRuntime & { pendingApprovalSummary: string | null; emergencyContactCount: number; connections: Array<{ provider: string; status: string }> }> {
  const [summaries, activeGoals, pending, contacts] = await Promise.all([
    consumerConnectionRepository.listSummariesByPatient(input.patient.id),
    agentGoalRepository.findActiveByPatient(input.patient.id),
    agentActionRepository.findPendingApprovalForPatient(input.patient.id),
    escalationTargetRepository.listActiveForPatient(input.patient.id).catch(() => []),
  ]);
  const connectedProviders = new Set<ConsumerConnectionProvider>(
    summaries.filter((s) => s.status === 'connected').map((s) => s.provider)
  );
  const pendingSummary =
    pending && (!pending.approvalExpiresAt || pending.approvalExpiresAt.getTime() > (input.now ?? new Date()).getTime())
      ? String((pending.input as Record<string, unknown>).summary ?? `${pending.type} action`)
      : null;
  return {
    patient: input.patient,
    organizationId: input.organizationId,
    openaiClient: input.openaiClient,
    connectedProviders,
    activeGoals,
    source: input.source,
    connectionsPageUrl: consumerConnectionsPageUrl(),
    now: input.now,
    pendingApprovalSummary: pendingSummary,
    emergencyContactCount: contacts.length,
    connections: summaries.map((s) => ({ provider: s.provider, status: s.status })),
  };
}

function localNowString(patient: Patient, now: Date): string {
  const tz = getConsumerCaseContext(patient)?.timezone || 'America/New_York';
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(now);
  } catch {
    return now.toISOString();
  }
}

/** Last N SMS messages as chat history (oldest first). */
async function loadHistory(patientId: string, limit = 14): Promise<Array<{ role: 'user' | 'assistant'; content: string }>> {
  const recent = await messageRepository.findByPatientId(patientId, limit);
  return recent
    .filter((m) => m.channel === 'sms')
    .reverse()
    .map((m) => ({ role: m.direction === 'inbound' ? ('user' as const) : ('assistant' as const), content: m.content }));
}

/** SMS shaping: trim, collapse blank runs, hard cap. */
export function shapeSmsReply(text: string, maxChars = 900): string {
  const cleaned = text
    .replace(/\*\*/g, '')
    .replace(/^#+\s*/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  const cut = cleaned.slice(0, maxChars);
  const lastBreak = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf('. '));
  return (lastBreak > maxChars * 0.6 ? cut.slice(0, lastBreak + 1) : cut).trim();
}

export async function runConsumerChatTurn(input: {
  patient: Patient;
  organizationId: string | null;
  inboundText: string;
  openaiClient: OpenAIClient;
  /** Inbound already persisted by the caller? If false we don't add it to history twice. */
  historyIncludesInbound?: boolean;
  now?: Date;
  maxToolIterations?: number;
}): Promise<ConsumerChatTurnResult> {
  const now = input.now ?? new Date();
  const runtime = await buildConsumerToolRuntime({
    patient: input.patient,
    organizationId: input.organizationId,
    openaiClient: input.openaiClient,
    source: 'chat',
    now,
  });

  const systemPrompt = buildConsumerSystemPrompt({
    context: {
      firstName: input.patient.firstName || 'there',
      connections: runtime.connections,
      activeGoals: runtime.activeGoals.map((g: AgentGoal) => ({ id: g.id, kind: g.kind, goalText: g.goalText, status: g.status })),
      emergencyContactCount: runtime.emergencyContactCount,
      pendingApproval: runtime.pendingApprovalSummary ? { summary: runtime.pendingApprovalSummary } : null,
      localNow: localNowString(input.patient, now),
    },
    language: 'en',
    channel: 'sms',
    toolInstructions: TOOL_INSTRUCTIONS,
  });

  const history = await loadHistory(input.patient.id);
  const conversation: any[] = [{ role: 'system', content: systemPrompt }, ...history];
  if (!input.historyIncludesInbound || history.length === 0 || history[history.length - 1]?.content !== input.inboundText) {
    conversation.push({ role: 'user', content: input.inboundText });
  }

  const tools = getConsumerChatTools(runtime);
  const actions: string[] = [];
  const toolNames: string[] = [];
  const goalIdsTouched = new Set<string>();
  const maxIterations = input.maxToolIterations ?? 5;

  for (let i = 0; i < maxIterations; i += 1) {
    const aiResult = await input.openaiClient.chat({
      feature: 'consumer_chat',
      messages: conversation,
      temperature: 0.4,
      maxTokens: 500,
      tools,
      toolChoice: 'auto',
    });
    if (!aiResult.toolCalls || aiResult.toolCalls.length === 0) {
      const content = aiResult.message.content;
      return {
        reply: shapeSmsReply(typeof content === 'string' && content.trim() ? content : "Got it. What would you like me to do next?"),
        actions,
        toolNames,
        goalIdsTouched: [...goalIdsTouched],
      };
    }
    conversation.push({
      role: 'assistant',
      content: aiResult.message.content ?? null,
      tool_calls: aiResult.toolCalls.map((tc: any) => ({
        id: tc.id,
        type: 'function' as const,
        function: {
          name: tc.function.name,
          arguments: typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments),
        },
      })),
    });
    for (const tc of aiResult.toolCalls) {
      const name = tc.function.name as string;
      const argsStr = typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
      const exec = await executeConsumerTool(name, argsStr, runtime);
      toolNames.push(name);
      if (exec.action) actions.push(exec.action);
      if (exec.goalId) goalIdsTouched.add(exec.goalId);
      conversation.push({ role: 'tool', tool_call_id: tc.id, content: exec.result });
      // A tool that changed goals → refresh the runtime's view for later tools.
      if (exec.goalId) runtime.activeGoals = await agentGoalRepository.findActiveByPatient(input.patient.id);
    }
  }

  const fallback = await input.openaiClient.chat({ feature: 'consumer_chat', messages: conversation, temperature: 0.4, maxTokens: 400 });
  logger.info('Consumer chat turn hit tool-iteration cap', { patientId: input.patient.id, toolNames });
  return {
    reply: shapeSmsReply(
      typeof fallback.message.content === 'string' && fallback.message.content.trim()
        ? fallback.message.content
        : "I've got what I need so far — give me a moment and I'll text you back."
    ),
    actions,
    toolNames,
    goalIdsTouched: [...goalIdsTouched],
  };
}
