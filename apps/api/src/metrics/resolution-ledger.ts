/**
 * Resolution ledger — one honest row for every problem Heather identified.
 *
 * The source systems describe closure differently: an escalation is reviewed,
 * a pending item is verified, an appointment is booked, coverage is confirmed,
 * and a teaching loop ends in a correct teach-back. This module normalizes
 * those signals without querying a database or consulting the wall clock.
 *
 * Identification remains keyed and idempotent. Replaying the same loader input
 * cannot increase the denominator, and every emitted row belongs to exactly one
 * mutually exclusive resolution bucket.
 *
 * Pure — the caller supplies pre-filtered rows and the reporting period.
 */

import {
  dedupeClosed,
  dedupeIdentified,
  type ProblemClosed,
  type ProblemIdentified,
} from './autonomous-resolution';

export type LedgerBucket =
  | 'resolved_alone'
  | 'resolved_with_patient'
  | 'handed_off'
  | 'escalated'
  | 'open';
export type LedgerClosedBy =
  | 'heather_autonomous'
  | 'patient'
  | 'care_team'
  | 'clinician'
  | 'unresolved';
export type LedgerKind =
  | 'escalation'
  | 'pending_item'
  | 'followup_requirement'
  | 'coverage'
  | 'teach_back'
  // Close the loop (C5.6): care loops (except followup_visit, which the
  // followup_requirement rows already count).
  | 'care_loop';

export interface LedgerRow {
  key: string;
  patientId: string;
  kind: LedgerKind;
  title: string;
  identifiedAt: Date;
  closedAt?: Date;
  closedBy: LedgerClosedBy;
  verification?: string;
  bucket: LedgerBucket;
  refType: string;
  refId: string;
}

export interface ResolutionLedgerInput {
  period: { from: Date; to: Date };
  escalations: Array<{
    id: string;
    patientId: string;
    promptType: string;
    level: string;
    createdAt: Date;
    verificationState?: string | null;
    reviewedAt?: Date | null;
    dispositionConfirmedVia?: string | null;
    reviewedByRole?: string | null;
  }>;
  pendingItems: Array<{
    id: string;
    patientId: string;
    itemType: string;
    createdAt: Date;
    resolvedAt?: Date | null;
    status?: string | null;
    resolutionOwner?: string | null;
    requiresPatientAction?: boolean | null;
    verifiedAt?: Date | null;
    escalationId?: string | null;
  }>;
  requirements: Array<{
    id: string;
    patientId: string;
    requirementType: string;
    specialty?: string | null;
    status: string;
    bookedBy?: string | null;
    scheduledAppointmentId?: string | null;
    dueBy?: Date | string | null;
    routingAction?: string | null;
    createdAt: Date;
    statusChangedAt: Date;
  }>;
  coverageObservations: Array<{
    id: string;
    patientId: string;
    source: string;
    payerClass?: string | null;
    matchesRecord?: boolean | null;
    recordedAt: Date;
  }>;
  /** Close the loop (C5.6). Optional so existing callers are unchanged. */
  careLoops?: Array<{
    id: string;
    patientId: string;
    kind: string;
    title: string;
    status: string;
    verifiedBy?: string | null;
    patientAsks: number;
    /** A care-team member tapped a one-tap proposal on this loop. */
    oneTapApproved: boolean;
    createdAt: Date;
    closedAt?: Date | null;
  }>;
  teachBackResults: Array<{
    id: string;
    patientId: string;
    itemKey: string;
    outcome: string;
    reTaught?: boolean | null;
    required?: boolean | null;
    createdAt: Date;
  }>;
  now: Date;
}

export interface ResolutionLedgerTotals {
  identified: number;
  resolvedAlone: number;
  resolvedWithPatient: number;
  handedToCareTeam: number;
  escalated: {
    emergency: number;
    urgent: number;
    moderate: number;
    verified: number;
    open: number;
    total: number;
  };
  open: number;
  resolvedAloneRatePct: number | null;
}

type EscalationInput = ResolutionLedgerInput['escalations'][number];
type PendingItemInput = ResolutionLedgerInput['pendingItems'][number];
type RequirementInput = ResolutionLedgerInput['requirements'][number];
type CoverageInput = ResolutionLedgerInput['coverageObservations'][number];
type TeachBackInput = ResolutionLedgerInput['teachBackResults'][number];

const CLOSED_PENDING_STATUSES = new Set(['completed', 'resolved', 'closed', 'done']);

function humanize(value: string): string {
  return value.trim().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
}

function key(kind: LedgerKind, refId: string): string {
  return `${kind}:${refId}`;
}

function isClinicianRole(role: string): boolean {
  return /(^|\W)(clinician|physician|doctor|md|rn|nurse)($|\W)/i.test(role);
}

function escalationClosedBy(escalation: EscalationInput, closed: boolean): LedgerClosedBy {
  if (!closed) return 'unresolved';

  if (escalation.dispositionConfirmedVia) {
    const via = escalation.dispositionConfirmedVia.toLowerCase();
    if (via === 'care_team') return 'care_team';
    // Record review and callbacks imply a clinical staff member confirmed the
    // disposition. Unknown actor-bearing methods conservatively remain care-team.
    if (via === 'record' || via === 'callback' || isClinicianRole(via)) return 'clinician';
    return 'care_team';
  }

  if (escalation.reviewedByRole) {
    return isClinicianRole(escalation.reviewedByRole) ? 'clinician' : 'care_team';
  }

  return 'care_team';
}

function escalationRow(escalation: EscalationInput): LedgerRow {
  const closed = escalation.verificationState === 'confirmed' || Boolean(escalation.reviewedAt);
  const row: LedgerRow = {
    key: key('escalation', escalation.id),
    patientId: escalation.patientId,
    kind: 'escalation',
    title: `Escalation: ${humanize(escalation.level)} — ${humanize(escalation.promptType)}`,
    identifiedAt: escalation.createdAt,
    closedBy: escalationClosedBy(escalation, closed),
    bucket: 'escalated',
    refType: 'escalation',
    refId: escalation.id,
  };
  if (escalation.reviewedAt) row.closedAt = escalation.reviewedAt;
  if (escalation.verificationState === 'confirmed') row.verification = 'confirmed';
  return row;
}

function pendingItemIsClosed(item: PendingItemInput): boolean {
  return Boolean(
    item.resolvedAt ||
      item.verifiedAt ||
      (item.status && CLOSED_PENDING_STATUSES.has(item.status.toLowerCase()))
  );
}

function pendingItemRow(item: PendingItemInput): LedgerRow | null {
  if (item.escalationId != null) return null;

  const row: LedgerRow = {
    key: key('pending_item', item.id),
    patientId: item.patientId,
    kind: 'pending_item',
    title: `Pending item: ${humanize(item.itemType)}`,
    identifiedAt: item.createdAt,
    closedBy: 'unresolved',
    bucket: 'open',
    refType: 'pending_item',
    refId: item.id,
  };

  // Keep this predicate exactly aligned with computeAutonomousResolution.
  if (
    item.resolutionOwner === 'agent' &&
    item.requiresPatientAction === false &&
    Boolean(item.verifiedAt)
  ) {
    row.bucket = 'resolved_alone';
    row.closedBy = 'heather_autonomous';
    row.verification = 'verified';
    row.closedAt = item.resolvedAt ?? item.verifiedAt ?? undefined;
    return row;
  }

  const closed = pendingItemIsClosed(item);
  if (item.resolutionOwner === 'care_team' && closed) {
    row.bucket = 'handed_off';
    row.closedBy = 'care_team';
    if (item.resolvedAt) row.closedAt = item.resolvedAt;
    return row;
  }

  if (item.resolutionOwner === 'agent' && item.requiresPatientAction === true && closed) {
    row.bucket = 'resolved_with_patient';
    row.closedBy = 'patient';
    row.closedAt = item.resolvedAt ?? item.verifiedAt ?? undefined;
  }

  return row;
}

function requirementRow(requirement: RequirementInput): LedgerRow | null {
  const status = requirement.status.toLowerCase();
  if (status === 'waived' || status === 'cancelled') return null;

  const specialty = requirement.specialty ? ` (${humanize(requirement.specialty)})` : '';
  const row: LedgerRow = {
    key: key('followup_requirement', requirement.id),
    patientId: requirement.patientId,
    kind: 'followup_requirement',
    title: `Follow-up: ${humanize(requirement.requirementType)}${specialty}`,
    identifiedAt: requirement.createdAt,
    closedBy: 'unresolved',
    bucket: 'open',
    refType: 'followup_requirement',
    refId: requirement.id,
  };

  if (status === 'unbooked' || status === 'missed') return row;

  // Actor-specific rules take precedence over the generic attended rule: an
  // attended visit booked by the patient or care team was not autonomous.
  if (requirement.bookedBy === 'patient_self' && (status === 'booked' || status === 'attended')) {
    row.bucket = 'resolved_with_patient';
    row.closedBy = 'patient';
    row.closedAt = requirement.statusChangedAt;
    return row;
  }

  if (
    requirement.bookedBy === 'care_team' ||
    requirement.bookedBy === 'pre_existing' ||
    requirement.routingAction === 'care_team_task'
  ) {
    row.bucket = 'handed_off';
    row.closedBy = 'care_team';
    row.closedAt = requirement.statusChangedAt;
    return row;
  }

  if (
    status === 'attended' ||
    (status === 'booked' &&
      requirement.bookedBy === 'coordinator_call' &&
      Boolean(requirement.scheduledAppointmentId))
  ) {
    row.bucket = 'resolved_alone';
    row.closedBy = 'heather_autonomous';
    row.verification = 'scheduled_appointment';
    row.closedAt = requirement.statusChangedAt;
  }

  return row;
}

function latestCoverageByPatient(observations: CoverageInput[]): CoverageInput[] {
  const latest = new Map<string, CoverageInput>();
  for (const observation of observations) {
    if (observation.source !== 'patient_call' && observation.source !== 'patient_sms') continue;
    const current = latest.get(observation.patientId);
    if (!current || observation.recordedAt.getTime() > current.recordedAt.getTime()) {
      latest.set(observation.patientId, observation);
    }
  }
  return [...latest.values()];
}

function coverageRow(observation: CoverageInput): LedgerRow {
  const row: LedgerRow = {
    key: key('coverage', observation.id),
    patientId: observation.patientId,
    kind: 'coverage',
    title: `Coverage: ${humanize(observation.payerClass || 'unknown')}`,
    identifiedAt: observation.recordedAt,
    closedBy: 'unresolved',
    bucket: 'open',
    refType: 'coverage_observation',
    refId: observation.id,
  };

  if (observation.matchesRecord === true) {
    row.bucket = 'resolved_alone';
    row.closedBy = 'heather_autonomous';
    row.verification = 'confirmed_matches_record';
    row.closedAt = observation.recordedAt;
  } else if (observation.matchesRecord === false) {
    row.bucket = 'handed_off';
    row.closedBy = 'care_team';
    row.closedAt = observation.recordedAt;
  } else if (observation.payerClass && observation.payerClass !== 'unsure') {
    row.bucket = 'resolved_alone';
    row.closedBy = 'heather_autonomous';
    row.verification = 'confirmed_no_record';
    row.closedAt = observation.recordedAt;
  }

  return row;
}

function teachBackRows(results: TeachBackInput[]): LedgerRow[] {
  const groups = new Map<string, TeachBackInput[]>();
  for (const result of results) {
    if (result.required !== true) continue;
    const groupKey = `${result.patientId}:${result.itemKey}`;
    const group = groups.get(groupKey) ?? [];
    group.push(result);
    groups.set(groupKey, group);
  }

  const rows: LedgerRow[] = [];
  for (const [refId, group] of groups) {
    const ordered = [...group].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const latest = ordered[ordered.length - 1];
    if (latest.outcome !== 'correct' || !group.some((result) => result.reTaught === true)) continue;

    rows.push({
      key: key('teach_back', refId),
      patientId: latest.patientId,
      kind: 'teach_back',
      title: `Re-taught: ${humanize(latest.itemKey)}`,
      identifiedAt: ordered[0].createdAt,
      closedAt: latest.createdAt,
      closedBy: 'heather_autonomous',
      verification: 'taught_back_correct',
      bucket: 'resolved_alone',
      refType: 'teach_back',
      refId,
    });
  }
  return rows;
}

type CareLoopInput = NonNullable<ResolutionLedgerInput['careLoops']>[number];

/**
 * Close the loop (C5.6): one row per care loop except followup_visit (its
 * followup_requirement row already counts it) and cancelled loops.
 *   open / working / waiting_external → open
 *   handed_off / waived               → handed_off (care team)
 *   closed on the patient's word, or after asking the patient → resolved_with_patient
 *   closed by the care team (except a pending result, whose clinician review is
 *     the designed step)               → handed_off
 *   otherwise closed                   → resolved_alone; a one-tap approval does
 *     not change the bucket (Heather did the work; a person authorized it) but is
 *     marked on the row's verification so it is never hidden.
 */
function careLoopRow(loop: CareLoopInput): LedgerRow | null {
  if (loop.kind === 'followup_visit' || loop.status === 'cancelled') return null;
  const row: LedgerRow = {
    key: key('care_loop', loop.id),
    patientId: loop.patientId,
    kind: 'care_loop',
    title: loop.title,
    identifiedAt: loop.createdAt,
    closedBy: 'unresolved',
    bucket: 'open',
    refType: 'care_loop',
    refId: loop.id,
  };
  if (loop.status === 'handed_off' || loop.status === 'waived') {
    row.bucket = 'handed_off';
    row.closedBy = 'care_team';
    if (loop.closedAt) row.closedAt = loop.closedAt;
    return row;
  }
  if (loop.status !== 'closed_verified' && loop.status !== 'closed_reported') return row;
  row.closedAt = loop.closedAt ?? undefined;
  const approval = loop.oneTapApproved ? ':one_tap_approved' : '';
  if (loop.status === 'closed_reported' || loop.patientAsks > 0) {
    row.bucket = 'resolved_with_patient';
    row.closedBy = 'patient';
    row.verification = `${loop.verifiedBy ?? 'patient_report'}${approval}`;
    return row;
  }
  if (loop.verifiedBy === 'care_team' && loop.kind !== 'pending_result') {
    row.bucket = 'handed_off';
    row.closedBy = 'care_team';
    row.verification = 'care_team';
    return row;
  }
  row.bucket = 'resolved_alone';
  row.closedBy = 'heather_autonomous';
  row.verification = `${loop.verifiedBy ?? 'verified'}${approval}`;
  return row;
}

/** Dedupe by stable ledger key while retaining the last supplied row. */
function dedupeRows(rows: LedgerRow[]): LedgerRow[] {
  const rowsByKey = new Map(rows.map((row) => [row.key, row]));
  const identifications: ProblemIdentified[] = rows.map((row) => ({
    key: row.key,
    patientId: row.patientId,
    identifiedAt: row.identifiedAt,
    // dedupeIdentified only reads `key`; the ledger retains its broader kind.
    kind: 'escalation',
  }));
  return dedupeIdentified(identifications).map((event) => rowsByKey.get(event.key)!);
}

function totalsFor(
  rows: LedgerRow[],
  escalations: ResolutionLedgerInput['escalations']
): ResolutionLedgerTotals {
  const escalationRows = rows.filter((row) => row.kind === 'escalation');
  const timestampedCloses: ProblemClosed[] = escalationRows
    .filter((row) => row.closedBy !== 'unresolved' && row.closedAt)
    .map((row) => ({
      key: row.key,
      closedBy: row.closedBy,
      patientActionRequired: false,
      closedAt: row.closedAt!,
      verification: row.verification,
    }));
  const verifiedEscalationKeys = new Set(dedupeClosed(timestampedCloses).map((close) => close.key));
  for (const row of escalationRows) {
    // Confirmed escalations are closed even when the source has no close timestamp.
    if (row.verification === 'confirmed') verifiedEscalationKeys.add(row.key);
  }

  const escalationLevels = { emergency: 0, urgent: 0, moderate: 0 };
  const levelsByKey = new Map(
    escalations.map((escalation) => [
      key('escalation', escalation.id),
      escalation.level.trim().toLowerCase(),
    ])
  );
  for (const row of escalationRows) {
    const level = levelsByKey.get(row.key);
    if (level === 'emergency' || level === 'urgent' || level === 'moderate') {
      escalationLevels[level] += 1;
    }
  }

  const resolvedAlone = rows.filter((row) => row.bucket === 'resolved_alone').length;
  const identified = rows.length;
  return {
    identified,
    resolvedAlone,
    resolvedWithPatient: rows.filter((row) => row.bucket === 'resolved_with_patient').length,
    handedToCareTeam: rows.filter((row) => row.bucket === 'handed_off').length,
    escalated: {
      ...escalationLevels,
      verified: verifiedEscalationKeys.size,
      open: escalationRows.length - verifiedEscalationKeys.size,
      total: escalationRows.length,
    },
    open: rows.filter((row) => row.bucket === 'open').length,
    resolvedAloneRatePct: identified === 0 ? null : Math.round((resolvedAlone / identified) * 100),
  };
}

export function assembleResolutionLedger(input: ResolutionLedgerInput): {
  period: { from: Date; to: Date };
  totals: ResolutionLedgerTotals;
  rows: LedgerRow[];
} {
  const rows = dedupeRows([
    ...input.escalations.map(escalationRow),
    ...input.pendingItems.map(pendingItemRow).filter((row): row is LedgerRow => row !== null),
    ...input.requirements.map(requirementRow).filter((row): row is LedgerRow => row !== null),
    ...latestCoverageByPatient(input.coverageObservations).map(coverageRow),
    ...teachBackRows(input.teachBackResults),
    ...(input.careLoops ?? []).map(careLoopRow).filter((row): row is LedgerRow => row !== null),
  ]);

  return {
    period: input.period,
    totals: totalsFor(rows, input.escalations),
    rows,
  };
}
