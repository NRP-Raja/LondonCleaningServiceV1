import { AppError } from '../middleware/validate.js';

export const LONDON_TIMEZONE = 'Europe/London';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

const LONDON_PARTS_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: LONDON_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23'
});

function pad2(n) {
  return String(n).padStart(2, '0');
}

function pad4(n) {
  return String(n).padStart(4, '0');
}

function toValidDate(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) {
    throw new AppError(400, 'INVALID_DATE', 'Invalid date value provided.');
  }
  return d;
}

/**
 * Verifies that `dateStr` is an exact YYYY-MM-DD real calendar date
 * (rejects e.g. 2026-02-30, 2026-04-31, 2026-13-01).
 */
export function isRealCalendarDate(dateStr) {
  if (typeof dateStr !== 'string') return false;
  const match = DATE_RE.exec(dateStr);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Returns wall-clock parts `{ year, month, day, hour, minute, second }`
 * in `Europe/London` for a UTC `Date` (or timestamp/ISO string).
 */
export function getLondonParts(date = new Date()) {
  const d = toValidDate(date);
  const formatted = LONDON_PARTS_FORMATTER.formatToParts(d);
  const map = {};
  for (const part of formatted) {
    if (part.type !== 'literal') {
      map[part.type] = Number(part.value);
    }
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second
  };
}

/**
 * Returns the exact Europe/London UTC offset in minutes for `utcDate`
 * (`0` during GMT, `60` during BST).
 */
export function getLondonOffsetMinutes(utcDate = new Date()) {
  const d = toValidDate(utcDate);
  const p = getLondonParts(d);
  const asUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const actualSecMs = Math.floor(d.getTime() / 1000) * 1000;
  return Math.round((asUtcMs - actualSecMs) / 60000);
}

function matchesLondonWallClock(utcDate, year, month, day, hour, minute) {
  const p = getLondonParts(utcDate);
  return (
    p.year === year &&
    p.month === month &&
    p.day === day &&
    p.hour === hour &&
    p.minute === minute
  );
}

/**
 * Parses a Europe/London wall-clock `(dateStr, timeStr)` into an exact UTC `Date`.
 * - Rejects invalid calendar dates with AppError(400, 'INVALID_DATE', ...)
 * - Rejects invalid HH:MM times with AppError(400, 'INVALID_TIME', ...)
 * - Rejects spring-forward non-existent wall times (e.g. 2026-03-29 01:30)
 *   with AppError(400, 'INVALID_DST_TIME', ...)
 * - Deterministically resolves autumn fall-back ambiguous times (e.g. 2026-10-25 01:30)
 *   to the earlier BST (UTC+1) instant.
 */
export function parseLondonDateTime(dateStr, timeStr) {
  if (!isRealCalendarDate(dateStr)) {
    throw new AppError(
      400,
      'INVALID_DATE',
      'Date must be a valid calendar date in YYYY-MM-DD format.'
    );
  }
  if (typeof timeStr !== 'string' || !TIME_RE.test(timeStr)) {
    throw new AppError(
      400,
      'INVALID_TIME',
      'Time must be a valid 24-hour time in HH:MM format.'
    );
  }

  const [, yStr, mStr, dStr] = DATE_RE.exec(dateStr);
  const [, hStr, minStr] = TIME_RE.exec(timeStr);
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const hour = Number(hStr);
  const minute = Number(minStr);

  const wallAsUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const bstCandidate = new Date(wallAsUtcMs - 60 * 60 * 1000);
  const gmtCandidate = new Date(wallAsUtcMs);

  const bstMatches = matchesLondonWallClock(bstCandidate, year, month, day, hour, minute);
  const gmtMatches = matchesLondonWallClock(gmtCandidate, year, month, day, hour, minute);

  if (!bstMatches && !gmtMatches) {
    throw new AppError(
      400,
      'INVALID_DST_TIME',
      'The selected time does not exist in Europe/London due to the British Summer Time clock change.'
    );
  }

  // If both match (autumn fall-back), deterministically choose the earlier BST (UTC+1) instant.
  if (bstMatches) {
    return bstCandidate;
  }
  return gmtCandidate;
}

/**
 * Formats a `Date` as `'YYYY-MM-DD'` in `Europe/London`.
 */
export function formatLondonDate(date = new Date()) {
  const p = getLondonParts(date);
  return `${pad4(p.year)}-${pad2(p.month)}-${pad2(p.day)}`;
}

/**
 * Formats a `Date` as `'HH:MM'` in `Europe/London`.
 */
export function formatLondonTime(date = new Date()) {
  const p = getLondonParts(date);
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

/**
 * Returns day of week `0..6` (Sun=0..Sat=6) for a valid `YYYY-MM-DD` calendar date.
 */
export function getLondonDayOfWeek(dateStr) {
  if (!isRealCalendarDate(dateStr)) {
    throw new AppError(
      400,
      'INVALID_DATE',
      'Date must be a valid calendar date in YYYY-MM-DD format.'
    );
  }
  const [, yStr, mStr, dStr] = DATE_RE.exec(dateStr);
  const dt = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr)));
  return dt.getUTCDay();
}

/**
 * Pure calendar-day shift of a `YYYY-MM-DD` date string by `deltaDays`, returning `'YYYY-MM-DD'`.
 */
export function shiftDateStr(dateStr, deltaDays) {
  if (!isRealCalendarDate(dateStr)) {
    throw new AppError(
      400,
      'INVALID_DATE',
      'Date must be a valid calendar date in YYYY-MM-DD format.'
    );
  }
  const delta = Number(deltaDays);
  if (!Number.isInteger(delta)) {
    throw new AppError(
      400,
      'INVALID_DATE',
      'deltaDays must be an integer.'
    );
  }
  const [, yStr, mStr, dStr] = DATE_RE.exec(dateStr);
  const dt = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + delta));
  return `${pad4(dt.getUTCFullYear())}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}
