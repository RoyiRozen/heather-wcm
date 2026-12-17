/**
 * Teach-back v3 per contact (WS-C): which teach-back section a call renders.
 * Pure. The call sites (voice-phase-config.ts, phone and web) check the switch
 * and pass this to `buildDiagnosisModuleBlock` as `teachBackV3`.
 *
 *  - In the ED (Day 0): every module item, one pass by topic.
 *  - At home (Day 2, Day 7, any other at-home call): only the topics still open
 *    from earlier contacts, within the D13 limits; nothing for closed topics.
 */
import type { DiagnosisModuleBlockOptions, EdDiagnosisModule, TeachBackHistory } from '../ed-diagnosis-modules';
import { teachBackTopicsOfModule } from '../ed-diagnosis-modules';
import type { TopicAttempt } from '../teach-back-v2/topics';
import { selectReinforcementTopics, teachBackV3TopicStates, teachBackV3TouchpointFor } from './gaps';

/** What a contact's teach-back section needs, beyond the module itself. */
export interface TeachBackV3ContactInputs {
  /** The episode's topic attempts (teach_back_attempts rows with a topic), when loaded. */
  attempts?: readonly TopicAttempt[];
  /** The running touchpoint's purpose (Day 2 vs Day 7), when known. */
  touchpointPurpose?: string | null;
}

export function buildTeachBackV3ModuleOption(input: {
  setting: 'in_ed' | 'at_home';
  module: Pick<EdDiagnosisModule, 'teachBackItems'> | undefined;
  history?: TeachBackHistory;
  contact?: TeachBackV3ContactInputs;
  /** Fallback purpose (the transitions lane's), when the contact inputs carry none. */
  purpose?: string | null;
}): NonNullable<DiagnosisModuleBlockOptions['teachBackV3']> {
  if (input.setting === 'in_ed') return { mode: 'in_ed' };
  const touchpoint = teachBackV3TouchpointFor(input.contact?.touchpointPurpose ?? input.purpose ?? null);
  const states = teachBackV3TopicStates({ attempts: input.contact?.attempts, history: input.history });
  const reinforceTopics = input.module
    ? selectReinforcementTopics({ touchpoint, available: teachBackTopicsOfModule(input.module), states })
    : [];
  return { mode: 'at_home', touchpoint, reinforceTopics };
}
