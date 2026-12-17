/**
 * Pure ED transitions episode assembly.
 *
 * The caller owns loading and scoping every row. This module only normalizes
 * dates, delegates problem bucketing to the resolution ledger, and arranges
 * the resulting evidence into the eight-day episode view.
 */

import { assembleResolutionLedger } from '../metrics/resolution-ledger';
import {
  addLocalDaysAtHour,
  localDayKey,
  localParts,
} from '../../../../packages/storage/src/lib/local-time';

export interface EpisodeDay {
  day: number;
  date: string;
  touchpoints: Array<{
    purpose: string;
    channel: 'call' | 'sms';
    plannedAt: string;
    status: 'done' | 'reached' | 'not_reached' | 'skipped' | 'deferred' | 'upcoming';
    reason?: string;
    transcriptId?: string;
  }>;
  found: EpisodeItem[];
  heatherDid: EpisodeItem[];
  handedOff: EpisodeHandoff[];
}

export interface EpisodeItem {
  key: string;
  kind: string;
  at: string;
  summary: string;
  refType?: string;
  refId?: string;
  outcome?: string;
  verification?: string;
  backfilled?: boolean;
}

export interface EpisodeHandoff {
  key: string;
  at: string;
  reason: string;
  proposedAction: string;
  summary: string;
  refType?: string;
  refId?: string;
  promisedToPatientAt?: string;
  promiseKeptAt?: string;
}

export interface EpisodeSummary {
  patientLabel: string;
  pathway: {
    presetKey: string;
    diagnosisLabel: string;
    payerClass: string;
    language: string;
  };
  days: EpisodeDay[];
  closeOut: {
    found: number;
    closedByHeather: number;
    closedWithPatient: number;
    handedOff: number;
    stillOpen: number;
    followUp: {
      required: boolean;
      status: 'attended' | 'booked' | 'unbooked' | 'missed' | 'waived' | 'none';
      bookedBy?: string;
      destinationLabel?: string;
      attendedAt?: string;
    };
    comprehension: {
      requiredItems: number;
      correctAtClose: number;
      reTaught: number;
      readerAgreementPct: number | null;
    };
    coverage: { payerClass: string; confirmedBy?: string; conflict: boolean };
    escalations: { emergency: number; urgent: number; verified: number };
    promises: { made: number; kept: number; open: number };
    reachRate: { planned: number; reached: number };
  };
}

export interface EpisodeActionRow {
  id: string;
  patientId: string;
  transcriptId?: string | null;
  at: Date | string;
  kind:
    | 'found'
    | 'explained'
    | 'confirmed'
    | 'routed'
    | 'texted'
    | 'booked'
    | 'rescheduled'
    | 'verified'
    | 'paged'
    | 'handoff'
    | 'closed';
  actor: 'heather' | 'system' | 'navigator' | 'patient';
  summary: string;
  refType?: string | null;
  refId?: string | null;
  outcome?: 'done' | 'pending_verification' | 'verified' | 'failed' | 'superseded' | null;
  verification?: string | null;
  reason?: string | null;
  proposedAction?: string | null;
  promisedToPatientAt?: Date | string | null;
  promiseKeptAt?: Date | string | null;
}

export interface EpisodeInput {
  protocol: { presetKey: string; startDate: Date | string };
  patient: {
    initials: string;
    shortId: string;
    timeZone: string;
    language: string;
    payer?: string | null;
  };
  scheduledTouchpoints: Array<{
    id: string;
    purpose: string;
    channel: 'call' | 'sms';
    scheduledFor: Date | string;
    status: string;
    definitionSnapshot?: Record<string, unknown> | null;
    transcriptId?: string | null;
  }>;
  callRecords: Array<{
    id: string;
    scheduledTouchpointId?: string | null;
    startedAt?: Date | string | null;
    outcome?: string | null;
    transcriptId?: string | null;
  }>;
  heatherActions: EpisodeActionRow[];
  escalations: Array<{
    id: string;
    patientId: string;
    promptType: string;
    level: string;
    createdAt: Date | string;
    verificationState?: string | null;
    reviewedAt?: Date | string | null;
    dispositionConfirmedVia?: string | null;
    reviewedByRole?: string | null;
  }>;
  pendingItems: Array<{
    id: string;
    patientId: string;
    itemType: string;
    createdAt: Date | string;
    resolvedAt?: Date | string | null;
    status?: string | null;
    resolutionOwner?: string | null;
    requiresPatientAction?: boolean | null;
    verifiedAt?: Date | string | null;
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
    createdAt: Date | string;
    statusChangedAt: Date | string;
  }>;
  coverageObservations: Array<{
    id: string;
    patientId: string;
    source: string;
    payerClass?: string | null;
    matchesRecord?: boolean | null;
    recordedAt: Date | string;
  }>;
  teachBackRollup: Array<{
    id: string;
    patientId: string;
    itemKey: string;
    outcome: string;
    reTaught?: boolean | null;
    required?: boolean | null;
    createdAt: Date | string;
  }>;
  readerAgreementPct?: number | null;
  appointmentFollowups: Array<{
    id: string;
    state: string;
    attendedAt?: Date | string | null;
  }>;
  /**
   * Optional episode horizon in days. Absent (the ED default) means 7, i.e.
   * day cards 0..7 exactly as before. Clamped to 0..365; a non-integer or
   * out-of-range value falls back to 7. Events later than the horizon fold
   * into the LAST day card, the same way day-8+ events fold into day 7 today.
   */
  horizonDays?: number;
  now: Date;
}

type TouchpointStatus = EpisodeDay['touchpoints'][number]['status'];

const HEATHER_DID_KINDS = new Set<EpisodeActionRow['kind']>([
  'explained',
  'confirmed',
  'routed',
  'texted',
  'booked',
  'rescheduled',
  'verified',
  'paged',
  'closed',
]);

function asDate(value: Date | string): Date {
  return value instanceof Date ? new Date(value.getTime()) : new Date(value);
}

function optionalDate(value: Date | string | null | undefined): Date | null {
  return value == null ? null : asDate(value);
}

function optionalIso(value: Date | string | null | undefined): string | undefined {
  const date = optionalDate(value);
  return date ? date.toISOString() : undefined;
}

function optionalText(value: string | null | undefined): string | undefined {
  return value == null ? undefined : value;
}

function protocolDayOf(anchorStart: Date, at: Date, timeZone: string): number {
  const anchor = localParts(anchorStart, timeZone);
  const event = localParts(at, timeZone);
  const difference =
    Date.UTC(event.year, event.month - 1, event.day) -
    Date.UTC(anchor.year, anchor.month - 1, anchor.day);
  return Math.round(difference / 86_400_000);
}

/**
 * Default episode horizon in days. The ED episode shows day cards 0..7, so the
 * default horizon is 7 and `resolveHorizonDays` returns it for any absent,
 * non-integer or out-of-range input.
 */
export const DEFAULT_EPISODE_HORIZON_DAYS = 7;
const MIN_EPISODE_HORIZON_DAYS = 0;
const MAX_EPISODE_HORIZON_DAYS = 365;

/**
 * Clamp a caller-supplied horizon. A non-integer, non-finite or out-of-range
 * value falls back to the default rather than throwing, so an episode always
 * renders. Additive: absent input reproduces today's 8 day cards exactly.
 */
export function resolveHorizonDays(horizonDays?: number): number {
  if (horizonDays === undefined || horizonDays === null) return DEFAULT_EPISODE_HORIZON_DAYS;
  if (!Number.isInteger(horizonDays)) return DEFAULT_EPISODE_HORIZON_DAYS;
  if (horizonDays < MIN_EPISODE_HORIZON_DAYS || horizonDays > MAX_EPISODE_HORIZON_DAYS) {
    return DEFAULT_EPISODE_HORIZON_DAYS;
  }
  return horizonDays;
}

function clampedProtocolDay(anchorStart: Date, at: Date, timeZone: string, horizonDays: number): number {
  return Math.max(0, Math.min(horizonDays, protocolDayOf(anchorStart, at, timeZone)));
}

function humanizeTitle(value: string): string {
  return value
    .trim()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

function mapTouchpointStatus(rawStatus: string): TouchpointStatus {
  const status = rawStatus.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['done', 'completed', 'complete', 'success'].includes(status)) return 'done';
  if (['reached', 'answered', 'contacted', 'connected'].includes(status)) return 'reached';
  if (
    ['not_reached', 'no_answer', 'busy', 'voicemail', 'failed', 'call_failed', 'undelivered'].includes(
      status
    )
  ) {
    return 'not_reached';
  }
  if (['skipped', 'cancelled', 'canceled'].includes(status)) return 'skipped';
  if (['deferred', 'rescheduled', 'blocked', 'held'].includes(status)) return 'deferred';
  return 'upcoming';
}

function actionItem(action: EpisodeActionRow): EpisodeItem {
  return {
    key: action.id,
    kind: action.kind,
    at: asDate(action.at).toISOString(),
    summary: action.summary,
    refType: optionalText(action.refType),
    refId: optionalText(action.refId),
    outcome: optionalText(action.outcome),
    verification: optionalText(action.verification),
  };
}

function actionHandoff(action: EpisodeActionRow): EpisodeHandoff {
  return {
    key: action.id,
    at: asDate(action.at).toISOString(),
    reason: action.reason ?? 'unspecified',
    proposedAction: action.proposedAction ?? '',
    summary: action.summary,
    refType: optionalText(action.refType),
    refId: optionalText(action.refId),
    promisedToPatientAt: optionalIso(action.promisedToPatientAt),
    promiseKeptAt: optionalIso(action.promiseKeptAt),
  };
}

function followUpSummary(input: EpisodeInput): EpisodeSummary['closeOut']['followUp'] {
  const requirement = [...input.requirements].sort(
    (left, right) => asDate(right.createdAt).getTime() - asDate(left.createdAt).getTime()
  )[0];
  if (!requirement) return { required: false, status: 'none' };

  const followup = requirement.scheduledAppointmentId
    ? input.appointmentFollowups.find((candidate) => candidate.id === requirement.scheduledAppointmentId)
    : undefined;
  const requirementStatus = requirement.status.toLowerCase();
  const followupState = followup?.state.toLowerCase();
  let status: EpisodeSummary['closeOut']['followUp']['status'];
  if (requirementStatus === 'waived' || requirementStatus === 'cancelled') status = 'waived';
  else if (followupState === 'attended' || requirementStatus === 'attended') status = 'attended';
  else if (
    followupState === 'missed' ||
    followupState === 'no_show' ||
    requirementStatus === 'missed'
  ) {
    status = 'missed';
  } else if (requirementStatus === 'booked' && requirement.scheduledAppointmentId) status = 'booked';
  else status = 'unbooked';

  return {
    required: status !== 'waived',
    status,
    bookedBy: optionalText(requirement.bookedBy),
    destinationLabel: humanizeTitle(requirement.specialty ?? requirement.requirementType),
    attendedAt: optionalIso(followup?.attendedAt),
  };
}

function comprehensionSummary(
  rows: EpisodeInput['teachBackRollup'],
  readerAgreementPct: number | null = null
): EpisodeSummary['closeOut']['comprehension'] {
  const requiredKeys = new Set(
    rows.filter((row) => row.required === true).map((row) => row.itemKey)
  );
  const latestByKey = new Map<string, EpisodeInput['teachBackRollup'][number]>();
  for (const row of rows) {
    if (!requiredKeys.has(row.itemKey)) continue;
    const current = latestByKey.get(row.itemKey);
    if (!current || asDate(row.createdAt).getTime() >= asDate(current.createdAt).getTime()) {
      latestByKey.set(row.itemKey, row);
    }
  }

  return {
    requiredItems: requiredKeys.size,
    correctAtClose: [...requiredKeys].filter(
      (itemKey) => latestByKey.get(itemKey)?.outcome === 'correct'
    ).length,
    reTaught: [...requiredKeys].filter((itemKey) =>
      rows.some((row) => row.itemKey === itemKey && row.reTaught === true)
    ).length,
    readerAgreementPct,
  };
}

export function assembleEpisode(input: EpisodeInput): EpisodeSummary {
  const anchorStart = asDate(input.protocol.startDate);
  const ledger = assembleResolutionLedger({
    period: { from: anchorStart, to: new Date(input.now.getTime()) },
    escalations: input.escalations.map((row) => ({
      ...row,
      createdAt: asDate(row.createdAt),
      reviewedAt: optionalDate(row.reviewedAt),
    })),
    pendingItems: input.pendingItems.map((row) => ({
      ...row,
      createdAt: asDate(row.createdAt),
      resolvedAt: optionalDate(row.resolvedAt),
      verifiedAt: optionalDate(row.verifiedAt),
    })),
    requirements: input.requirements.map((row) => ({
      ...row,
      createdAt: asDate(row.createdAt),
      statusChangedAt: asDate(row.statusChangedAt),
      dueBy: optionalDate(row.dueBy),
    })),
    coverageObservations: input.coverageObservations.map((row) => ({
      ...row,
      recordedAt: asDate(row.recordedAt),
    })),
    teachBackResults: input.teachBackRollup.map((row) => ({
      ...row,
      createdAt: asDate(row.createdAt),
    })),
    now: new Date(input.now.getTime()),
  });

  const horizonDays = resolveHorizonDays(input.horizonDays);
  const days: EpisodeDay[] = Array.from({ length: horizonDays + 1 }, (_, day) => ({
    day,
    date: localDayKey(
      day === 0
        ? anchorStart
        : addLocalDaysAtHour(anchorStart, day, 12, 0, input.patient.timeZone),
      input.patient.timeZone
    ),
    touchpoints: [],
    found: [],
    heatherDid: [],
    handedOff: [],
  }));

  const callRecordsByTouchpoint = new Map<string, EpisodeInput['callRecords']>();
  for (const record of input.callRecords) {
    if (!record.scheduledTouchpointId) continue;
    const records = callRecordsByTouchpoint.get(record.scheduledTouchpointId) ?? [];
    records.push(record);
    callRecordsByTouchpoint.set(record.scheduledTouchpointId, records);
  }

  for (const touchpoint of input.scheduledTouchpoints) {
    const plannedAt = asDate(touchpoint.scheduledFor);
    const linkedCalls = callRecordsByTouchpoint.get(touchpoint.id) ?? [];
    const latestCall = [...linkedCalls].sort(
      (left, right) =>
        (optionalDate(right.startedAt)?.getTime() ?? 0) -
        (optionalDate(left.startedAt)?.getTime() ?? 0)
    )[0];
    let status = mapTouchpointStatus(touchpoint.status);
    if (status === 'upcoming' && latestCall?.outcome) {
      status = mapTouchpointStatus(latestCall.outcome);
    }
    const reasonValue = touchpoint.definitionSnapshot?.reason;
    days[clampedProtocolDay(anchorStart, plannedAt, input.patient.timeZone, horizonDays)].touchpoints.push({
      purpose: touchpoint.purpose,
      channel: touchpoint.channel,
      plannedAt: plannedAt.toISOString(),
      status,
      reason: typeof reasonValue === 'string' ? reasonValue : undefined,
      transcriptId: touchpoint.transcriptId ?? latestCall?.transcriptId ?? undefined,
    });
  }

  const realFoundRefs = new Set(
    input.heatherActions
      .filter((action) => action.kind === 'found' && action.refType && action.refId)
      .map((action) => `${action.refType}:${action.refId}`)
  );

  for (const action of input.heatherActions) {
    const at = asDate(action.at);
    const day = days[clampedProtocolDay(anchorStart, at, input.patient.timeZone, horizonDays)];
    if (action.kind === 'found') day.found.push(actionItem(action));
    else if (action.kind === 'handoff') day.handedOff.push(actionHandoff(action));
    else if (HEATHER_DID_KINDS.has(action.kind)) day.heatherDid.push(actionItem(action));
  }

  for (const row of ledger.rows) {
    if (realFoundRefs.has(`${row.refType}:${row.refId}`)) continue;
    const at = new Date(row.identifiedAt.getTime());
    days[clampedProtocolDay(anchorStart, at, input.patient.timeZone, horizonDays)].found.push({
      key: `found:${row.key}`,
      kind: 'found',
      at: at.toISOString(),
      summary: row.title,
      refType: row.refType,
      refId: row.refId,
      verification: row.verification,
      backfilled: true,
    });
  }

  for (const day of days) {
    day.touchpoints.sort((left, right) => left.plannedAt.localeCompare(right.plannedAt));
    day.found.sort((left, right) => left.at.localeCompare(right.at));
    day.heatherDid.sort((left, right) => left.at.localeCompare(right.at));
    day.handedOff.sort((left, right) => left.at.localeCompare(right.at));
  }

  const latestPatientCoverage = input.coverageObservations
    .filter((row) => row.source === 'patient_call' || row.source === 'patient_sms')
    .sort(
      (left, right) => asDate(right.recordedAt).getTime() - asDate(left.recordedAt).getTime()
    )[0];
  const handoffs = input.heatherActions.filter((action) => action.kind === 'handoff');
  const promisesMade = handoffs.filter((action) => action.promisedToPatientAt != null).length;
  const promisesKept = handoffs.filter((action) => action.promiseKeptAt != null).length;
  const touchpointStatuses = days.flatMap((day) => day.touchpoints.map((touchpoint) => touchpoint.status));

  return {
    patientLabel: `${input.patient.initials} (#${input.patient.shortId})`,
    pathway: {
      presetKey: input.protocol.presetKey,
      diagnosisLabel: humanizeTitle(input.protocol.presetKey),
      payerClass: input.patient.payer ?? 'unknown',
      language: input.patient.language,
    },
    days,
    closeOut: {
      found: ledger.rows.length,
      closedByHeather: ledger.rows.filter((row) => row.bucket === 'resolved_alone').length,
      closedWithPatient: ledger.rows.filter((row) => row.bucket === 'resolved_with_patient').length,
      handedOff: ledger.rows.filter(
        (row) => row.bucket === 'handed_off' || row.bucket === 'escalated'
      ).length,
      stillOpen: ledger.rows.filter((row) => row.bucket === 'open').length,
      followUp: followUpSummary(input),
      comprehension: comprehensionSummary(
        input.teachBackRollup,
        input.readerAgreementPct ?? null
      ),
      coverage: {
        payerClass: input.patient.payer ?? 'unknown',
        confirmedBy:
          latestPatientCoverage && latestPatientCoverage.matchesRecord !== false
            ? latestPatientCoverage.source
            : undefined,
        conflict: input.coverageObservations.some((row) => row.matchesRecord === false),
      },
      escalations: {
        emergency: input.escalations.filter(
          (row) => row.level.trim().toLowerCase() === 'emergency'
        ).length,
        urgent: input.escalations.filter((row) => row.level.trim().toLowerCase() === 'urgent')
          .length,
        verified: input.escalations.filter((row) => row.verificationState === 'confirmed').length,
      },
      promises: {
        made: promisesMade,
        kept: promisesKept,
        open: Math.max(0, promisesMade - promisesKept),
      },
      reachRate: {
        planned: input.scheduledTouchpoints.length,
        reached: touchpointStatuses.filter((status) => status === 'done' || status === 'reached')
          .length,
      },
    },
  };
}
