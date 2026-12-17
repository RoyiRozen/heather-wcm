/**
 * The BACKEND half of the GPT-Live prompt split (Wave 2.2).
 *
 * GPT-Live runs two models: a voice model that talks to the patient
 * (`session.instructions`, built by `packages/models/src/live-voice-prompt.ts`)
 * and a delegated Responses backend that reasons and calls tools
 * (`delegation.responses`, built here).
 *
 * The division is deliberate: the voice prompt holds what it takes to SOUND
 * like Heather and be safe before anything returns; this one holds everything
 * that decides WHAT TO DO — scope, agenda, clinical policy, escalation zones,
 * tool policy, memory, and the chart.
 *
 * Two properties that make this cheaper than the Realtime engine:
 *
 *  - The Realtime engine rewrites its whole prompt roughly ten times per call
 *    (each one breaking the provider's prefix cache). Here the session prompt
 *    is immutable and only the delegation sub-config can be updated, so
 *    identity verification is ONE `session.update` per call.
 *  - Everything is composed from the SAME builders the Realtime engine uses,
 *    via a `target` option — so a wording change lands on both engines and in
 *    the evals, rather than drifting between two copies.
 */

import { DEV_INSPECT_TOOL, DEV_INSPECT_TOOL_NAME } from './voice-dev-mode';
import { isFeatureEnabled } from './feature-flags';
import {
  buildRealtimeAutoInstructions,
  type RealtimeAutoPromptOptions,
} from './voice-phase-config';

/** A Responses-API function tool, as handed to `delegation.responses.tools`. */
export interface LiveBackendTool {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LiveBackendConfig {
  instructions: string;
  tools: LiveBackendTool[];
  reasoning: { effort: 'low' | 'medium' };
}

export type LiveBackendState = 'gate' | 'verified';

export interface LiveBackendConfigInput {
  state: LiveBackendState;
  language: 'en';
  /** The full realtime tool set for this call, from `buildRealtimeTools`. */
  realtimeTools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
  /** Everything the shared prompt builder needs; `target` is forced below. */
  prompt: Omit<RealtimeAutoPromptOptions, 'identityVerified' | 'target'>;
  /** An ED-discharge composite replaces the HF body entirely. */
  edCompositePrompt?: string;
  /** Bump reasoning while an escalation is live. */
  escalationActive?: boolean;
}

/**
 * The tools the backend may call BEFORE identity is verified.
 *
 * Deliberately tiny: until the caller is confirmed, nothing may read or write
 * the chart. `reroute_call` and `record_third_party_permission` are here
 * because both are ways OUT of a call that should not require PHI, and
 * `dev_inspect` only exists behind FEATURE_VOICE_DEV_MODE.
 */
const GATE_TOOL_NAMES = new Set([
  'verify_patient_identity',
  'record_third_party_permission',
  'end_conversation',
  'reroute_call',
  DEV_INSPECT_TOOL_NAME,
]);

/**
 * Sentences that ask for a SPOKEN preamble, stripped from tool descriptions on
 * the live backend only.
 *
 * On the Realtime engine the model that calls the tool is also the one
 * speaking, so "a short spoken preamble is okay" is sensible. Here the backend
 * never speaks — leaving those sentences in tells it to emit filler that the
 * voice model would then read aloud as if it were the answer.
 */
const PREAMBLE_SENTENCE_PATTERNS: RegExp[] = [
  /\s*A short spoken preamble is okay[^.]*\./gi,
  /\s*[Ee]mit a brief preamble[^.]*\./gi,
  /\s*You may say a brief line before calling[^.]*\./gi,
];

function stripPreambleSentences(description: string): string {
  let out = description;
  for (const pattern of PREAMBLE_SENTENCE_PATTERNS) {
    out = out.replace(pattern, '');
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

/**
 * Realtime tool shape → Responses `function` tool shape.
 *
 * Body copied from `responseToolsFromRealtimeTools`
 * (`packages/evals/src/hf-safety-comparison/responses-client.ts`) rather than
 * imported: the API importing from the evals package would be a new and
 * backwards dependency direction for six lines of mapping.
 */
export function toResponsesTools(
  realtimeTools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>
): LiveBackendTool[] {
  return realtimeTools.map((tool) => ({
    type: 'function' as const,
    name: tool.name,
    description: stripPreambleSentences(tool.description || ''),
    parameters: tool.parameters || {},
  }));
}

/** The gate tool set, filtered by the same flags the Realtime engine uses. */
function gateTools(realtimeTools: LiveBackendConfigInput['realtimeTools']): LiveBackendTool[] {
  const available = realtimeTools.filter((tool) => GATE_TOOL_NAMES.has(tool.name));
  const tools = toResponsesTools(available);
  if (isFeatureEnabled('FEATURE_VOICE_DEV_MODE') && !tools.some((t) => t.name === DEV_INSPECT_TOOL_NAME)) {
    tools.push({
      type: 'function',
      name: DEV_INSPECT_TOOL.name,
      description: DEV_INSPECT_TOOL.description ?? '',
      parameters: (DEV_INSPECT_TOOL.parameters as Record<string, unknown>) ?? {},
    });
  }
  return tools;
}

/**
 * Build `delegation.responses` for one call, in one of two states.
 *
 * `gate` — pre-identity. No chart, no call guidance, no patient summary, and
 * only the gate tools. This is the state every call starts in, except the
 * Clinical Studio and in-ED teach-back exemptions, which start `verified`.
 *
 * `verified` — the full composition, sent once via `session.update` when
 * `verify_patient_identity` succeeds.
 */
export function buildLiveBackendConfig(input: LiveBackendConfigInput): LiveBackendConfig {
  const verified = input.state === 'verified';

  const instructions = input.edCompositePrompt?.trim()
    ? input.edCompositePrompt.trim()
    : buildRealtimeAutoInstructions({
        ...input.prompt,
        identityVerified: verified,
        // The gate state must never carry chart material, even if a caller
        // passes it — this is the PHI boundary, not a formatting preference.
        compactPatientSummary: verified ? input.prompt.compactPatientSummary : undefined,
        callGuidance: verified ? input.prompt.callGuidance : undefined,
        sessionInstructions: verified ? input.prompt.sessionInstructions : undefined,
        currentContext: verified ? input.prompt.currentContext : undefined,
        target: 'live_backend',
      });

  const tools = verified
    ? toResponsesTools(input.realtimeTools)
    : gateTools(input.realtimeTools);

  return {
    instructions,
    tools,
    // An active escalation is the one moment worth paying for deeper reasoning.
    reasoning: { effort: input.escalationActive ? 'medium' : 'low' },
  };
}
