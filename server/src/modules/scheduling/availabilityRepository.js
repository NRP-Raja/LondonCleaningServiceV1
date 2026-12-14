import { queryAll, queryGet, execute, withTransaction } from '../../config/db.js';
import {
  getLondonDayOfWeek,
  parseLondonDateTime,
  shiftDateStr
} from '../../utils/londonTime.js';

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

function resolveTravelBufferMins(options = {}) {
  if (
    options &&
    options.travelBufferMins !== undefined &&
    options.travelBufferMins !== null
  ) {
    const parsed = Number(options.travelBufferMins);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }
  const row = queryGet(
    "SELECT value FROM business_settings WHERE key = 'travel_buffer_mins'"
  );
  if (row && row.value !== undefined && row.value !== null && row.value !== '') {
    const parsed = Number(row.value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }
  return 0;
}

function evaluateSlotsForWindow(slots, dateStr, startTime, durationMins = 120) {
  let dayOfWeek;
  try {
    parseLondonDateTime(dateStr, startTime);
    dayOfWeek = getLondonDayOfWeek(dateStr);
  } catch (err) {
    return { available: false, reason: err?.message || 'Invalid date or time.' };
  }

  const reqStart = timeToMinutes(startTime);
  if (reqStart === null) {
    return { available: false, reason: 'Invalid start time.' };
  }
  const effectiveDurationMins = Number(durationMins || 120);
  if (!Number.isFinite(effectiveDurationMins) || effectiveDurationMins <= 0) {
    return { available: false, reason: 'Invalid booking duration.' };
  }
  const reqEnd = reqStart + effectiveDurationMins;

  const dateOverrides = slots.filter((slot) => slot.specific_date === dateStr);
  let checkedExplicitAvailableOverride = false;

  if (dateOverrides.length > 0) {
    const blocked = dateOverrides.some((slot) => {
      if (slot.is_available) return false;
      const s = timeToMinutes(slot.start_time);
      const e = timeToMinutes(slot.end_time);
      return s !== null && e !== null && reqStart < e && reqEnd > s;
    });
    if (blocked) {
      return {
        available: false,
        reason: 'Cleaner marked unavailable on this date.'
      };
    }

    const availableWindows = dateOverrides.filter((slot) =>
      Boolean(slot.is_available)
    );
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
    const weeklyWindows = slots.filter(
      (slot) =>
        (slot.specific_date === null || slot.specific_date === undefined) &&
        Number(slot.day_of_week) === dayOfWeek &&
        Boolean(slot.is_available)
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

  return { available: true };
}

export function findConflictingBookingsForAvailabilityChange({
  cleanerId,
  weeklySlots = null,
  blockedOverride = null,
  deleteSlotId = null
}) {
  const currentSlots = listAvailabilityForCleaner(cleanerId);
  let proposedSlots = currentSlots.map((slot) => ({ ...slot }));

  if (weeklySlots !== null && weeklySlots !== undefined) {
    proposedSlots = proposedSlots.filter(
      (slot) => slot.specific_date !== null && slot.specific_date !== undefined
    );
    for (const slot of weeklySlots) {
      const isAvailable =
        slot?.is_available !== undefined
          ? slot.is_available
            ? 1
            : 0
          : slot?.isAvailable !== undefined
            ? slot.isAvailable
              ? 1
              : 0
            : 1;
      proposedSlots.push({
        id: null,
        cleaner_id: cleanerId,
        day_of_week: Number(slot.day_of_week ?? slot.dayOfWeek),
        specific_date: null,
        start_time: String(slot.start_time ?? slot.startTime ?? '').trim(),
        end_time: String(slot.end_time ?? slot.endTime ?? '').trim(),
        is_available: isAvailable,
        notes: slot.notes ?? null
      });
    }
  }

  let overrideDate = null;
  if (blockedOverride !== null && blockedOverride !== undefined) {
    overrideDate = String(
      blockedOverride.specific_date ?? blockedOverride.specificDate ?? ''
    ).trim();
    const overrideIsAvailable =
      blockedOverride.is_available !== undefined
        ? blockedOverride.is_available
          ? 1
          : 0
        : blockedOverride.isAvailable !== undefined
          ? blockedOverride.isAvailable
            ? 1
            : 0
          : 0;
    proposedSlots.push({
      id: null,
      cleaner_id: cleanerId,
      day_of_week: null,
      specific_date: overrideDate,
      start_time: String(
        blockedOverride.start_time ?? blockedOverride.startTime ?? '00:00'
      ).trim(),
      end_time: String(
        blockedOverride.end_time ?? blockedOverride.endTime ?? '23:59'
      ).trim(),
      is_available: overrideIsAvailable,
      notes: blockedOverride.notes ?? null
    });
  }

  if (deleteSlotId !== null && deleteSlotId !== undefined) {
    const targetSlotId = Number(deleteSlotId);
    proposedSlots = proposedSlots.filter(
      (slot) => Number(slot.id) !== targetSlotId
    );
  }

  const activeBookings = queryAll(
    `SELECT id, reference_code, scheduled_date, scheduled_time, estimated_duration_mins
     FROM bookings
     WHERE cleaner_id = ?
       AND status IN ('assigned', 'rescheduled', 'on_the_way', 'in_progress')
     ORDER BY scheduled_date ASC, scheduled_time ASC, id ASC`,
    [cleanerId]
  );

  const conflicts = [];
  for (const booking of activeBookings) {
    const beforeCheck = evaluateSlotsForWindow(
      currentSlots,
      booking.scheduled_date,
      booking.scheduled_time,
      booking.estimated_duration_mins
    );
    const afterCheck = evaluateSlotsForWindow(
      proposedSlots,
      booking.scheduled_date,
      booking.scheduled_time,
      booking.estimated_duration_mins
    );

    const affectedByOverride = Boolean(
      overrideDate && booking.scheduled_date === overrideDate
    );

    if (!afterCheck.available && (beforeCheck.available || affectedByOverride)) {
      conflicts.push({
        id: booking.id,
        reference_code: booking.reference_code,
        scheduled_date: booking.scheduled_date,
        scheduled_time: booking.scheduled_time,
        estimated_duration_mins: booking.estimated_duration_mins,
        reason: afterCheck.reason
      });
    }
  }

  return conflicts;
}

export function isCleanerAvailable(
  cleanerId,
  dateStr,
  startTime,
  durationMins = 120,
  excludeBookingId = null,
  options = {}
) {
  const cleaner = queryGet(
    `SELECT u.id, u.is_active, cp.employment_status
     FROM users u
     JOIN cleaner_profiles cp ON cp.user_id = u.id
     WHERE u.id = ? AND u.role = 'cleaner'`,
    [cleanerId]
  );

  if (
    !cleaner ||
    !cleaner.is_active ||
    cleaner.employment_status === 'inactive' ||
    cleaner.employment_status === 'off_duty'
  ) {
    return {
      available: false,
      reason: 'Cleaner is currently off duty or inactive.'
    };
  }

  let reqStartDate;
  try {
    reqStartDate = parseLondonDateTime(dateStr, startTime);
  } catch (err) {
    return {
      available: false,
      reason: err?.message || 'Invalid date or time.'
    };
  }

  const effectiveDurationMins = Number(durationMins || 120);
  if (!Number.isFinite(effectiveDurationMins) || effectiveDurationMins <= 0) {
    return { available: false, reason: 'Invalid booking duration.' };
  }

  const slots = listAvailabilityForCleaner(cleanerId);
  const slotCheck = evaluateSlotsForWindow(
    slots,
    dateStr,
    startTime,
    effectiveDurationMins
  );
  if (!slotCheck.available) {
    return slotCheck;
  }

  // Check conflicting active bookings across prev/same/next dates (handles cross-midnight & DST)
  const prevDate = shiftDateStr(dateStr, -1);
  const nextDate = shiftDateStr(dateStr, 1);
  const nearbyBookings = queryAll(
    `SELECT id, reference_code, scheduled_date, scheduled_time, estimated_duration_mins
     FROM bookings
     WHERE cleaner_id = ?
       AND scheduled_date IN (?, ?, ?)
       AND status NOT IN ('cancelled', 'completed')
       AND (? IS NULL OR id != ?)`,
    [cleanerId, prevDate, dateStr, nextDate, excludeBookingId, excludeBookingId]
  );

  const reqStartMs = reqStartDate.getTime();
  const reqEndMs = reqStartMs + effectiveDurationMins * 60 * 1000;
  const travelBufferMins = resolveTravelBufferMins(options);
  const bufferMs = travelBufferMins * 60 * 1000;

  for (const job of nearbyBookings) {
    let jobStartDate;
    try {
      jobStartDate = parseLondonDateTime(job.scheduled_date, job.scheduled_time);
    } catch {
      continue;
    }
    const jobStartMs = jobStartDate.getTime();
    const jobEndMs = jobStartMs + Number(job.estimated_duration_mins || 120) * 60 * 1000;

    if (reqStartMs < jobEndMs + bufferMs && reqEndMs + bufferMs > jobStartMs) {
      const directOverlap = reqStartMs < jobEndMs && reqEndMs > jobStartMs;
      return {
        available: false,
        reason: directOverlap
          ? `Cleaner already has booking ${job.reference_code} during this window.`
          : `Cleaner requires a ${travelBufferMins}-minute travel buffer around booking ${job.reference_code}.`
      };
    }
  }

  return { available: true };
}
