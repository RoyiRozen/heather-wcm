/**
 * The "Discharge plan" card's data (close the loop, C5.6 → C7.1). Pure.
 *
 * Three groups — Done (with an evidence pill), In progress (what Heather is
 * doing, next check), Needs you (one-tap proposals and handoffs with the
 * attempt log). Test-mode payer answers and the mock payer are flagged so the
 * card can label them; nothing here is a result value, a member id or a name.
 */
import type { CareLoop, HeatherAction } from '../../../../../packages/storage/src/schema';
import { loopTitle } from './text';

export type EvidencePill =
  | 'EHR'
  | 'Payer'
  | 'Pharmacy call'
  | 'Clinic call'
  | 'Supplier call'
  | 'Agency call'
  | 'Ride line call'
  | 'Care team'
  | 'Patient said'
  | 'Teach-back';

export interface DischargePlanLoopView {
  id: string;
  kind: CareLoop['kind'];
  title: string;
  group: 'done' | 'in_progress' | 'needs_you';
  status: CareLoop['status'];
  evidence: { pill: EvidencePill; testMode: boolean; mockPayer: boolean } | null;
  dueBy: string | null;
  nextCheckAt: string | null;
  patientAsks: number;
  openAsk: string | null;
  lastSkipReason: string | null;
  proposal: { actionId: string; summary: string; state: 'awaiting_approval' | 'approved' | 'executed' | 'declined' } | null;
  handoff: { actionId: string; reason: string | null; proposedAction: string | null; summary: string } | null;
  attemptLog: Array<{ at: string; text: string }>;
  closedAt: string | null;
}

function evidencePill(loop: CareLoop): EvidencePill | null {
  switch (loop.closure?.verifiedBy) {
    case 'ehr':
      return 'EHR';
    case 'payer':
      return 'Payer';
    case 'care_team':
      return 'Care team';
    case 'patient_report':
      return 'Patient said';
    case 'teach_back':
      return 'Teach-back';
    case 'third_party_call':
      return loop.kind === 'prescription_fill'
        ? 'Pharmacy call'
        : loop.kind === 'dme_delivery'
          ? 'Supplier call'
          : loop.kind === 'home_health_start'
            ? 'Agency call'
            : loop.kind === 'transport'
              ? 'Ride line call'
              : 'Clinic call';
    default:
      return null;
  }
}

const RUNG_TEXT: Record<string, (outcome: string, note?: string) => string> = {
  third_party_call: (_o, note) => `Asked for a call (${(note ?? 'status').replace(/_/g, ' ')})`,
  eligibility_check: (o) => `Checked coverage with the payer: ${o}`,
  benefit_check: (o) => `Checked the ride benefit: ${o}`,
  pa_submit: (o) => `Sent the prior authorization: ${o}`,
  pa_inquire: (o) => `Asked the payer for a decision: ${o}`,
  ehr_dispense: (o) => `Checked the chart for a dispense: ${o.replace(/_/g, ' ')}`,
  ehr_attendance: (o) => `Checked the chart for the visit: ${o.replace(/_/g, ' ')}`,
  result_reread: (o) => `Re-read the result status: ${o}`,
  propose: (o) => `Asked the care team to approve: ${o.replace(/_/g, ' ')}`,
  patient_agenda: (o) => `Added a question for the patient (${o.split(':')[0].replace(/^ask_/, '').replace(/_/g, ' ')})`,
  spawn_loop: (o) => `Opened: ${o.replace(/_/g, ' ')}`,
  route: () => 'Routed the visit',
  hold: () => 'Paused: outreach hold',
  handoff: (o) => `Handoff: ${o.replace(/_/g, ' ')}`,
  released: () => 'Released: the prior authorization was approved',
  proposal: (o) => o.replace(/_/g, ' '),
  post_contact: (o) => (o === 'ask_answered' ? 'The patient answered' : 'Question still open'),
};

const capitalize = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : text);

export function buildDischargePlanView(loops: CareLoop[], actions: HeatherAction[]): DischargePlanLoopView[] {
  const byLoop = new Map<string, HeatherAction[]>();
  for (const action of actions) {
    if (action.refType !== 'care_loop' || !action.refId) continue;
    const list = byLoop.get(action.refId) ?? [];
    list.push(action);
    byLoop.set(action.refId, list);
  }

  return loops
    .filter((l) => l.status !== 'cancelled')
    .map((loop) => {
      const loopActions = (byLoop.get(loop.id) ?? []).sort((a, b) => b.at.getTime() - a.at.getTime());
      const proposalRow = loopActions.find((a) => a.approvalRequired);
      const proposal = proposalRow
        ? {
            actionId: proposalRow.id,
            summary: proposalRow.summary,
            state: (proposalRow.executionRef === 'declined'
              ? 'declined'
              : proposalRow.executedAt
                ? 'executed'
                : proposalRow.approvedAt
                  ? 'approved'
                  : 'awaiting_approval') as 'awaiting_approval' | 'approved' | 'executed' | 'declined',
          }
        : null;
      const handoffRow = loop.handoffActionId ? loopActions.find((a) => a.id === loop.handoffActionId) : undefined;
      const evidence = (loop.details.evidence ?? []) as Array<{ testMode?: boolean; mock?: boolean }>;
      const pill = evidencePill(loop);
      const done = ['closed_verified', 'closed_reported', 'waived'].includes(loop.status);
      const needsYou = loop.status === 'handed_off' || proposal?.state === 'awaiting_approval';
      const ask = loop.details.ask as { key?: string; answeredAt?: string } | null | undefined;
      return {
        id: loop.id,
        kind: loop.kind,
        title: capitalize(loopTitle(loop)),
        group: done ? 'done' : needsYou ? 'needs_you' : 'in_progress',
        status: loop.status,
        evidence: pill
          ? {
              pill,
              testMode: evidence.some((e) => e.testMode) || (loop.details.coverage as { testMode?: boolean } | undefined)?.testMode === true,
              mockPayer: evidence.some((e) => e.mock) || (loop.details.pa as { mockPayer?: boolean } | undefined)?.mockPayer === true,
            }
          : null,
        dueBy: loop.dueBy ? loop.dueBy.toISOString() : null,
        nextCheckAt: loop.nextCheckAt ? loop.nextCheckAt.toISOString() : null,
        patientAsks: loop.patientAsks,
        openAsk: ask?.key && !ask.answeredAt ? ask.key : null,
        lastSkipReason: typeof loop.details.lastSkipReason === 'string' ? loop.details.lastSkipReason : null,
        proposal,
        handoff: handoffRow
          ? { actionId: handoffRow.id, reason: handoffRow.reason ?? null, proposedAction: handoffRow.proposedAction ?? null, summary: handoffRow.summary }
          : null,
        attemptLog: (loop.attempts ?? [])
          .filter((a) => a.rung !== 'wait' && RUNG_TEXT[a.rung])
          .slice(-10)
          .map((a) => ({ at: a.at, text: RUNG_TEXT[a.rung](a.outcome, a.note) })),
        closedAt: loop.closedAt ? loop.closedAt.toISOString() : null,
      } satisfies DischargePlanLoopView;
    });
}
