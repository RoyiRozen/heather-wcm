/**
 * Resolve the calendar start used when materializing protocol touchpoints.
 *
 * Discharge date is the clinical anchor when the patient is enrolled on/near
 * discharge. Once that day is already behind us (late enrollment, OCR'd past
 * discharge dates, mock patients), anchoring to it parks every touchpoint in
 * the past — the calendar looks empty "today", and the safety-net cron then
 * treats the whole cascade as overdue.
 *
 * Explicit startDate from the caller is honored as-is. Inferred starts
 * (discharge / "now") that fall on a prior calendar day are clamped to now so
 * Day 0 lands on the enrollment day, matching Test Lab's Day-0 behavior.
 */

export function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function resolveProtocolStartDate(options: {
  /** Explicit start from the assign request — never clamped. */
  explicitStartDate?: Date | string | null;
  /** Preferred inferred start (usually patient.dischargeDate). */
  preferredStartDate?: Date | string | null;
  now?: Date;
  /**
   * Nov 6, 2026 (ED only): a preferred start that is already behind `now` on
   * the same day (a date-only discharge date is local midnight) starts at
   * `now`, so Day 0 counts from the enrollment, not from midnight.
   */
  pastSameDayStartsNow?: boolean;
}): { startDate: Date; clampedFromDischarge: boolean } {
  const now = options.now ?? new Date();

  if (options.explicitStartDate) {
    return {
      startDate: new Date(options.explicitStartDate),
      clampedFromDischarge: false,
    };
  }

  if (!options.preferredStartDate) {
    return { startDate: now, clampedFromDischarge: false };
  }

  const preferred = new Date(options.preferredStartDate);
  if (Number.isNaN(preferred.getTime())) {
    return { startDate: now, clampedFromDischarge: false };
  }

  if (startOfUtcDay(preferred).getTime() < startOfUtcDay(now).getTime()) {
    return { startDate: now, clampedFromDischarge: true };
  }

  if (options.pastSameDayStartsNow && preferred.getTime() < now.getTime()) {
    return { startDate: now, clampedFromDischarge: true };
  }

  return { startDate: preferred, clampedFromDischarge: false };
}
