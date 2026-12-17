/**
 * Deterministic payer-aware routing for ED-transition follow-up requirements.
 * Pure rules keep destination selection shared and testable without storage,
 * network, model, or wall-clock dependencies.
 */
export type RequirementType = 'pcp' | 'specialist' | 'ed_recheck' | 'imaging' | 'lab' | 'wound_check' | 'other';

export type DestinationKind =
  | 'specialist_clinic'
  | 'pcp_clinic'
  | 'fqhc'
  | 'community_health_center'
  | 'financial_counseling'
  | 'coverage_enrollment_assister'
  | 'charity_pharmacy'
  | 'community_resource'
  | 'wound_center';

export type SchedulingMode = 'coordinator_call' | 'patient_calls' | 'referral_only' | 'info_only';
export type CoverageConfidence = 'record_confirmed' | 'record_only' | 'patient_only' | 'conflict' | 'unknown';

export type FollowupDestination = {
  id: string;
  kind: DestinationKind;
  label: string;
  specialties: string[];
  payerClasses: string[];
  schedulingMode: SchedulingMode;
  phone?: string | null;
  address?: string | null;
  notes?: string | null;
  priorityOrder: number;
  isActive: boolean;
  networkStatus?: 'in_network' | 'out_of_network' | 'unknown';
};

export type RoutingInput = {
  requirement: { type: RequirementType; specialty?: string | null; dueBy?: Date | null };
  coverage: {
    payerClass: 'commercial' | 'medicare' | 'medicaid' | 'uninsured' | 'unknown';
    confidence: CoverageConfidence;
  };
  destinations: FollowupDestination[];
  sdohFlags?: Array<'transportation' | 'financial_strain' | 'housing_stability'>;
  hasMedicationsToStart?: boolean;
  now: Date;
};

export type RoutingDecision = {
  action: 'coordinator_call' | 'patient_calls' | 'info_sms' | 'care_team_task' | 'no_action_until_coverage_known';
  destinationId?: string;
  destinationLabel?: string;
  phone?: string;
  networkStatus?: 'in_network' | 'out_of_network' | 'unknown';
  secondary?: Array<{ destinationId: string; kind: DestinationKind; reason: string }>;
  basis: string[];
  careTeamTaskDescription?: string;
};

const COMMUNITY_KINDS: DestinationKind[] = ['fqhc', 'community_health_center'];

function ordered(destinations: FollowupDestination[]): FollowupDestination[] {
  return [...destinations].sort(
    (left, right) => left.priorityOrder - right.priorityOrder || left.label.localeCompare(right.label)
  );
}

function includesIgnoreCase(values: string[], expected: string): boolean {
  return values.some((value) => value.toLowerCase() === expected.toLowerCase());
}

function actionFor(mode: SchedulingMode): RoutingDecision['action'] {
  if (mode === 'coordinator_call') return 'coordinator_call';
  if (mode === 'patient_calls') return 'patient_calls';
  if (mode === 'info_only') return 'info_sms';
  return 'care_team_task';
}

function withPrimary(destination: FollowupDestination, basis: string[]): RoutingDecision {
  return {
    action: actionFor(destination.schedulingMode),
    destinationId: destination.id,
    destinationLabel: destination.label,
    ...(destination.phone ? { phone: destination.phone } : {}),
    ...(destination.networkStatus ? { networkStatus: destination.networkStatus } : {}),
    basis,
  };
}

function appendTransportationResources(input: RoutingInput, decision: RoutingDecision): RoutingDecision {
  if (!input.sdohFlags?.includes('transportation')) return decision;

  const resources = ordered(
    input.destinations.filter(
      (destination) =>
        destination.isActive &&
        destination.kind === 'community_resource' &&
        `${destination.label} ${destination.notes ?? ''}`.toLowerCase().includes('transport')
    )
  );
  if (resources.length === 0) return decision;

  return {
    ...decision,
    secondary: [
      ...(decision.secondary ?? []),
      ...resources.map((destination) => ({
        destinationId: destination.id,
        kind: destination.kind,
        reason: 'Transportation resource for an identified transportation barrier',
      })),
    ],
    basis: [...decision.basis, `Rule 7: added ${resources.length} transportation resource secondary destination(s).`],
  };
}

/**
 * Secondary destinations offered to an uninsured patient. Extracted so the
 * additive wound-center rule can attach the same list the uninsured branch
 * builds today; the uninsured branch's own inline construction is untouched.
 */
function uninsuredSecondaries(
  input: RoutingInput,
  active: FollowupDestination[]
): RoutingDecision['secondary'] {
  const secondaryKinds: Array<{ kind: DestinationKind; reason: string }> = [
    { kind: 'financial_counseling', reason: 'Financial counseling for an uninsured patient' },
    { kind: 'coverage_enrollment_assister', reason: 'Coverage enrollment assistance for an uninsured patient' },
  ];
  if (input.hasMedicationsToStart === true) {
    secondaryKinds.push({ kind: 'charity_pharmacy', reason: 'Charity pharmacy support for medications to start' });
  }
  return secondaryKinds.flatMap(({ kind, reason }) => {
    const destination = ordered(active.filter((item) => item.kind === kind))[0];
    return destination ? [{ destinationId: destination.id, kind: destination.kind, reason }] : [];
  });
}

function fallbackDecision(input: RoutingInput, basis: string[], careTeamTaskDescription?: string): RoutingDecision {
  return {
    action: 'care_team_task',
    basis: [
      ...basis,
      `Rule 8: no candidate destination existed for ${input.requirement.type} with ${input.coverage.payerClass} coverage.`,
    ],
    careTeamTaskDescription:
      careTeamTaskDescription ??
      `[Follow-up] No destination configured for ${input.requirement.type} with ${input.coverage.payerClass} coverage`,
  };
}

export function routeFollowup(input: RoutingInput): RoutingDecision {
  if (input.requirement.type === 'ed_recheck') {
    return appendTransportationResources(input, {
      action: 'care_team_task',
      basis: ['Rule 1: ED re-check requires a clinical care-team task owned by the ED team.'],
    });
  }

  if (input.coverage.payerClass === 'unknown' || input.coverage.confidence === 'conflict') {
    return appendTransportationResources(input, {
      action: 'no_action_until_coverage_known',
      basis: ['Rule 2: coverage is unknown or conflicting and must be confirmed before routing.'],
      careTeamTaskDescription: `[Follow-up] Coverage unknown; confirm before routing ${input.requirement.type}`,
    });
  }

  const active = input.destinations.filter((destination) => destination.isActive);
  const baseKind: DestinationKind = input.requirement.type === 'specialist' ? 'specialist_clinic' : 'pcp_clinic';
  const candidateKinds = new Set<DestinationKind>([baseKind]);
  if (input.coverage.payerClass === 'medicaid' || input.coverage.payerClass === 'uninsured') {
    for (const kind of COMMUNITY_KINDS) candidateKinds.add(kind);
  }

  const candidates = ordered(
    active.filter(
      (destination) =>
        candidateKinds.has(destination.kind) &&
        (destination.specialties.length === 0 ||
          (input.requirement.specialty !== null &&
            input.requirement.specialty !== undefined &&
            includesIgnoreCase(destination.specialties, input.requirement.specialty))) &&
        (destination.payerClasses.length === 0 ||
          includesIgnoreCase(destination.payerClasses, input.coverage.payerClass))
    )
  );

  const pcpFallbackType = ['imaging', 'lab', 'wound_check', 'other'].includes(input.requirement.type);
  const basis = [
    candidates.length === 0 && pcpFallbackType
      ? `Rule 3: no pcp_clinic destination available for ${input.requirement.type}, falling back to care_team_task.`
      : `Rule 3: found ${candidates.length} active destination candidate(s) after kind, specialty, and payer filtering.`,
  ];

  // Rule 3a (additive): a wound check prefers an active, payer-eligible wound
  // center when one is configured. In-network first, then priorityOrder, then
  // label. When no wound_center destination exists this block is skipped
  // entirely and routing behaves exactly as it did before, including the
  // basis strings and their numbering.
  if (input.requirement.type === 'wound_check') {
    const woundCenters = active.filter(
      (destination) =>
        destination.kind === 'wound_center' &&
        (destination.payerClasses.length === 0 ||
          includesIgnoreCase(destination.payerClasses, input.coverage.payerClass))
    );
    if (woundCenters.length > 0) {
      const woundNetworkRank = (destination: FollowupDestination): number => {
        if (destination.networkStatus === 'in_network') return 0;
        if (destination.networkStatus === 'out_of_network') return 2;
        return 1;
      };
      const preferred = [...woundCenters].sort(
        (left, right) =>
          woundNetworkRank(left) - woundNetworkRank(right) ||
          left.priorityOrder - right.priorityOrder ||
          left.label.localeCompare(right.label)
      )[0]!;
      basis.push(
        `Rule 3a: a wound check goes to an in-network wound center when one is configured (${preferred.label}).`
      );
      const woundDecision = withPrimary(preferred, basis);
      if (input.coverage.payerClass === 'uninsured') {
        const secondaries = uninsuredSecondaries(input, active);
        if (secondaries && secondaries.length > 0) woundDecision.secondary = secondaries;
      }
      return appendTransportationResources(input, woundDecision);
    }
  }

  if (input.coverage.payerClass === 'commercial' || input.coverage.payerClass === 'medicare') {
    const primaryWithoutNetworkPreference = candidates[0];
    const networkRank = (destination: FollowupDestination): number => {
      if (destination.networkStatus === 'in_network') return 0;
      if (destination.networkStatus === 'out_of_network') return 2;
      return 1;
    };
    const networkOrderedCandidates = [...candidates].sort(
      (left, right) =>
        networkRank(left) - networkRank(right) ||
        left.priorityOrder - right.priorityOrder ||
        left.label.localeCompare(right.label)
    );
    const primary = networkOrderedCandidates[0];
    if (!primary) {
      basis.push(`Rule 4: no ordered candidate was available for ${input.coverage.payerClass} coverage.`);
      return appendTransportationResources(input, fallbackDecision(input, basis));
    }
    basis.push(`Rule 4: selected the first ordered candidate for ${input.coverage.payerClass} coverage.`);
    if (primaryWithoutNetworkPreference && primary !== primaryWithoutNetworkPreference) {
      basis.push('Rule 4: network status preference changed which eligible destination was selected.');
    }
    return appendTransportationResources(input, withPrimary(primary, basis));
  }

  if (input.coverage.payerClass === 'medicaid') {
    const explicit = candidates.find((destination) => includesIgnoreCase(destination.payerClasses, 'medicaid'));
    const community = candidates.find((destination) => COMMUNITY_KINDS.includes(destination.kind));
    const primary = explicit ?? community;
    if (!primary) {
      basis.push('Rule 5: no Medicaid-explicit or community destination was available.');
      return appendTransportationResources(input, fallbackDecision(input, basis));
    }
    basis.push(
      explicit
        ? 'Rule 5: selected the first destination explicitly accepting Medicaid.'
        : 'Rule 5: selected the first FQHC or community health center fallback.'
    );
    return appendTransportationResources(input, withPrimary(primary, basis));
  }

  const secondaryKinds: Array<{ kind: DestinationKind; reason: string }> = [
    { kind: 'financial_counseling', reason: 'Financial counseling for an uninsured patient' },
    { kind: 'coverage_enrollment_assister', reason: 'Coverage enrollment assistance for an uninsured patient' },
  ];
  if (input.hasMedicationsToStart === true) {
    secondaryKinds.push({ kind: 'charity_pharmacy', reason: 'Charity pharmacy support for medications to start' });
  }
  const secondaries = secondaryKinds.flatMap(({ kind, reason }) => {
    const destination = ordered(active.filter((item) => item.kind === kind))[0];
    return destination ? [{ destinationId: destination.id, kind: destination.kind, reason }] : [];
  });
  const primary = candidates.find((destination) => COMMUNITY_KINDS.includes(destination.kind));

  if (!primary) {
    basis.push('Rule 6: no active eligible FQHC or community health center was configured for an uninsured patient.');
    const decision = fallbackDecision(
      input,
      basis,
      '[Follow-up] Uninsured patient, no community destination configured'
    );
    if (secondaries.length > 0) decision.secondary = secondaries;
    return appendTransportationResources(input, decision);
  }

  basis.push('Rule 6: selected the first ordered FQHC or community health center for an uninsured patient.');
  const decision = withPrimary(primary, basis);
  if (secondaries.length > 0) decision.secondary = secondaries;
  return appendTransportationResources(input, decision);
}
