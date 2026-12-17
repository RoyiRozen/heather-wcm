export interface BusinessDayOptions {
  excludeFederalHolidays?: boolean;
}

const FEDERAL_HOLIDAY_CACHE = new Map<number, Set<string>>();

export function addBusinessDays(
  input: Date,
  businessDays: number,
  options: BusinessDayOptions = {}
): Date {
  const result = new Date(input);
  let remaining = Math.max(0, Math.trunc(businessDays));

  while (remaining > 0) {
    result.setDate(result.getDate() + 1);
    if (isBusinessDay(result, options)) {
      remaining -= 1;
    }
  }

  return result;
}

export function isBusinessDay(date: Date, options: BusinessDayOptions = {}): boolean {
  if (isWeekend(date)) {
    return false;
  }

  if (!options.excludeFederalHolidays) {
    return true;
  }

  return !getFederalHolidayKeys(date.getFullYear()).has(toDateKey(date));
}

export function endOfDay(input: Date): Date {
  const result = new Date(input);
  result.setHours(23, 59, 59, 999);
  return result;
}

export function toDateKey(input: Date): string {
  const year = input.getFullYear();
  const month = `${input.getMonth() + 1}`.padStart(2, '0');
  const day = `${input.getDate()}`.padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function isWeekend(date: Date): boolean {
  const day = date.getDay();
  return day === 0 || day === 6;
}

function getFederalHolidayKeys(year: number): Set<string> {
  const cached = FEDERAL_HOLIDAY_CACHE.get(year);
  if (cached) {
    return cached;
  }

  const keys = new Set<string>();

  for (const sourceYear of [year - 1, year, year + 1]) {
    const fixedDates = [
      new Date(sourceYear, 0, 1),
      new Date(sourceYear, 5, 19),
      new Date(sourceYear, 6, 4),
      new Date(sourceYear, 10, 11),
      new Date(sourceYear, 11, 25),
    ];

    for (const holiday of fixedDates) {
      const observed = observeFixedHoliday(holiday);
      if (observed.getFullYear() === year) {
        keys.add(toDateKey(observed));
      }
    }
  }

  const floatingDates = [
    nthWeekdayOfMonth(year, 0, 1, 3),
    nthWeekdayOfMonth(year, 1, 1, 3),
    lastWeekdayOfMonth(year, 4, 1),
    nthWeekdayOfMonth(year, 8, 1, 1),
    nthWeekdayOfMonth(year, 9, 1, 2),
    nthWeekdayOfMonth(year, 10, 4, 4),
  ];

  for (const holiday of floatingDates) {
    keys.add(toDateKey(holiday));
  }

  FEDERAL_HOLIDAY_CACHE.set(year, keys);
  return keys;
}

function observeFixedHoliday(input: Date): Date {
  const result = new Date(input);
  const day = result.getDay();

  if (day === 6) {
    result.setDate(result.getDate() - 1);
  } else if (day === 0) {
    result.setDate(result.getDate() + 1);
  }

  return result;
}

function nthWeekdayOfMonth(
  year: number,
  monthIndex: number,
  weekday: number,
  occurrence: number
): Date {
  const firstOfMonth = new Date(year, monthIndex, 1);
  const offset = (weekday - firstOfMonth.getDay() + 7) % 7;
  return new Date(year, monthIndex, 1 + offset + (occurrence - 1) * 7);
}

function lastWeekdayOfMonth(year: number, monthIndex: number, weekday: number): Date {
  const lastOfMonth = new Date(year, monthIndex + 1, 0);
  const offset = (lastOfMonth.getDay() - weekday + 7) % 7;
  return new Date(year, monthIndex, lastOfMonth.getDate() - offset);
}
