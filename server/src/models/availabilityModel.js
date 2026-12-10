import { queryAll, queryGet, execute, withTransaction } from '../config/db.js';

export function timeToMinutes(hhmm) {
  if (typeof hhmm !== 'string') return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function listAvailabilityForCleaner(cleanerId) {
  return queryAll(
    `SELECT * FROM cleaner_availability
     WHERE cleaner_id = ?
     ORDER BY specific_date IS NOT NULL ASC, specific_date ASC, day_of_week ASC, start_time ASC`,
    [cleanerId]
  );
}

export function replaceWeeklyAvailability(cleanerId, weeklySlots = []) {
  return withTransaction(() => {
    execute(
      'DELETE FROM cleaner_availability WHERE cleaner_id = ? AND specific_date IS NULL',
      [cleanerId]
    );

    for (const slot of weeklySlots) {
      execute(
        `INSERT INTO cleaner_availability (
          cleaner_id, day_of_week, specific_date, start_time, end_time, is_available, notes
        ) VALUES (?, ?, NULL, ?, ?, ?, ?)`,
        [
          cleanerId,
          Number(slot.day_of_week ?? slot.dayOfWeek),
          slot.start_time ?? slot.startTime,
          slot.end_time ?? slot.endTime,
          slot.is_available !== undefined ? (slot.is_available ? 1 : 0) : 1,
          slot.notes ?? null
        ]
      );
    }

    return listAvailabilityForCleaner(cleanerId);
  });
}

export function addAvailabilitySlot({
  cleanerId,
  dayOfWeek = null,
  specificDate = null,
  startTime,
  endTime,
  isAvailable = 1,
  notes = null
}) {
  const res = execute(
    `INSERT INTO cleaner_availability (
      cleaner_id, day_of_week, specific_date, start_time, end_time, is_available, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      cleanerId,
      dayOfWeek,
      specificDate,
      startTime,
      endTime,
      isAvailable ? 1 : 0,
      notes
    ]
  );
  return queryGet('SELECT * FROM cleaner_availability WHERE id = ?', [
    res.lastInsertRowid
  ]);
}

export function deleteAvailabilitySlot(id, cleanerId = null) {
  if (cleanerId !== null) {
    return execute(
      'DELETE FROM cleaner_availability WHERE id = ? AND cleaner_id = ?',
      [id, cleanerId]
    );
  }
  return execute('DELETE FROM cleaner_availability WHERE id = ?', [id]);
}

export function isCleanerAvailable(
  cleanerId,
  dateStr,
  startTime,
  durationMins = 120,
  excludeBookingId = null
) {
  const cleaner = queryGet(
    `SELECT u.id, u.is_active, cp.employment_status
     FROM users u
     JOIN cleaner_profiles cp ON cp.user_id = u.id
     WHERE u.id = ? AND u.role = 'cleaner'`,
    [cleanerId]
  );

  if (!cleaner || !cleaner.is_active || cleaner.employment_status === 'inactive') {
    return { available: false, reason: 'Cleaner is inactive or unavailable.' };
  }

  const reqStart = timeToMinutes(startTime);
  if (reqStart === null) {
    return { available: false, reason: 'Invalid start time.' };
  }
  const reqEnd = reqStart + Number(durationMins || 120);

  // Check date-specific overrides first
  const dateOverrides = queryAll(
    `SELECT * FROM cleaner_availability
     WHERE cleaner_id = ? AND specific_date = ?`,
    [cleanerId, dateStr]
  );

  let checkedExplicitAvailableOverride = false;

  if (dateOverrides.length > 0) {
    const blocked = dateOverrides.some((slot) => {
      if (slot.is_available) return false;
      const s = timeToMinutes(slot.start_time);
      const e = timeToMinutes(slot.end_time);
      return s !== null && e !== null && reqStart < e && reqEnd > s;
    });
    if (blocked) {
      return { available: false, reason: 'Cleaner marked unavailable on this date.' };
    }

    const availableWindows = dateOverrides.filter((slot) => slot.is_available);
    if (availableWindows.length > 0) {
      checkedExplicitAvailableOverride = true;
      const fitsWindow = availableWindows.some((slot) => {
        const s = timeToMinutes(slot.start_time);
        const e = timeToMinutes(slot.end_time);
        return s !== null && e !== null && reqStart >= s && reqEnd <= e;
      });
      if (!fitsWindow) {
        return {
          available: false,
          reason: 'Requested time falls outside cleaner override availability.'
        };
      }
    }
  }

  if (!checkedExplicitAvailableOverride) {
    // Check recurring weekly schedule
    const dayOfWeek = new Date(`${dateStr}T12:00:00Z`).getUTCDay();
    const weeklyWindows = queryAll(
      `SELECT * FROM cleaner_availability
       WHERE cleaner_id = ? AND specific_date IS NULL AND day_of_week = ? AND is_available = 1`,
      [cleanerId, dayOfWeek]
    );

    if (weeklyWindows.length === 0) {
      return {
        available: false,
        reason: 'Cleaner does not work on this day of the week.'
      };
    }

    const fitsWeekly = weeklyWindows.some((slot) => {
      const s = timeToMinutes(slot.start_time);
      const e = timeToMinutes(slot.end_time);
      return s !== null && e !== null && reqStart >= s && reqEnd <= e;
    });
    if (!fitsWeekly) {
      return {
        available: false,
        reason: 'Requested time falls outside cleaner working hours.'
      };
    }
  }

  // Check conflicting active bookings on the same date
  const sameDayBookings = queryAll(
    `SELECT id, reference_code, scheduled_time, estimated_duration_mins
     FROM bookings
     WHERE cleaner_id = ?
       AND scheduled_date = ?
       AND status NOT IN ('cancelled', 'completed')
       AND (? IS NULL OR id != ?)`,
    [cleanerId, dateStr, excludeBookingId, excludeBookingId]
  );

  for (const job of sameDayBookings) {
    const jobStart = timeToMinutes(job.scheduled_time);
    if (jobStart === null) continue;
    const jobEnd = jobStart + Number(job.estimated_duration_mins || 120);
    if (reqStart < jobEnd && reqEnd > jobStart) {
      return {
        available: false,
        reason: `Cleaner already has booking ${job.reference_code} during this window.`
      };
    }
  }

  return { available: true };
}
