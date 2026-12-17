/**
 * The model call behind the triage decision: one proposal, bounded in time.
 * A timeout, a missing key, an error or anything that is not exactly one
 * proposal object comes back as null with a status; the caller's verifier
 * turns null into "a clinician reviews today" (never a 9-1-1 line).
 */
import { OpenAIClient } from '../../../../../packages/models/src/openai-client';
import { resolveLlmModel } from '../../../../../packages/models/src/model-roles';
import {
  buildTriageSystemPrompt,
  buildTriageUserPrompt,
  parseTriageProposal,
} from '../../../../../packages/triage/src/triage-decision/prompt';
import type { TriageContext, TriageFacts, TriageProposal } from '../../../../../packages/triage/src/triage-decision/types';
import { triageDecisionTimeoutMs } from './settings';

export type ProposalStatus = 'ok' | 'timeout' | 'no_model' | 'invalid' | 'error';

export interface ProposeResult {
  proposal: TriageProposal | null;
  status: ProposalStatus;
  latencyMs: number;
  model: string | null;
}

export interface ProposeDeps {
  /** Returns the model's raw text. Absent = the real client (needs OPENAI_API_KEY). */
  callModel?: (system: string, user: string) => Promise<string>;
  timeoutMs?: number;
  now?: () => number;
}

export async function proposeTriage(
  input: { facts: TriageFacts; context: TriageContext; patientId?: string | null },
  deps: ProposeDeps = {}
): Promise<ProposeResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  const resolved = resolveLlmModel('triage_decision');
  const done = (proposal: TriageProposal | null, status: ProposalStatus): ProposeResult => ({
    proposal,
    status,
    latencyMs: Math.max(0, now() - started),
    model: deps.callModel ? 'injected' : resolved.model,
  });

  const callModel =
    deps.callModel ??
    (process.env.OPENAI_API_KEY
      ? async (system: string, user: string) => {
          const client = new OpenAIClient(process.env.OPENAI_API_KEY as string, resolved.model);
          const response = await client.chat({
            feature: 'triage_decision',
            usageContext: { patientId: input.patientId ?? undefined },
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: user },
            ],
            temperature: 0,
            maxTokens: 500,
            reasoningEffort: resolved.reasoningEffort,
            response_format: { type: 'json_object' },
          });
          return response.message.content ?? '';
        }
      : null);
  if (!callModel) return done(null, 'no_model');

  const timeoutMs = deps.timeoutMs ?? triageDecisionTimeoutMs();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
    timer.unref?.();
  });
  try {
    const raced = await Promise.race([
      callModel(buildTriageSystemPrompt(input.context), buildTriageUserPrompt(input.facts)),
      timeout,
    ]);
    if (raced === 'timeout') return done(null, 'timeout');
    const proposal = parseTriageProposal(raced);
    return done(proposal, proposal ? 'ok' : 'invalid');
  } catch {
    return done(null, 'error');
  } finally {
    if (timer) clearTimeout(timer);
  }
}
