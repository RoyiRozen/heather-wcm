/**
 * G7 — what Heather PROPOSES after an ED call, as a pure decision.
 *
 * "One approval, no task": when a medication barrier is recorded on an ED-lane
 * call, the post-call pass proposes ONE action the navigator can execute with a
 * single tap. It is a `heather_actions` row (`outcome: 'awaiting_approval'`),
 * never a pending item — a task is a thing a person has to go and do, and the
 * whole claim of this lane is that Heather already did it.
 *
 * The rules, all of them decided here so the orchestrator stays a sequencer:
 *
 *   cost / denied_by_insurance / prior_auth_required / pharmacy_stockout
 *       → a PHARMACY CALL proposal. Heather rings the pharmacy and finds out
 *         what is actually possible (price, generic, stock, prior auth).
 *   transportation
 *       → a TRANSPORT CALL proposal, but ONLY when the org has a
 *         `community_resource` destination tagged transport. With no ride line
 *         to dial there is nothing to approve, so it falls back to the resource
 *         SMS, which needs no approval because a text is not an irreversible
 *         third-party action.
 *   other
 *       → nothing. An unclassified barrier is not a thing Heather knows how to
 *         act on, and proposing a call she cannot script is worse than silence.
 *
 * DEDUPED PER (patient, kind, day): a patient who mentions the same barrier on
 * Tuesday's and Thursday's calls gets one proposal per day, not one per call.
 *
 * The refill request to the prescriber (FEATURE_REFILL_ROUTING) is untouched:
 * the proposal is IN ADDITION. They answer different questions — the prescriber
 * is asked to fix the prescription, the pharmacy is asked what is possible now.
 *
 * No DB, no clock, no flag reads: `decideActionProposals` takes facts and
 * returns intents.
 */

/** The product's medication-barrier vocabulary (`medications.access_barrier_reason`). */
export type MedicationAccessBarrier =
  | 'denied_by_insurance'
  | 'prior_auth_required'
  | 'cost'
  | 'transportation'
  | 'pharmacy_stockout'
  | 'other';

/** A medication with an open, unresolved access barrier. */
export interface BarrierMedication {
  id: string;
  name: string;
  barrier: MedicationAccessBarrier;
  /** Free text the patient gave. Never put into a proposal summary verbatim. */
  detail?: string | null;
  reportedAt: Date;
}

/** A destination the org has configured, as much of it as this decision needs. */
export interface ProposalDestination {
  id: string;
  kind: string;
  label: string;
  phone?: string | null;
  notes?: string | null;
  address?: string | null;
  isActive: boolean;
}

export interface ActionProposalInput {
  /** Medications with an open barrier, reported within this contact's window. */
  medications: BarrierMedication[];
  /** The org's active destinations, for the transport lookup. */
  destinations: ProposalDestination[];
  /**
   * Proposal kinds already recorded for this patient TODAY, as
   * `<executionType>:<callKind|sms>` keys. Anything already here is skipped.
   */
  alreadyProposedToday: readonly string[];
  /** A pharmacy the patient uses, when one is on file. Optional. */
  pharmacy?: { name: string; phone: string } | null;
}

export type ProposedExecution =
  | {
      type: 'third_party_call';
      callKind: 'pharmacy';
      destinationPhone: string;
      /** The brief facts the executor stores on the request row. */
      brief: {
        pharmacyName: string;
        prescriptionName: string;
        barrier: MedicationAccessBarrier;
      };
    }
  | {
      type: 'third_party_call';
      callKind: 'transport';
      destinationPhone: string;
      brief: {
        serviceName: string;
        destinationAddress: string;
        timeWindow: string;
      };
    }
  | { type: 'sms_resource'; body: string };

export interface ActionProposal {
  /** `confirmed` for a pharmacy call, `booked` for a ride, `texted` for an SMS. */
  kind: 'confirmed' | 'booked' | 'texted';
  /** One plain sentence, de-identified: no name, no phone, no date. */
  summary: string;
  execution: ProposedExecution;
  /** The dedupe key this proposal occupies for the day. */
  dedupeKey: string;
}

/** The barriers a pharmacy call can actually help with. */
const PHARMACY_BARRIERS: ReadonlySet<MedicationAccessBarrier> = new Set([
  'cost',
  'denied_by_insurance',
  'prior_auth_required',
  'pharmacy_stockout',
]);

const BARRIER_PHRASE: Record<MedicationAccessBarrier, string> = {
  cost: 'the patient could not afford it',
  denied_by_insurance: 'the insurer would not cover it',
  prior_auth_required: 'the insurer wanted a prior authorization',
  pharmacy_stockout: 'the pharmacy did not have it',
  transportation: 'the patient could not get to the pharmacy',
  other: 'the patient has not picked it up',
};

export const PHARMACY_PROPOSAL_KEY = 'third_party_call:pharmacy';
export const TRANSPORT_PROPOSAL_KEY = 'third_party_call:transport';
export const TRANSPORT_SMS_PROPOSAL_KEY = 'sms_resource:transport';

/**
 * Is this destination a transport resource? Matches
 * `appendTransportationResources` in `followup-routing.ts` exactly — a
 * `community_resource` whose label or notes mention transport — so the routing
 * table and the proposal agree on what "a ride line" is. Restating the rule
 * would let the two drift.
 */
export function isTransportResource(destination: ProposalDestination): boolean {
  return (
    destination.isActive &&
    destination.kind === 'community_resource' &&
    `${destination.label} ${destination.notes ?? ''}`.toLowerCase().includes('transport')
  );
}

/**
 * The proposals this contact earns. At most one per dedupe key, at most one
 * pharmacy call and one transport action per pass — a patient with three
 * unaffordable medicines gets ONE pharmacy call about the first of them, not
 * three calls to the same counter.
 */
export function decideActionProposals(input: ActionProposalInput): ActionProposal[] {
  const taken = new Set(input.alreadyProposedToday);
  const proposals: ActionProposal[] = [];

  const byReportedAt = [...input.medications].sort(
    (a, b) => a.reportedAt.getTime() - b.reportedAt.getTime()
  );

  // --- pharmacy ---------------------------------------------------------
  const pharmacyCandidate = byReportedAt.find((medication) =>
    PHARMACY_BARRIERS.has(medication.barrier)
  );
  if (pharmacyCandidate && !taken.has(PHARMACY_PROPOSAL_KEY) && input.pharmacy?.phone) {
    proposals.push({
      kind: 'confirmed',
      // The medicine's NAME is a clinical fact about the patient, so it stays
      // out of the ledger sentence; it rides on the execution brief, which is
      // what the call itself needs and is not rendered on the receipt.
      summary: `Call the pharmacy about a prescription that was not picked up because ${BARRIER_PHRASE[pharmacyCandidate.barrier]}, and find out what is possible.`,
      execution: {
        type: 'third_party_call',
        callKind: 'pharmacy',
        destinationPhone: input.pharmacy.phone,
        brief: {
          pharmacyName: input.pharmacy.name,
          prescriptionName: pharmacyCandidate.name,
          barrier: pharmacyCandidate.barrier,
        },
      },
      dedupeKey: PHARMACY_PROPOSAL_KEY,
    });
  }

  // --- transport --------------------------------------------------------
  const hasTransportBarrier = byReportedAt.some(
    (medication) => medication.barrier === 'transportation'
  );
  if (hasTransportBarrier) {
    const rideLine = input.destinations.find(
      (destination) => isTransportResource(destination) && Boolean(destination.phone)
    );
    if (rideLine?.phone && !taken.has(TRANSPORT_PROPOSAL_KEY)) {
      proposals.push({
        kind: 'booked',
        summary:
          'Call the community ride service and book transport, because a transportation barrier is keeping the patient from their medicine.',
        execution: {
          type: 'third_party_call',
          callKind: 'transport',
          destinationPhone: rideLine.phone,
          brief: {
            serviceName: rideLine.label,
            destinationAddress: rideLine.address ?? 'the pharmacy on file',
            timeWindow: 'the next available pickup during pharmacy opening hours',
          },
        },
        dedupeKey: TRANSPORT_PROPOSAL_KEY,
      });
    } else if (!rideLine && !taken.has(TRANSPORT_SMS_PROPOSAL_KEY)) {
      // No ride line configured: there is nothing to dial, so the fallback is
      // the resource text the routing table already sends for a transportation
      // barrier. A text is not an irreversible third-party action, but it is
      // still proposed rather than sent, so the navigator sees one consistent
      // queue rather than two different rules for two kinds of help.
      const resources = input.destinations.filter(isTransportResource);
      const body =
        resources.length > 0
          ? `Transportation help: ${resources
              .map((resource) => `${resource.label}${resource.phone ? `: ${resource.phone}` : ''}`)
              .join('; ')}`
          : '';
      if (body) {
        proposals.push({
          kind: 'texted',
          summary:
            'Text the community transportation resources, because a transportation barrier is keeping the patient from their medicine.',
          execution: { type: 'sms_resource', body },
          dedupeKey: TRANSPORT_SMS_PROPOSAL_KEY,
        });
      }
    }
  }

  return proposals;
}
