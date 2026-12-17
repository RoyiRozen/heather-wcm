/**
 * The episode closure note (plan 3.2): what a human reviews before an ED
 * episode is closed. Pure — the loader assembles the inputs.
 *
 * Contacts made, questions asked and how each was answered (source ids, never
 * free model text), final symptom status, final teach-back gap profile,
 * follow-up status, and the reason for closing.
 */
import type { SymptomTrend } from './cadence';

export interface ClosureInputs {
  reason: 'resolved' | 'window_complete';
  contacts: Array<{ day: number; channel: 'call' | 'sms'; reached: boolean; trend?: SymptomTrend | null; tier?: string | null }>;
  questions: Array<{ questionText: string; outcome: string; sourceIds: string[] }>;
  finalTrend: SymptomTrend | null;
  gaps: Array<{ topic: string; preScore: number | null; effectiveScore: number | null }>;
  followUps: Array<{ type: string; specialty?: string | null; status: string }>;
  escalations: Array<{ level: string; status: string }>;
}

export interface ClosureNote {
  reason: ClosureInputs['reason'];
  summary: string;
  contacts: { total: number; reached: number; byChannel: Record<string, number> };
  questions: Array<{ question: string; answeredFrom: string }>;
  finalSymptomStatus: string;
  gapProfile: ClosureInputs['gaps'];
  followUps: ClosureInputs['followUps'];
  escalations: ClosureInputs['escalations'];
  reviewChecklist: string[];
}

const ANSWERED_FROM: Record<string, string> = {
  answered: 'approved sources',
  interaction_answered: 'medication reference (listed interaction)',
  content_gap: 'NOT ANSWERED — logged as a content gap',
  interaction_deferred: 'deferred to pharmacist',
  medication_change_deferred: 'deferred to prescriber',
  red_flag_first: 'red flags checked first',
};

export function buildClosureNote(input: ClosureInputs): ClosureNote {
  const byChannel: Record<string, number> = {};
  for (const c of input.contacts) byChannel[c.channel] = (byChannel[c.channel] ?? 0) + 1;
  const reached = input.contacts.filter((c) => c.reached).length;
  const finalSymptomStatus = input.finalTrend
    ? { RESOLVED: 'Symptoms resolved (patient report)', BETTER: 'Improving', SAME: 'Unchanged', WORSE: 'Worsening' }[input.finalTrend]
    : 'Not reported';
  const openGaps = input.gaps.filter((g) => (g.effectiveScore ?? 3) <= 2);
  const pendingFollowUps = input.followUps.filter((f) => !['attended', 'booked', 'waived'].includes(f.status));
  const reviewChecklist = [
    ...(openGaps.length ? [`${openGaps.length} teach-back topic(s) never reached 3 — confirm nothing safety-critical is left`] : []),
    ...(pendingFollowUps.length ? [`${pendingFollowUps.length} follow-up(s) not booked or completed`] : []),
    ...(input.questions.some((q) => q.outcome === 'content_gap') ? ['At least one question was never answered (content gap)'] : []),
    ...(input.escalations.some((e) => e.status !== 'resolved') ? ['An escalation is still open'] : []),
  ];
  return {
    reason: input.reason,
    summary: `${reached} of ${input.contacts.length} contacts reached; ${input.questions.length} question(s); final status: ${finalSymptomStatus}; closing because ${input.reason === 'resolved' ? 'symptoms resolved' : 'the 7-day window ended'}.`,
    contacts: { total: input.contacts.length, reached, byChannel },
    questions: input.questions.map((q) => ({
      question: q.questionText,
      answeredFrom: `${ANSWERED_FROM[q.outcome] ?? q.outcome}${q.sourceIds.length ? ` (${q.sourceIds.join(', ')})` : ''}`,
    })),
    finalSymptomStatus,
    gapProfile: input.gaps,
    followUps: input.followUps,
    escalations: input.escalations,
    reviewChecklist,
  };
}
