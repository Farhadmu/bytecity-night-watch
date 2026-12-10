const TS_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Parses a strict Dhaka timestamp ("YYYY-MM-DDTHH:MM:SS+06:00") into epoch seconds.
 * Returns null if format or calendar date/time is invalid.
 */
export function parseDhakaTimestamp(ts: string): number | null {
  const m = TS_REGEX.exec(ts);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);

  if (!isValidCalendarDate(year, month, day)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return null;
  }

  // Convert Dhaka wall-clock (+06:00) to UTC epoch seconds
  return Math.floor(Date.UTC(year, month - 1, day, hour, minute, second) / 1000) - 6 * 3600;
}

/**
 * Parses a strict date string ("YYYY-MM-DD") into UTC midnight day index (days since 1970-01-01).
 * Returns null if invalid.
 */
export function parseCalendarDateDays(dateStr: string): number | null {
  const m = DATE_REGEX.exec(dateStr);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!isValidCalendarDate(year, month, day)) return null;
  return Math.floor(Date.UTC(year, month - 1, day) / 86400000);
}

/**
 * Returns Dhaka clock hour (0..23) for a valid Dhaka timestamp string.
 */
export function getDhakaHour(ts: string): number {
  return Number(ts.slice(11, 13));
}

/**
 * Returns Dhaka clock date+hour key ("YYYY-MM-DD HH") for analyst hold capacity tracking.
 */
export function getDhakaHourKey(ts: string): string {
  return `${ts.slice(0, 10)} ${ts.slice(11, 13)}`;
}

/**
 * Returns calendar days difference in Dhaka between `firstSeenDate` ("YYYY-MM-DD") and `eventTs` ("YYYY-MM-DDTHH:MM:SS+06:00").
 */
export function getDhakaCalendarDaysDiff(eventTs: string, firstSeenDate: string): number {
  const eventDay = parseCalendarDateDays(eventTs.slice(0, 10));
  const seenDay = parseCalendarDateDays(firstSeenDate);
  if (eventDay === null || seenDay === null) return 0;
  return eventDay - seenDay;
}

/**
 * Whole minutes, rounded down, from earlierTsEpochSec to currentTsEpochSec.
 */
export function wholeMinutesBetween(earlierTsEpochSec: number, currentTsEpochSec: number): number {
  return Math.floor((currentTsEpochSec - earlierTsEpochSec) / 60);
}
