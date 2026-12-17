/**
 * Appointment follow-through funnel (Block 20, 2026-08-18) — pure math, so
 * scripts/report-appointments.ts and tests share one implementation.
 *
 * Question (Sowmya): do patients actually get the follow-up appointment?
 * Funnel per patient: first observed status → was it needs_booking (or barrier)
 * → did a `booked` observation follow within 7 days of the patient's anchor
 * (enrollment / first contact)? Split by diagnosis and language. Ids only.
 */
export type FunnelObservation = {
  patientId: string;
  status: 'booked' | 'needs_booking' | 'barrier' | 'unknown' | string;
  barrierReason?: string | null;
  /** Days since the patient's anchor at the time of the observation. */
  dayOffset: number | null;
};

export type FunnelPatient = { patientId: string; edDiagnosis?: string | null; language?: string | null };

export type FunnelBucket = {
  key: string;
  patients: number;
  observed: number;
  bookedAtFirstContact: number;
  needsBookingAtFirstContact: number;
  barrierAtFirstContact: number;
  bookedByDay7: number;
  /** Of those who needed booking (or had a barrier) at first contact, how many were booked by day 7. */
  convertedByDay7: number;
  conversionRate: number | null;
  barrierReasons: Record<string, number>;
};

export function computeAppointmentFunnel(
  patients: FunnelPatient[],
  observations: FunnelObservation[],
  options: { by: 'diagnosis' | 'language' | 'all'; horizonDays?: number } = { by: 'all' }
): FunnelBucket[] {
  const horizon = options.horizonDays ?? 7;
  const byPatient = new Map<string, FunnelObservation[]>();
  for (const o of observations) {
    if (!byPatient.has(o.patientId)) byPatient.set(o.patientId, []);
    byPatient.get(o.patientId)!.push(o);
  }
  for (const list of byPatient.values()) list.sort((a, b) => (a.dayOffset ?? 0) - (b.dayOffset ?? 0));

  const bucketKey = (p: FunnelPatient) =>
    options.by === 'diagnosis' ? p.edDiagnosis || 'unknown' : options.by === 'language' ? p.language || 'unknown' : 'all';
  const buckets = new Map<string, FunnelBucket>();
  const bucketFor = (key: string): FunnelBucket => {
    if (!buckets.has(key)) {
      buckets.set(key, {
        key, patients: 0, observed: 0, bookedAtFirstContact: 0, needsBookingAtFirstContact: 0,
        barrierAtFirstContact: 0, bookedByDay7: 0, convertedByDay7: 0, conversionRate: null, barrierReasons: {},
      });
    }
    return buckets.get(key)!;
  };

  for (const p of patients) {
    const b = bucketFor(bucketKey(p));
    b.patients += 1;
    const obs = byPatient.get(p.patientId) ?? [];
    if (obs.length === 0) continue;
    b.observed += 1;
    const first = obs[0];
    if (first.status === 'booked') b.bookedAtFirstContact += 1;
    else if (first.status === 'needs_booking') b.needsBookingAtFirstContact += 1;
    else if (first.status === 'barrier') b.barrierAtFirstContact += 1;
    for (const o of obs) {
      if (o.status === 'barrier' && o.barrierReason) b.barrierReasons[o.barrierReason] = (b.barrierReasons[o.barrierReason] ?? 0) + 1;
    }
    const bookedWithin = obs.some((o) => o.status === 'booked' && (o.dayOffset ?? 0) <= horizon);
    if (bookedWithin) b.bookedByDay7 += 1;
    if (first.status !== 'booked' && bookedWithin) b.convertedByDay7 += 1;
  }
  for (const b of buckets.values()) {
    const denom = b.needsBookingAtFirstContact + b.barrierAtFirstContact;
    b.conversionRate = denom > 0 ? Math.round((b.convertedByDay7 / denom) * 1000) / 1000 : null;
  }
  return [...buckets.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export function renderFunnelMarkdown(title: string, buckets: FunnelBucket[]): string {
  const lines = [
    `### ${title}`,
    '',
    '| bucket | patients | observed | booked@first | needs_booking@first | barrier@first | booked by day 7 | converted by day 7 | conversion |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const b of buckets) {
    lines.push(
      `| ${b.key} | ${b.patients} | ${b.observed} | ${b.bookedAtFirstContact} | ${b.needsBookingAtFirstContact} | ${b.barrierAtFirstContact} | ${b.bookedByDay7} | ${b.convertedByDay7} | ${b.conversionRate === null ? '—' : `${Math.round(b.conversionRate * 100)}%`} |`
    );
  }
  const reasons = buckets.flatMap((b) => Object.entries(b.barrierReasons).map(([r, n]) => `${b.key}: ${r} ×${n}`));
  if (reasons.length) lines.push('', `Barriers: ${reasons.join('; ')}`);
  return lines.join('\n');
}

export type RequirementFunnelInput = {
  id: string;
  requirementType: string;
  status: string;
  dueBy?: Date | string | null;
  statusChangedAt: Date;
};

export type RequirementFunnelStage = {
  stage: 'unbooked' | 'booked_by_due' | 'booked_after_due' | 'attended';
  count: number;
};

/**
 * Requirement funnel: unbooked -> booked by due_by -> attended.
 *
 * The first three entries classify each active requirement into one booking
 * bucket. `attended` is an additional cumulative stage, so an attended row is
 * counted there and in either booked_by_due or booked_after_due.
 */
export function computeRequirementFunnel(
  requirements: RequirementFunnelInput[]
): RequirementFunnelStage[] {
  const counts: Record<RequirementFunnelStage['stage'], number> = {
    unbooked: 0,
    booked_by_due: 0,
    booked_after_due: 0,
    attended: 0,
  };

  for (const requirement of requirements) {
    const status = requirement.status.toLowerCase();
    if (status === 'waived' || status === 'cancelled') continue;

    if (status === 'unbooked' || status === 'missed') {
      counts.unbooked += 1;
      continue;
    }

    if (status !== 'booked' && status !== 'attended') continue;

    const dueAt = requirement.dueBy == null ? null : new Date(requirement.dueBy).getTime();
    const changedAt = requirement.statusChangedAt.getTime();
    if (dueAt === null || Number.isNaN(dueAt) || changedAt <= dueAt) {
      counts.booked_by_due += 1;
    } else {
      counts.booked_after_due += 1;
    }
    if (status === 'attended') counts.attended += 1;
  }

  return [
    { stage: 'unbooked', count: counts.unbooked },
    { stage: 'booked_by_due', count: counts.booked_by_due },
    { stage: 'booked_after_due', count: counts.booked_after_due },
    { stage: 'attended', count: counts.attended },
  ];
}
