/**
 * The call agenda on an ED-discharge call (Oct 15, 2026).
 *
 * `weight` and `fluids_salt` are required HF topics (voice-stage-context.ts
 * REQUIRED_TOPICS), and buildCallAgenda pre-resolves nothing, so every ED call
 * started with both pending: the per-turn agenda state named them and the
 * end_conversation completion gate could refuse the goodbye with "Still to
 * cover: weight, fluids_salt". No ED call has a daily weight or a fluid and
 * salt plan, so both are pre-resolved `not_applicable` (the same thing the
 * wound care call does, which is an ED call too). Every other call's agenda is
 * returned unchanged.
 */
import type { CallAgenda } from './voice-stage-context';

const NOT_APPLICABLE_ON_ED_CALLS = ['weight', 'fluids_salt'] as const;

export function applyEdCallAgenda(agenda: CallAgenda, edCall: boolean): CallAgenda {
  if (!edCall) return agenda;
  const skip = new Set<string>(NOT_APPLICABLE_ON_ED_CALLS);
  return {
    ...agenda,
    orderedTopics: [...agenda.orderedTopics.filter((topic) => !skip.has(topic)), ...NOT_APPLICABLE_ON_ED_CALLS],
    topicStatuses: { ...agenda.topicStatuses, weight: 'not_applicable', fluids_salt: 'not_applicable' },
  };
}
