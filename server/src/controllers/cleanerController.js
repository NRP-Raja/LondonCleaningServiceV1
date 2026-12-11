import fs from 'node:fs';
import { withTransaction } from '../config/db.js';
import * as bookingModel from '../models/bookingModel.js';
import * as availabilityModel from '../models/availabilityModel.js';
import * as jobReportModel from '../models/jobReportModel.js';
import * as userModel from '../models/userModel.js';
import * as workflowService from '../services/workflowService.js';
import { signUploadUrl } from '../utils/uploadUrls.js';
import {
  AppError,
  asyncHandler,
  isValidDateString,
  isValidTimeString
} from '../middleware/validate.js';

const VALID_BUCKETS = ['active', 'upcoming', 'history', 'all'];
const VALID_NEXT_STATUSES = ['on_the_way', 'in_progress', 'completed'];
const VALID_REPORT_TYPES = ['completion', 'issue'];
const VALID_SEVERITIES = ['low', 'medium', 'high'];

function getTodayDateStr() {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function parsePositiveId(raw, label = 'ID') {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new AppError(400, 'INVALID_ID', `Invalid ${label}.`);
  }
  return id;
}

function cleanupUploadedFile(file) {
  if (file?.path) {
    try {
      fs.unlinkSync(file.path);
    } catch {
      // Ignore cleanup errors
    }
  }
}

function toOwnCleanerProfile(row, user) {
  if (!row) {
    return {
      id: user.id,
      full_name: user.full_name,
      email: user.email,
      phone: user.phone ?? null,
      role: user.role,
      employee_code: null,
      bio: '',
      skills: [],
      coverage_postcodes: [],
      employment_status: 'available',
      rating_avg: 5.0,
      completed_jobs_count: 0
    };
  }

  return {
    id: row.id,
    profile_id: row.profile_id,
    full_name: row.full_name,
    email: row.email,
    phone: row.phone ?? null,
    role: row.role,
    employee_code: row.employee_code,
    bio: row.bio ?? '',
    skills: Array.isArray(row.skills) ? row.skills : [],
    coverage_postcodes: Array.isArray(row.coverage_postcodes)
      ? row.coverage_postcodes
      : [],
    employment_status: row.employment_status,
    rating_avg: row.rating_avg,
    completed_jobs_count: row.completed_jobs_count
  };
}

function signReportPhotoUrl(report) {
  if (!report) return report;
  return {
    ...report,
    photo_url: report.photo_url ? signUploadUrl(report.photo_url) : null
  };
}

function toEnrichedCleanerJob(row, cleanerId) {
  if (!row) return null;
  const withReports = {
    ...row,
    own_reports: jobReportModel
      .listReportsByBooking(row.id, { cleanerId })
      .map(signReportPhotoUrl)
  };
  const view = bookingModel.toCleanerBookingView(withReports);
  if (Array.isArray(view.addons)) {
    view.addons = view.addons.map((addon) =>
      addon && typeof addon === 'object'
        ? {
            id: addon.id,
            slug: addon.slug,
            name: addon.name,
            extra_duration_mins: addon.extra_duration_mins ?? 0
          }
        : addon
    );
    view.addons_json = JSON.stringify(view.addons);
  }
  return view;
}

function getOwnedBookingOrThrow(bookingId, cleanerId) {
  const booking = bookingModel.findBookingById(bookingId);
  if (!booking) {
    throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  }
  if (booking.cleaner_id !== cleanerId) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'You are only permitted to access bookings assigned to you.'
    );
  }
  return booking;
}

export const verifyJobOwnership = asyncHandler(async (req, _res, next) => {
  const bookingId = parsePositiveId(req.params.id, 'booking ID');
  req.cleanerBooking = getOwnedBookingOrThrow(bookingId, req.user.id);
  next();
});

export const listJobs = asyncHandler(async (req, res) => {
  const rawBucket = req.query?.bucket;
  const bucket = rawBucket ? String(rawBucket).trim().toLowerCase() : 'all';

  if (!VALID_BUCKETS.includes(bucket)) {
    throw new AppError(
      400,
      'INVALID_BUCKET',
      'Query parameter "bucket" must be one of: active, upcoming, history, all.'
    );
  }

  const today = getTodayDateStr();
  const allRows = bookingModel.listBookings({ cleanerId: req.user.id });

  let filtered = allRows;
  if (bucket === 'active') {
    filtered = allRows.filter(
      (b) =>
        ['assigned', 'rescheduled', 'on_the_way', 'in_progress'].includes(
          b.status
        ) ||
        (b.scheduled_date === today && b.status !== 'cancelled')
    );
  } else if (bucket === 'upcoming') {
    filtered = allRows.filter(
      (b) =>
        ['assigned', 'rescheduled'].includes(b.status) &&
        b.scheduled_date > today
    );
  } else if (bucket === 'history') {
    filtered = allRows
      .filter((b) => b.status === 'completed')
      .sort((a, b) => {
        const dateCmp = String(b.scheduled_date).localeCompare(
          String(a.scheduled_date)
        );
        if (dateCmp !== 0) return dateCmp;
        const timeCmp = String(b.scheduled_time).localeCompare(
          String(a.scheduled_time)
        );
        if (timeCmp !== 0) return timeCmp;
        return b.id - a.id;
      });
  }

  const jobs = filtered.map((row) => toEnrichedCleanerJob(row, req.user.id));
  const profileRow = userModel.findCleanerWithProfile(req.user.id);
  const profile = toOwnCleanerProfile(profileRow, req.user);

  res.json({ jobs, profile });
});

export const getJobById = asyncHandler(async (req, res) => {
  const bookingId = parsePositiveId(req.params.id, 'booking ID');
  const booking = getOwnedBookingOrThrow(bookingId, req.user.id);
  res.json({ job: toEnrichedCleanerJob(booking, req.user.id) });
});

export const acknowledgeJob = asyncHandler(async (req, res) => {
  const bookingId = parsePositiveId(req.params.id, 'booking ID');
  const expectedVersion =
    req.body?.expected_version ?? req.body?.expectedVersion;

  const updated = await workflowService.acknowledgeJob({
    bookingId,
    cleanerUser: req.user,
    expectedVersion
  });

  res.json({ job: toEnrichedCleanerJob(updated, req.user.id) });
});

export const updateJobStatus = asyncHandler(async (req, res) => {
  const bookingId = parsePositiveId(req.params.id, 'booking ID');
  const nextStatus = String(
    req.body?.status ?? req.body?.nextStatus ?? ''
  ).trim();
  const expectedVersion =
    req.body?.expected_version ?? req.body?.expectedVersion;

  if (!VALID_NEXT_STATUSES.includes(nextStatus)) {
    throw new AppError(
      400,
      'INVALID_STATUS',
      'Status must be one of: on_the_way, in_progress, completed.'
    );
  }

  const updated = await workflowService.advanceJobStatus({
    bookingId,
    cleanerUser: req.user,
    nextStatus,
    expectedVersion
  });

  res.json({ job: toEnrichedCleanerJob(updated, req.user.id) });
});

export const submitJobReport = asyncHandler(async (req, res) => {
  const bookingId = parsePositiveId(req.params.id, 'booking ID');

  const reportType = String(
    req.body?.reportType ?? req.body?.report_type ?? 'completion'
  )
    .trim()
    .toLowerCase();
  const severity = String(req.body?.severity ?? 'low')
    .trim()
    .toLowerCase();
  const title = req.body?.title !== undefined ? String(req.body.title).trim() : '';
  const notes = req.body?.notes !== undefined ? String(req.body.notes).trim() : '';

  if (!VALID_REPORT_TYPES.includes(reportType)) {
    cleanupUploadedFile(req.file);
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Report type must be "completion" or "issue".'
    );
  }
  if (!VALID_SEVERITIES.includes(severity)) {
    cleanupUploadedFile(req.file);
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Severity must be "low", "medium", or "high".'
    );
  }
  if (!title) {
    cleanupUploadedFile(req.file);
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'A report title is required.'
    );
  }

  const photoUrl = req.file ? `/uploads/${req.file.filename}` : null;

  try {
    const report = await workflowService.submitJobReport({
      bookingId,
      cleanerUser: req.user,
      reportType,
      severity,
      title,
      notes,
      photoUrl
    });

    res.status(201).json({ report: signReportPhotoUrl(report) });
  } catch (err) {
    cleanupUploadedFile(req.file);
    throw err;
  }
});

export const getAvailability = asyncHandler(async (req, res) => {
  const slots = availabilityModel.listAvailabilityForCleaner(req.user.id);
  res.json({ slots });
});

function validateSlotWindow(startTime, endTime, contextLabel = 'availability slot') {
  if (!isValidTimeString(startTime) || !isValidTimeString(endTime)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Invalid start or end time in ${contextLabel} (expected HH:MM).`
    );
  }
  const startMins = availabilityModel.timeToMinutes(startTime);
  const endMins = availabilityModel.timeToMinutes(endTime);
  if (startMins === null || endMins === null || endMins <= startMins) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `End time must be after start time in ${contextLabel}.`
    );
  }
}

export const updateAvailability = asyncHandler(async (req, res) => {
  const body = req.body || {};

  const weeklyInput =
    body.weeklySlots ??
    body.weekly_slots ??
    (Array.isArray(body.slots) ? body.slots : undefined);

  const overrideInput =
    body.addOverride ??
    body.override ??
    (body.action === 'add_override'
      ? body
      : body.specific_date || body.specificDate
        ? body
        : undefined);

  const deleteSlotRaw =
    body.deleteSlotId ??
    body.delete_slot_id ??
    body.removeSlotId ??
    body.deleteOverrideId ??
    (body.action === 'delete_override' ? body.slotId ?? body.id : undefined);

  if (
    weeklyInput === undefined &&
    overrideInput === undefined &&
    deleteSlotRaw === undefined
  ) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Provide weeklySlots, an override object, or deleteSlotId to update availability.'
    );
  }

  let normalizedWeekly = null;
  if (weeklyInput !== undefined) {
    if (!Array.isArray(weeklyInput)) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'weeklySlots must be an array.'
      );
    }

    normalizedWeekly = weeklyInput.map((slot, index) => {
      const dayOfWeek = Number(slot?.day_of_week ?? slot?.dayOfWeek);
      if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          `Invalid day_of_week in weekly slot #${index + 1} (must be 0–6).`
        );
      }

      const startTime = String(
        slot?.start_time ?? slot?.startTime ?? '08:00'
      ).trim();
      const endTime = String(
        slot?.end_time ?? slot?.endTime ?? '18:00'
      ).trim();
      validateSlotWindow(startTime, endTime, `weekly slot #${index + 1}`);

      const isAvailable =
        slot?.is_available !== undefined
          ? Boolean(slot.is_available)
          : slot?.isAvailable !== undefined
            ? Boolean(slot.isAvailable)
            : true;

      return {
        day_of_week: dayOfWeek,
        start_time: startTime,
        end_time: endTime,
        is_available: isAvailable ? 1 : 0,
        notes: slot?.notes ? String(slot.notes).trim() : null
      };
    });
  }

  let normalizedOverride = null;
  if (overrideInput !== undefined) {
    const specificDate = String(
      overrideInput.specific_date ?? overrideInput.specificDate ?? ''
    ).trim();

    if (!isValidDateString(specificDate)) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'A valid override date (YYYY-MM-DD) is required.'
      );
    }

    const isAvailable =
      overrideInput.is_available !== undefined
        ? Boolean(overrideInput.is_available)
        : overrideInput.isAvailable !== undefined
          ? Boolean(overrideInput.isAvailable)
          : false;

    const startTime = String(
      overrideInput.start_time ?? overrideInput.startTime ?? '08:00'
    ).trim();
    const endTime = String(
      overrideInput.end_time ?? overrideInput.endTime ?? '18:00'
    ).trim();
    validateSlotWindow(startTime, endTime, 'date override');

    normalizedOverride = {
      specific_date: specificDate,
      start_time: startTime,
      end_time: endTime,
      is_available: isAvailable ? 1 : 0,
      notes: overrideInput.notes ? String(overrideInput.notes).trim() : null
    };
  }

  let deleteSlotId = null;
  if (deleteSlotRaw !== undefined && deleteSlotRaw !== null && deleteSlotRaw !== '') {
    deleteSlotId = parsePositiveId(deleteSlotRaw, 'availability slot ID');
  }

  const slots = withTransaction(() => {
    if (deleteSlotId !== null) {
      const existingSlots = availabilityModel.listAvailabilityForCleaner(
        req.user.id
      );
      const exists = existingSlots.some(
        (slot) => Number(slot.id) === deleteSlotId
      );
      if (!exists) {
        throw new AppError(
          404,
          'AVAILABILITY_SLOT_NOT_FOUND',
          'Availability slot not found.'
        );
      }
    }

    const conflicts =
      availabilityModel.findConflictingBookingsForAvailabilityChange({
        cleanerId: req.user.id,
        weeklySlots: normalizedWeekly,
        blockedOverride: normalizedOverride,
        deleteSlotId
      });

    if (conflicts.length > 0) {
      const refs = conflicts.map((c) => c.reference_code).join(', ');
      throw new AppError(
        409,
        'AVAILABILITY_CONFLICT',
        `Cannot update availability because it conflicts with active assigned booking(s): ${refs}.`,
        {
          conflicting_bookings: conflicts,
          booking_references: conflicts.map((c) => c.reference_code)
        }
      );
    }

    if (normalizedWeekly !== null) {
      availabilityModel.replaceWeeklyAvailability(
        req.user.id,
        normalizedWeekly
      );
    }

    if (normalizedOverride !== null) {
      availabilityModel.addAvailabilitySlot({
        cleanerId: req.user.id,
        dayOfWeek: null,
        specificDate: normalizedOverride.specific_date,
        startTime: normalizedOverride.start_time,
        endTime: normalizedOverride.end_time,
        isAvailable: normalizedOverride.is_available,
        notes: normalizedOverride.notes
      });
    }

    if (deleteSlotId !== null) {
      const result = availabilityModel.deleteAvailabilitySlot(
        deleteSlotId,
        req.user.id
      );
      if (result.changes === 0) {
        throw new AppError(
          404,
          'AVAILABILITY_SLOT_NOT_FOUND',
          'Availability slot not found.'
        );
      }
    }

    return availabilityModel.listAvailabilityForCleaner(req.user.id);
  });

  res.json({ slots });
});
