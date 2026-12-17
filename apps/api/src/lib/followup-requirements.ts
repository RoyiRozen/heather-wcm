import type { DischargeSummaryParsed, StructuredFollowUp } from './discharge-parser';

export type RequirementType =
  | 'pcp'
  | 'specialist'
  | 'ed_recheck'
  | 'imaging'
  | 'lab'
  | 'wound_check'
  | 'other';

export interface DerivedFollowupRequirement {
  requirementType: RequirementType;
  specialty: string | null;
  providerName: string | null;
  dueBy: string | null;
  windowLabel: string | null;
  source: 'discharge_summary';
  preExistingAppointment: {
    at: Date | null;
    dateOnly: string | null;
    location: string | null;
    phone: string | null;
  } | null;
}

type Classification = Pick<DerivedFollowupRequirement, 'requirementType' | 'specialty'>;

const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

const NUMBER_PATTERN = '(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten)';

const SPECIALIST_PATTERNS: Array<{ specialty: string; pattern: RegExp }> = [
  { specialty: 'cardiology', pattern: /\b(?:cardiology|cardiologist)\b/i },
  { specialty: 'gastroenterology', pattern: /\b(?:gi|gastroenterology)\b/i },
  { specialty: 'orthopedics', pattern: /\b(?:ortho|orthopedic|orthopedics)\b/i },
  { specialty: 'ent', pattern: /\bent\b/i },
  { specialty: 'urology', pattern: /\b(?:urology|urologist)\b/i },
  { specialty: 'neurology', pattern: /\b(?:neuro|neurology|neurologist)\b/i },
  { specialty: 'dermatology', pattern: /\b(?:derm|dermatology|dermatologist)\b/i },
  { specialty: 'obgyn', pattern: /\b(?:ob\s*[/-]\s*gyn|obstetrics|gynecology)\b/i },
  { specialty: 'pulmonology', pattern: /\bpulmon(?:ology|ologist)\b/i },
  { specialty: 'nephrology', pattern: /\bnephro(?:logy|logist)\b/i },
  { specialty: 'surgery', pattern: /\b(?:surgery|surgeon|surgical)\b/i },
];

/**
 * An EXPLICIT instruction to come back to the emergency department. This wins
 * over every other provider, because "come back here if X" is the one line on a
 * discharge sheet that names a place the patient must return to.
 */
const ED_RETURN_PATTERN =
  /\breturn(?:ing)?\s+to\s+(?:the\s+)?(?:ED|ER|emergency\s+(?:department|room))\b|\b(?:come\s+back|go\s+back)\s+to\s+(?:the\s+)?(?:ED|ER|emergency\s+(?:department|room))\b|\b(?:ED|ER|emergency\s+department)\s+re[ -]?check\b/i;
/**
 * A BARE "recheck" with no provider named. Only reached after every explicit
 * provider has been tried: "See PCP in 3 to 5 days for a recheck" is a PCP
 * visit, not an ED return, and classifying it as `ed_recheck` routed a routine
 * primary-care follow-up as if the patient had to go back to the ED.
 */
const BARE_RECHECK_PATTERN = /\bre[ -]?check\b/i;
const WOUND_CHECK_PATTERN = /\b(?:wound|suture|staple\s+removal)\b/i;
const PCP_PATTERN = /\b(?:pcp|primary\s+care|family\s+doctor)\b/i;
const IMAGING_PATTERN = /\b(?:imaging|ct|ultrasound|x[ -]?ray|mri)\b/i;
const LAB_PATTERN = /\b(?:labs?|culture|blood\s+work)\b/i;

function matchKnownSpecialty(text: string): string | null {
  for (const { specialty, pattern } of SPECIALIST_PATTERNS) {
    if (pattern.test(text)) return specialty;
  }
  return null;
}

/**
 * Precedence: an EXPLICIT "return to the ED" first, then whichever provider the
 * line actually names, and only then a bare "recheck" with no provider at all.
 *
 * The word "recheck" used to be tested first, so "See PCP in 3 to 5 days for a
 * recheck" — an ordinary discharge line — came back as `ed_recheck`, which
 * routes a primary-care follow-up as an ED return. A bare recheck must never
 * outrank a provider the sheet actually names.
 */
export function classifyFollowUpText(text: string): Classification {
  if (ED_RETURN_PATTERN.test(text)) {
    return { requirementType: 'ed_recheck', specialty: null };
  }
  if (WOUND_CHECK_PATTERN.test(text)) {
    return { requirementType: 'wound_check', specialty: null };
  }

  const specialty = matchKnownSpecialty(text);
  if (specialty) return { requirementType: 'specialist', specialty };

  if (PCP_PATTERN.test(text)) return { requirementType: 'pcp', specialty: null };
  if (IMAGING_PATTERN.test(text)) return { requirementType: 'imaging', specialty: null };
  if (LAB_PATTERN.test(text)) return { requirementType: 'lab', specialty: null };
  // No provider named anywhere in the line: a bare "recheck" still means come
  // back to where they were seen.
  if (BARE_RECHECK_PATTERN.test(text)) {
    return { requirementType: 'ed_recheck', specialty: null };
  }
  return { requirementType: 'other', specialty: null };
}

function numberValue(value: string): number | null {
  if (/^\d+$/.test(value)) return Number.parseInt(value, 10);
  return NUMBER_WORDS[value.toLowerCase()] ?? null;
}

function utcMidnight(date: Date): Date | null {
  if (!Number.isFinite(date.getTime())) return null;
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function calendarDate(year: number, month: number, day: number): Date | null {
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    return null;
  }
  return candidate;
}

function parseCalendarDate(value: Date | string): Date | null {
  if (value instanceof Date) return utcMidnight(value);

  const trimmed = value.trim();
  const yearFirst = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\b|T)/);
  if (yearFirst) {
    return calendarDate(Number(yearFirst[1]), Number(yearFirst[2]), Number(yearFirst[3]));
  }

  const monthFirst = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (monthFirst) {
    return calendarDate(Number(monthFirst[3]), Number(monthFirst[1]), Number(monthFirst[2]));
  }

  const parsedMillis = Date.parse(trimmed);
  if (!Number.isFinite(parsedMillis)) return null;
  return utcMidnight(new Date(parsedMillis));
}

function formatCalendarDate(date: Date): string {
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function addUtcDays(date: Date, days: number): string {
  const result = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  result.setUTCDate(result.getUTCDate() + days);
  return formatCalendarDate(result);
}

interface WindowMatch {
  label: string;
  days: number;
}

function findWindow(text: string): WindowMatch | null {
  const rangePatterns: Array<{ pattern: RegExp; multiplier: number }> = [
    {
      pattern: new RegExp(
        `\\b(?:in\\s+)?(${NUMBER_PATTERN})\\s*(?:to|[-–])\\s*(${NUMBER_PATTERN})\\s+days?\\b`,
        'i'
      ),
      multiplier: 1,
    },
    {
      pattern: new RegExp(
        `\\b(${NUMBER_PATTERN})\\s*(?:to|[-–])\\s*(${NUMBER_PATTERN})\\s+weeks?\\b`,
        'i'
      ),
      multiplier: 7,
    },
    {
      pattern: new RegExp(
        `\\ben\\s+(${NUMBER_PATTERN})\\s+a\\s+(${NUMBER_PATTERN})\\s+d[ií]as\\b`,
        'i'
      ),
      multiplier: 1,
    },
    {
      pattern: new RegExp(
        `\\ben\\s+(${NUMBER_PATTERN})\\s+a\\s+(${NUMBER_PATTERN})\\s+semanas\\b`,
        'i'
      ),
      multiplier: 7,
    },
  ];

  for (const { pattern, multiplier } of rangePatterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const first = numberValue(match[1]);
    const second = numberValue(match[2]);
    if (first !== null && second !== null) {
      return { label: match[0].trim().slice(0, 60), days: Math.max(first, second) * multiplier };
    }
  }

  const singlePatterns: Array<{ pattern: RegExp; days: (match: RegExpExecArray) => number }> = [
    {
      pattern: new RegExp(`\\bin\\s+(${NUMBER_PATTERN})\\s+days?\\b`, 'i'),
      days: (match) => numberValue(match[1]) ?? 0,
    },
    { pattern: /\b(?:within\s+a\s+week|(?:1|one)\s+week)\b/i, days: () => 7 },
    { pattern: /\b(?:as\s+soon\s+as\s+possible|asap)\b/i, days: () => 3 },
    { pattern: /\blo\s+antes\s+posible\b/i, days: () => 3 },
    { pattern: /\b(?:tomorrow|ma[ñn]ana)\b/i, days: () => 1 },
    { pattern: /\b48\s*(?:hours?|h)\b/i, days: () => 2 },
    { pattern: /\b24\s*(?:hours?|h)\b/i, days: () => 1 },
  ];

  for (const { pattern, days } of singlePatterns) {
    const match = pattern.exec(text);
    if (match) return { label: match[0].trim().slice(0, 60), days: days(match) };
  }

  return null;
}

function parseWindowWithOptionalAnchor(
  text: string,
  dischargeDate: Date | null
): { dueBy: string | null; windowLabel: string | null } {
  const match = findWindow(text);
  if (!match) return { dueBy: null, windowLabel: null };
  return {
    dueBy: dischargeDate ? addUtcDays(dischargeDate, match.days) : null,
    windowLabel: match.label,
  };
}

export function parseFollowUpWindow(
  text: string,
  dischargeDate: Date
): { dueBy: string | null; windowLabel: string | null } {
  return parseWindowWithOptionalAnchor(text, utcMidnight(dischargeDate));
}

function parseTime(value: string | undefined): { hours: number; minutes: number } | null {
  if (!value) return null;
  const match = value.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!match) return null;

  let hours = Number(match[1]);
  const minutes = Number(match[2] ?? '0');
  const meridiem = match[3]?.toLowerCase();
  if (minutes > 59 || (meridiem ? hours < 1 || hours > 12 : hours > 23)) return null;
  if (meridiem === 'am' && hours === 12) hours = 0;
  if (meridiem === 'pm' && hours !== 12) hours += 12;
  return { hours, minutes };
}

function appointmentDate(date: Date, time: string | undefined): Date {
  const parsedTime = parseTime(time);
  return new Date(
    Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate(),
      parsedTime?.hours ?? 0,
      parsedTime?.minutes ?? 0
    )
  );
}

function structuredTextValues(entry: StructuredFollowUp): string[] {
  return Object.entries(entry)
    .filter(([key, value]) => key !== 'date' && typeof value === 'string' && value.trim().length > 0)
    .map(([, value]) => value as string);
}

function classifyStructuredEntry(entry: StructuredFollowUp, textValues: string[]): Classification {
  const explicitSpecialty = entry.specialty?.trim();
  if (explicitSpecialty) {
    return {
      requirementType: 'specialist',
      specialty: matchKnownSpecialty(explicitSpecialty) ?? explicitSpecialty,
    };
  }
  return classifyFollowUpText(textValues.join(' '));
}

function findStructuredWindow(
  textValues: string[],
  dischargeDate: Date | null
): { dueBy: string | null; windowLabel: string | null } {
  for (const value of textValues) {
    const window = parseWindowWithOptionalAnchor(value, dischargeDate);
    if (window.windowLabel) return window;
  }
  return { dueBy: null, windowLabel: null };
}

function populatedFieldCount(requirement: DerivedFollowupRequirement): number {
  return [
    requirement.providerName,
    requirement.preExistingAppointment,
    requirement.windowLabel,
  ].filter((value) => value !== null).length;
}

function richerRequirement(
  current: DerivedFollowupRequirement,
  candidate: DerivedFollowupRequirement
): DerivedFollowupRequirement {
  if (current.dueBy && candidate.dueBy) {
    if (candidate.dueBy < current.dueBy) return candidate;
    if (current.dueBy < candidate.dueBy) return current;
  } else if (candidate.dueBy) {
    return candidate;
  } else if (current.dueBy) {
    return current;
  }

  const currentCount = populatedFieldCount(current);
  const candidateCount = populatedFieldCount(candidate);
  if (candidateCount !== currentCount) return candidateCount > currentCount ? candidate : current;

  for (const field of ['providerName', 'preExistingAppointment', 'windowLabel'] as const) {
    const currentHasField = current[field] !== null;
    const candidateHasField = candidate[field] !== null;
    if (currentHasField !== candidateHasField) return candidateHasField ? candidate : current;
  }
  return current;
}

function mergeRequirements(
  current: DerivedFollowupRequirement,
  candidate: DerivedFollowupRequirement
): DerivedFollowupRequirement {
  const winner = richerRequirement(current, candidate);
  const loser = winner === current ? candidate : current;
  return {
    ...winner,
    providerName: winner.providerName ?? loser.providerName,
    dueBy: winner.dueBy ?? loser.dueBy,
    windowLabel: winner.windowLabel ?? loser.windowLabel,
    preExistingAppointment: winner.preExistingAppointment ?? loser.preExistingAppointment,
  };
}

export function deriveRequirementsFromDischarge(
  parsed: DischargeSummaryParsed,
  dischargeDate: Date | string | null
): DerivedFollowupRequirement[] {
  const anchor = dischargeDate === null ? null : parseCalendarDate(dischargeDate);
  const encountered: DerivedFollowupRequirement[] = [];

  for (const entry of parsed.followUpsStructured ?? []) {
    const textValues = structuredTextValues(entry);
    const classification = classifyStructuredEntry(entry, textValues);
    if (!entry.provider?.trim() && !entry.specialty?.trim() && classification.requirementType === 'other') {
      continue;
    }

    const explicitDate = entry.date ? parseCalendarDate(entry.date) : null;
    const window = explicitDate
      ? { dueBy: formatCalendarDate(explicitDate), windowLabel: null }
      : findStructuredWindow(textValues, anchor);

    encountered.push({
      ...classification,
      providerName: entry.provider ?? null,
      dueBy: window.dueBy,
      windowLabel: window.windowLabel,
      source: 'discharge_summary',
      preExistingAppointment: explicitDate
        ? {
            at: appointmentDate(explicitDate, entry.time),
            dateOnly: formatCalendarDate(explicitDate),
            location: entry.location ?? null,
            phone: entry.phone ?? null,
          }
        : null,
    });
  }

  for (const text of parsed.followUp ?? []) {
    const classification = classifyFollowUpText(text);
    const window = parseWindowWithOptionalAnchor(text, anchor);
    encountered.push({
      ...classification,
      providerName: null,
      dueBy: window.dueBy,
      windowLabel: window.windowLabel,
      source: 'discharge_summary',
      preExistingAppointment: null,
    });
  }

  const deduped: DerivedFollowupRequirement[] = [];
  const indexes = new Map<string, number>();
  for (const requirement of encountered) {
    const key = `${requirement.requirementType}\u0000${requirement.specialty ?? ''}`;
    const existingIndex = indexes.get(key);
    if (existingIndex === undefined) {
      indexes.set(key, deduped.length);
      deduped.push(requirement);
    } else {
      deduped[existingIndex] = mergeRequirements(deduped[existingIndex], requirement);
    }
  }

  return deduped;
}
