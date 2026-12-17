/** Dr. Daniels' weight-change thresholds from docs/escalation_zones_daniels.md. */

export const DANIELS_WEIGHT_YELLOW_ONE_DAY_LBS = 2;
// PROVENANCE (MED-32) — this constant has three disagreeing sources. Read before
// changing it:
//   * docs/escalation_zones_daniels.md:59-62 (Dr. Daniels, signed): ">=4-5 lb
//     over 3-5 days".
//   * Dr. Jawad ("Nadine"), clinical review 2026-08-07: 3-5 lb over a week. A
//     patient up 3 lb in a week is inside the band she named.
//   * Product decision 2026-08-03 widened the window from 3-5 days to a week
//     (see DANIELS_WEIGHT_YELLOW_MULTI_DAY_HOURS below).
// Lowered 4 -> 3 lb on 2026-08-13 (Royi's call) so the bottom of Dr. Jawad's band
// fires. This is DELIBERATELY more sensitive than Dr. Daniels' signed doc and
// widens yellow escalation volume across every HF pilot. It is NOT yet
// reconciled with that doc — Brock/Dr. Daniels still owe a ruling. If escalation
// volume spikes, this constant is the first place to look.
export const DANIELS_WEIGHT_YELLOW_MULTI_DAY_LBS = 3;
export const DANIELS_WEIGHT_YELLOW_ONE_DAY_HOURS = 24;
// One week, not the 3-5 days in docs/escalation_zones_daniels.md — a deliberate
// widening, product decision 2026-08-03. That doc is Dr. Daniels' own and has not
// been amended, so it and this constant disagree until someone reconciles them.
//
// The 5-day ceiling silently discarded the most common way a patient phrases this.
// extractReportedWeightGain maps "this week" to 168h, which no tier could ever
// match, so "I'm up five pounds this week" parsed correctly and then classified as
// nothing. The pound thresholds are unchanged.
export const DANIELS_WEIGHT_YELLOW_MULTI_DAY_HOURS = 7 * 24;
export const DANIELS_WEIGHT_RED_MIN_EXCLUSIVE_LBS = 5;
export const DANIELS_WEIGHT_RED_WINDOW_HOURS = 2 * 24;

export type DanielsWeightZone = 'yellow' | 'red' | null;

export type WeightTrendClassification = {
  zone: 'yellow' | null;
  gainLbs: number | null;
  windowHours: number | null;
  thresholdLbs: number | null;
};

export function classifyWeightTrend(params: {
  latestWeightLbs: number | null;
  oldestWeightLbs: number | null;
  latestAt: Date | string | null;
  oldestAt: Date | string | null;
}): WeightTrendClassification {
  if (
    params.latestWeightLbs == null ||
    params.oldestWeightLbs == null ||
    params.latestAt == null ||
    params.oldestAt == null
  ) {
    return { zone: null, gainLbs: null, windowHours: null, thresholdLbs: null };
  }
  const windowHours =
    (new Date(params.latestAt).getTime() - new Date(params.oldestAt).getTime()) /
    (60 * 60 * 1000);
  const gainLbs = params.latestWeightLbs - params.oldestWeightLbs;
  const zone = classifyDanielsWeightGain({ gainLbs, hours: windowHours });
  const thresholdLbs = windowHours <= DANIELS_WEIGHT_YELLOW_ONE_DAY_HOURS
    ? DANIELS_WEIGHT_YELLOW_ONE_DAY_LBS
    : windowHours <= DANIELS_WEIGHT_YELLOW_MULTI_DAY_HOURS
      ? DANIELS_WEIGHT_YELLOW_MULTI_DAY_LBS
      : null;
  return { zone: zone === 'yellow' ? 'yellow' : null, gainLbs, windowHours, thresholdLbs };
}

export function classifyWeightTrendFromReadings(
  readingsNewestFirst: Array<{ weightLbs: number; loggedAt: Date | string }>
): WeightTrendClassification {
  const latest = readingsNewestFirst[0];
  if (!latest) return { zone: null, gainLbs: null, windowHours: null, thresholdLbs: null };
  const matches = readingsNewestFirst.slice(1).map((reading) =>
    classifyWeightTrend({
      latestWeightLbs: latest.weightLbs,
      oldestWeightLbs: reading.weightLbs,
      latestAt: latest.loggedAt,
      oldestAt: reading.loggedAt,
    })
  );
  return matches
    .filter((result) => result.zone === 'yellow')
    .sort((left, right) => (right.gainLbs ?? 0) - (left.gainLbs ?? 0))[0]
    ?? matches[0]
    ?? { zone: null, gainLbs: null, windowHours: null, thresholdLbs: null };
}

export function classifyDanielsWeightGain(params: {
  gainLbs: number;
  hours: number;
  hasSevereAssociatedSymptoms?: boolean;
}): DanielsWeightZone {
  const { gainLbs, hours, hasSevereAssociatedSymptoms = false } = params;
  if (!Number.isFinite(gainLbs) || !Number.isFinite(hours) || gainLbs <= 0 || hours <= 0) {
    return null;
  }

  if (
    hasSevereAssociatedSymptoms &&
    gainLbs > DANIELS_WEIGHT_RED_MIN_EXCLUSIVE_LBS &&
    hours <= DANIELS_WEIGHT_RED_WINDOW_HOURS
  ) {
    return 'red';
  }
  if (
    hours <= DANIELS_WEIGHT_YELLOW_ONE_DAY_HOURS &&
    gainLbs >= DANIELS_WEIGHT_YELLOW_ONE_DAY_LBS
  ) {
    return 'yellow';
  }
  if (
    hours <= DANIELS_WEIGHT_YELLOW_MULTI_DAY_HOURS &&
    gainLbs >= DANIELS_WEIGHT_YELLOW_MULTI_DAY_LBS
  ) {
    return 'yellow';
  }
  return null;
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
  fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
};

function wordsToNumber(token: string): number | null {
  const normalized = token.trim().toLowerCase();
  if (/^\d+(?:\.\d+)?$/.test(normalized)) return Number.parseFloat(normalized);
  return NUMBER_WORDS[normalized] ?? null;
}

const WEIGHT_NUMBER =
  '(\\d+(?:\\.\\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)';
const WEIGHT_GAIN_PATTERNS: RegExp[] = [
  new RegExp(`\\b(?:up|gained|gone up|went up|put on)\\s+(?:about\\s+|around\\s+|like\\s+|roughly\\s+)?${WEIGHT_NUMBER}\\s+(?:more\\s+|extra\\s+)?(?:pounds?|lbs?)\\b`, 'i'),
  new RegExp(`\\b${WEIGHT_NUMBER}\\s+more\\s+(?:pounds?|lbs?)\\b`, 'i'),
  new RegExp(`\\b${WEIGHT_NUMBER}\\s+(?:pounds?|lbs?)\\s+(?:more|heavier|up)\\b`, 'i'),
];

function reportedWindowHours(text: string): number | null {
  if (/\b(?:since yesterday|overnight|today)\b/i.test(text)) return 24;
  if (/\b(?:24\s+hours?|1\s+day|one\s+day)\b/i.test(text)) return 24;
  const dayMatch = text.match(/\b(?:last|past|in|over|within|during|ago|the)\s*(?:the\s+)?(?:last|past)?\s*(2|two|3|three|4|four|5|five)\s+days?\b/i);
  if (dayMatch?.[1]) {
    const days = wordsToNumber(dayMatch[1]);
    return days ? days * 24 : null;
  }
  if (/\b(?:this week|over the week|in the last week|over the last week)\b/i.test(text)) {
    return 7 * 24;
  }
  return null;
}

export type ReportedWeightGain = { gainLbs: number; hours: number; matchedText: string };

export function extractReportedWeightGain(text: string): ReportedWeightGain | null {
  const hours = reportedWindowHours(text);
  if (hours == null) return null;
  for (const pattern of WEIGHT_GAIN_PATTERNS) {
    const match = pattern.exec(text);
    if (!match?.[1]) continue;
    const gainLbs = wordsToNumber(match[1]);
    if (gainLbs != null) return { gainLbs, hours, matchedText: match[0].trim() };
  }
  return null;
}
