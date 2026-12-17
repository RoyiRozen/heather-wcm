import type {
  Escalation,
  HeatherAction,
  PendingItem,
} from '../../../../packages/storage/src/db';
import { localParts } from '../../../../packages/storage/src/lib/local-time';
import { slaMinutesRemaining } from '../../../../packages/triage/src/escalation-sla';
import {
  PROMISE_AT_RISK_AFTER_MINUTES,
  exceptionSortIndex,
  isExceptionReason,
} from '../../../../packages/triage/src/exceptions';

export const NAVIGATOR_QUEUE_EMPTY_STATE = 'Nothing needs you. Heather has the rest.';

export interface NavigatorQueueInput {
  openHandoffs: HeatherAction[];
  awaitingApproval: HeatherAction[];
  linkedEscalations: Map<string, Escalation>;
  linkedPendingItems: Map<string, PendingItem>;
  recentActionsByPatient: Map<string, HeatherAction[]>;
  patients: Map<string, { initials: string; shortId: string; timeZone: string }>;
  ledgerTotalsToday: { handled: number; total: number };
  now: Date;
  /** Close the loop: the care loops behind care-loop handoffs (kind, title, attempt log). Optional. */
  careLoops?: Map<string, { kind: string; title: string; attempts: Array<{ at: string; rung: string; outcome: string; note?: string }> }>;
}

/** The last few non-wait attempts of a care loop, as short lines for the queue row. */
function loopAttemptLog(attempts: Array<{ at: string; rung: string; outcome: string; note?: string }>): Array<{ at: string; text: string }> {
  return attempts
    .filter((attempt) => attempt.rung !== 'wait')
    .slice(-5)
    .map((attempt) => ({ at: attempt.at, text: `${attempt.rung.replace(/_/g, ' ')}: ${attempt.outcome.replace(/_/g, ' ')}` }));
}

function patientLabel(
  patientId: string,
  patients: NavigatorQueueInput['patients']
): string {
  const patient = patients.get(patientId);
  return patient ? `${patient.initials} (#${patient.shortId})` : 'Participant';
}

function localTime(at: Date, timeZone: string): string {
  const parts = localParts(at, timeZone);
  return `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
}

function promiseAtRisk(handoff: HeatherAction, now: Date): boolean {
  if (!handoff.promisedToPatientAt || handoff.promiseKeptAt || !isExceptionReason(handoff.reason)) {
    return false;
  }
  const threshold = PROMISE_AT_RISK_AFTER_MINUTES[handoff.reason];
  const elapsedMinutes =
    (now.getTime() - new Date(handoff.promisedToPatientAt).getTime()) / 60_000;
  return threshold === 0 ? elapsedMinutes >= 0 : elapsedMinutes > threshold;
}

export function buildNavigatorQueue(input: NavigatorQueueInput): {
  header: { handled: number; total: number; needYou: number; line: string };
  approvals: Array<{ id: string; patientLabel: string; summary: string; at: string }>;
  rows: Array<{
    id: string;
    patientId: string;
    patientLabel: string;
    reason: string;
    proposedAction: string;
    heatherAlreadyDid: Array<{ kind: string; summary: string; at: string }>;
    promiseState: string;
    slaRemainingMinutes: number | null;
    promiseAtRisk: boolean;
    refType?: string;
    refId?: string;
    loop?: { kind: string; title: string; attemptLog: Array<{ at: string; text: string }> };
    actions: Array<{
      type: 'acknowledge_escalation' | 'complete_pending_item' | 'open_patient' | 'place_call';
      label: string;
    }>;
  }>;
} {
  const rows = input.openHandoffs.map((handoff) => {
    if (!handoff.proposedAction || handoff.proposedAction.trim().length === 0) {
      throw new Error(`Navigator queue handoff ${handoff.id} is missing proposedAction`);
    }
    const patient = input.patients.get(handoff.patientId);
    const timeZone = patient?.timeZone ?? 'America/New_York';
    const recent = [...(input.recentActionsByPatient.get(handoff.patientId) ?? [])]
      .filter((action) => action.kind !== 'handoff' && action.kind !== 'found')
      .sort((left, right) => new Date(right.at).getTime() - new Date(left.at).getTime())
      .slice(0, 3)
      .map((action) => ({
        kind: action.kind,
        summary: action.summary,
        at: new Date(action.at).toISOString(),
      }));

    const actions: Array<{
      type: 'acknowledge_escalation' | 'complete_pending_item' | 'open_patient' | 'place_call';
      label: string;
    }> = [];
    if (handoff.refType === 'escalation') {
      actions.push({ type: 'acknowledge_escalation', label: 'Acknowledge escalation' });
    }
    if (handoff.refType === 'pending_item') {
      actions.push({ type: 'complete_pending_item', label: 'Complete pending item' });
    }
    actions.push(
      { type: 'open_patient', label: 'Open patient' },
      { type: 'place_call', label: 'Place call' }
    );

    const careLoop =
      handoff.refType === 'care_loop' && handoff.refId ? input.careLoops?.get(handoff.refId) : undefined;
    const escalation =
      handoff.refType === 'escalation' && handoff.refId
        ? input.linkedEscalations.get(handoff.refId)
        : undefined;

    return {
      id: handoff.id,
      patientId: handoff.patientId,
      patientLabel: patientLabel(handoff.patientId, input.patients),
      reason: handoff.reason ?? 'unspecified',
      proposedAction: handoff.proposedAction.trim(),
      heatherAlreadyDid: recent,
      promiseState: handoff.promisedToPatientAt
        ? `told the patient at ${localTime(new Date(handoff.promisedToPatientAt), timeZone)}`
        : 'patient not yet told',
      slaRemainingMinutes: escalation ? slaMinutesRemaining(escalation, input.now) : null,
      promiseAtRisk: promiseAtRisk(handoff, input.now),
      refType: handoff.refType ?? undefined,
      refId: handoff.refId ?? undefined,
      ...(careLoop ? { loop: { kind: careLoop.kind, title: careLoop.title, attemptLog: loopAttemptLog(careLoop.attempts) } } : {}),
      actions,
      sortAt: new Date(handoff.at).getTime(),
    };
  });

  rows.sort(
    (left, right) =>
      exceptionSortIndex(left.reason) - exceptionSortIndex(right.reason) ||
      left.sortAt - right.sortAt
  );
  const outputRows = rows.map(({ sortAt: _sortAt, ...row }) => row);
  const needYou = outputRows.length;
  const { handled, total } = input.ledgerTotalsToday;

  // Linked pending rows are intentionally supplied by the caller for parity
  // with linked escalation resolution; action availability remains ref-type based.
  void input.linkedPendingItems;

  return {
    header: {
      handled,
      total,
      needYou,
      line: `Heather handled ${handled} of ${total} today. ${needYou} need you.`,
    },
    approvals: [...input.awaitingApproval]
      .sort((left, right) => new Date(left.at).getTime() - new Date(right.at).getTime())
      .map((action) => ({
        id: action.id,
        patientLabel: patientLabel(action.patientId, input.patients),
        summary: action.summary,
        at: new Date(action.at).toISOString(),
      })),
    rows: outputRows,
  };
}
