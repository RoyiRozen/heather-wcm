/**
 * Contact-timing benchmark (WPH Cares)
 * ====================================
 * Best time of day to reach a patient by phone, by day of week, digitized from:
 *
 *   Light MB, Elsener M, Feng C, Elsabrout K, Jafri FN. "Contact After Emergency
 *   Department Discharge by a Telehealth Transition of Care Program Is Associated
 *   With Reduced Emergency Department Revisit Rate." Cureus 17(12): e100433
 *   (30 Dec 2025). DOI 10.7759/cureus.100433. Study window May 2021 – Apr 2023,
 *   White Plains Hospital, local time.
 *
 * This is the DEFAULT scheduling benchmark: absent any patient-, medication-, or
 * physician-specific factor, an outreach call should be placed at the best time
 * for that day of week. The three override factors that beat the benchmark are
 * resolved elsewhere (see resolveBestCallTime); this module only holds the
 * evidence and the lookups over it.
 *
 * Source sheet: WPH_Cares_Contact_Timing_Data.xlsx → "Best Time by Day" /
 * "Success Rate Grid". Hours are hourly bins: hour 13 = 13:00–14:00.
 */

/** JS getDay() index: 0 = Sunday … 6 = Saturday. */
export type DayOfWeek = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/** First hour bin in the grid (07:00–08:00) and count of hourly bins (…20:00–21:00). */
export const GRID_START_HOUR = 7;
export const GRID_HOURS = 14; // 07:00 → 20:00 inclusive

export interface BestTimeByDay {
  /** [startHour, endHour) local — the best 3 consecutive hours. */
  window: [number, number];
  /** Rate-weighted centre of the window: the single best time to place one call. */
  estHour: number;
  estMinute: number;
  /** Volume-weighted success rate across the best window (0–1). */
  windowRate: number;
  /** Whole-day contact success rate (0–1). */
  wholeDayRate: number;
}

/**
 * Best window + estimated single-call time per day of week ("Best Time by Day").
 * Best window = 3 consecutive hours with the highest volume-weighted success
 * rate, counting only hours with ≥100 successful contacts.
 */
export const BEST_TIME_BY_DAY: Record<DayOfWeek, BestTimeByDay> = {
  0 /* Sunday    */: { window: [15, 18], estHour: 16, estMinute: 30, windowRate: 0.516, wholeDayRate: 0.443 },
  1 /* Monday    */: { window: [17, 20], estHour: 18, estMinute: 33, windowRate: 0.635, wholeDayRate: 0.568 },
  2 /* Tuesday   */: { window: [17, 20], estHour: 18, estMinute: 31, windowRate: 0.639, wholeDayRate: 0.602 },
  3 /* Wednesday */: { window: [8, 11], estHour: 9, estMinute: 26, windowRate: 0.629, wholeDayRate: 0.605 },
  4 /* Thursday  */: { window: [17, 20], estHour: 18, estMinute: 30, windowRate: 0.629, wholeDayRate: 0.604 },
  5 /* Friday    */: { window: [8, 11], estHour: 9, estMinute: 28, windowRate: 0.625, wholeDayRate: 0.609 },
  6 /* Saturday  */: { window: [15, 18], estHour: 16, estMinute: 30, windowRate: 0.469, wholeDayRate: 0.366 },
};

/**
 * Contact success rate by day × hour bin ("Success Rate Grid"). Each array is 14
 * entries, index 0 = 07:00–08:00 … index 13 = 20:00–21:00. Late-evening cells
 * with tiny sample sizes (e.g. Sun 20:00 at 96.7% on 29 contacts) are real but
 * noisy — prefer BEST_TIME_BY_DAY, which applies a 100-contact floor.
 */
export const SUCCESS_RATE_GRID: Record<DayOfWeek, number[]> = {
  0 /* Sun */: [0.124, 0.206, 0.282, 0.372, 0.39, 0.438, 0.478, 0.462, 0.527, 0.491, 0.532, 0.464, 0.5, 0.967],
  1 /* Mon */: [0.23, 0.517, 0.536, 0.552, 0.556, 0.57, 0.562, 0.574, 0.599, 0.64, 0.63, 0.594, 0.731, 0.881],
  2 /* Tue */: [0.377, 0.608, 0.623, 0.584, 0.576, 0.637, 0.608, 0.58, 0.574, 0.624, 0.65, 0.603, 0.683, 0.5],
  3 /* Wed */: [0.507, 0.657, 0.675, 0.549, 0.586, 0.573, 0.615, 0.588, 0.594, 0.63, 0.597, 0.603, 0.597, 0.703],
  4 /* Thu */: [0.461, 0.639, 0.599, 0.539, 0.579, 0.589, 0.566, 0.603, 0.611, 0.635, 0.648, 0.596, 0.668, 0.8],
  5 /* Fri */: [0.433, 0.647, 0.622, 0.61, 0.619, 0.602, 0.647, 0.59, 0.582, 0.614, 0.659, 0.529, 0.56, 0.6],
  6 /* Sat */: [0.056, 0.119, 0.278, 0.288, 0.318, 0.326, 0.361, 0.354, 0.456, 0.475, 0.478, 0.39, 0.588, 0.75],
};

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

/** The benchmark best time for a given weekday. */
export function bestTimeForDay(day: DayOfWeek): BestTimeByDay {
  return BEST_TIME_BY_DAY[day];
}

/**
 * The digitized success rate (0–1) for a weekday + hour, or null if the hour is
 * outside the charted 07:00–20:00 window.
 */
export function successRate(day: DayOfWeek, hour: number): number | null {
  const idx = hour - GRID_START_HOUR;
  if (idx < 0 || idx >= GRID_HOURS) return null;
  return SUCCESS_RATE_GRID[day][idx];
}

/**
 * Apply the benchmark's estimated best time to a target date, returning a new
 * Date on the SAME calendar day at that day-of-week's best hour:minute (local).
 * This is the default call time when no override factor is present.
 */
export function benchmarkCallTimeFor(date: Date): Date {
  const day = date.getDay() as DayOfWeek;
  const best = BEST_TIME_BY_DAY[day];
  const out = new Date(date);
  out.setHours(best.estHour, best.estMinute, 0, 0);
  return out;
}

/** One-line human summary, handy for logs and for a prompt/agent to reason over. */
export function describeBenchmarkForDay(day: DayOfWeek): string {
  const b = BEST_TIME_BY_DAY[day];
  const hh = String(b.estHour).padStart(2, '0');
  const mm = String(b.estMinute).padStart(2, '0');
  const w0 = String(b.window[0]).padStart(2, '0');
  const w1 = String(b.window[1]).padStart(2, '0');
  return `${DAY_NAMES[day]}: best window ${w0}:00–${w1}:00 (est. ${hh}:${mm}, ${Math.round(b.windowRate * 100)}% pickup)`;
}
