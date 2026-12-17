/**
 * Papers-first call plan (WS-D): the real model port. Same client and registry
 * as the enrollment scan's chat port (apps/api/src/lib/enrollment-scan/ports.ts):
 * `OpenAIClient` and `resolveLlmModel('ed_call_plan')`, so the model comes from
 * LLM_ROLE_CLINICAL_DECISION_MODEL, then CALL_PLAN_MODEL, then the clinical-decision
 * default, and usage is recorded under the feature name. No provider-specific
 * features are used (JSON mode only), so it runs on the Weill Cornell cloud's
 * model through the same port (6.9).
 *
 * Loaded lazily: importing this module touches no model. The builder adds its own
 * timeout around this call.
 */
import type { CallPlanChatPort } from './build';

export const realCallPlanChat: CallPlanChatPort = async ({ feature, messages, maxTokens, jsonObject }) => {
  const [{ OpenAIClient }, { resolveLlmModel }] = await Promise.all([
    import('../../../../../packages/models/src/openai-client'),
    import('../../../../../packages/models/src/model-roles'),
  ]);
  if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is required for the call plan');
  const resolved = resolveLlmModel(feature);
  const client = new OpenAIClient(process.env.OPENAI_API_KEY, resolved.model);
  const result = await client.chat({
    feature,
    reasoningEffort: resolved.reasoningEffort,
    messages,
    maxTokens,
    ...(jsonObject ? { response_format: { type: 'json_object' as const } } : {}),
  });
  return { text: result.message.content ?? '', model: result.model ?? client.model };
};
