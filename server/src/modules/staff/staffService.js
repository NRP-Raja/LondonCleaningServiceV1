import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { withTransaction } from '../../config/db.js';
import * as userRepository from '../auth/userRepository.js';
import * as staffRepository from './staffRepository.js';
import * as bookingRepository from '../bookings/bookingRepository.js';
import * as bookingSerializers from '../bookings/bookingSerializers.js';
import * as availabilityRepository from '../scheduling/availabilityRepository.js';
import * as jobReportRepository from '../reporting/jobReportRepository.js';
import * as auditRepository from '../audit/auditRepository.js';
import * as assignmentService from '../assignments/assignmentService.js';
import * as reportingService from '../reporting/reportingService.js';
import { validatePasswordStrength } from '../../utils/passwordPolicy.js';
import { signUploadUrl } from '../../utils/uploadUrls.js';
import { formatLondonDate } from '../../utils/londonTime.js';
import {
  AppError,
  isValidDateString,
  isValidTimeString,
  isValidUkPostcode,
  normalizeUkPostcode
} from '../../middleware/validate.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VALID_BUCKETS = ['active', 'upcoming', 'history', 'all'];
const VALID_NEXT_STATUSES = ['on_the_way', 'in_progress', 'completed'];
const VALID_REPORT_TYPES = ['completion', 'issue'];
const VALID_SEVERITIES = ['low', 'medium', 'high'];
const VALID_EMPLOYMENT_STATUSES = ['available', 'on_job', 'off_duty', 'inactive'];

function getTodayDateStr() {
  return formatLondonDate();
}

function parseStringList(input) {
  if (Array.isArray(input)) {
    return input
      .map((item) => String(item || '').trim())
      .filter(Boolean);
  }
  if (typeof input === 'string') {
    return input
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function buildSafeUserAuditSnapshot(user) {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    role: user.role,
    full_name: user.full_name,
    phone: user.phone ?? null,
    default_address: user.default_address ?? null,
    default_postcode: user.default_postcode ?? null,
    is_active: Boolean(user.is_active)
  };
}

function buildSafeCleanerAuditSnapshot(cleaner) {
  if (!cleaner) return null;
  return {
    ...buildSafeUserAuditSnapshot(cleaner),
    employee_code: cleaner.employee_code ?? null,
    bio: cleaner.bio ?? '',
    skills: Array.isArray(cleaner.skills) ? cleaner.skills : [],
    coverage_postcodes: Array.isArray(cleaner.coverage_postcodes)
      ? cleaner.coverage_postcodes
      : [],
    hourly_rate_pence: cleaner.hourly_rate_pence ?? null,
    employment_status: cleaner.employment_status ?? null
  };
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
    own_reports: jobReportRepository
      .listReportsByBooking(row.id, { cleanerId })
      .map(signReportPhotoUrl)
  };
  const view = bookingSerializers.toCleanerBookingView(withReports);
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

function validateSlotWindow(startTime, endTime, contextLabel = 'availability slot') {
  if (!isValidTimeString(startTime) || !isValidTimeString(endTime)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Invalid start or end time in ${contextLabel} (expected HH:MM).`
    );
  }
  const startMins = availabilityRepository.timeToMinutes(startTime);
  const endMins = availabilityRepository.timeToMinutes(endTime);
  if (startMins === null || endMins === null || endMins <= startMins) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `End time must be after start time in ${contextLabel}.`
    );
  }
}

export function getOwnedBookingOrThrow(bookingId, cleanerId) {
  const booking = bookingRepository.findBookingById(bookingId);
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

export function listCleanerJobs({ cleanerUser, bucket = 'all' }) {
  const normalizedBucket = bucket ? String(bucket).trim().toLowerCase() : 'all';

  if (!VALID_BUCKETS.includes(normalizedBucket)) {
    throw new AppError(
      400,
      'INVALID_BUCKET',
      'Query parameter "bucket" must be one of: active, upcoming, history, all.'
    );
  }

  const today = getTodayDateStr();
  const allRows = bookingRepository.listBookings({ cleanerId: cleanerUser.id });

  let filtered = allRows;
  if (normalizedBucket === 'active') {
    filtered = allRows.filter(
      (b) =>
        ['assigned', 'rescheduled', 'on_the_way', 'in_progress'].includes(
          b.status
        ) ||
        (b.scheduled_date === today && b.status !== 'cancelled')
    );
  } else if (normalizedBucket === 'upcoming') {
    filtered = allRows.filter(
      (b) =>
        ['assigned', 'rescheduled'].includes(b.status) &&
        b.scheduled_date > today
    );
  } else if (normalizedBucket === 'history') {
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

  const jobs = filtered.map((row) => toEnrichedCleanerJob(row, cleanerUser.id));
  const profileRow = staffRepository.findCleanerWithProfile(cleanerUser.id);
  const profile = toOwnCleanerProfile(profileRow, cleanerUser);

  return { jobs, profile };
}

export function getCleanerJobDetail({ bookingId, cleanerId }) {
  const booking = getOwnedBookingOrThrow(bookingId, cleanerId);
  return toEnrichedCleanerJob(booking, cleanerId);
}

export function acknowledgeCleanerJob({ bookingId, cleanerUser, expectedVersion }) {
  const updated = assignmentService.acknowledgeJob({
    bookingId,
    cleanerUser,
    expectedVersion
  });
  return toEnrichedCleanerJob(updated, cleanerUser.id);
}

export function updateCleanerJobStatus({
  bookingId,
  cleanerUser,
  nextStatus,
  expectedVersion
}) {
  const cleanStatus = String(nextStatus ?? '').trim();
  if (!VALID_NEXT_STATUSES.includes(cleanStatus)) {
    throw new AppError(
      400,
      'INVALID_STATUS',
      'Status must be one of: on_the_way, in_progress, completed.'
    );
  }

  const updated = assignmentService.advanceJobStatus({
    bookingId,
    cleanerUser,
    nextStatus: cleanStatus,
    expectedVersion
  });

  return toEnrichedCleanerJob(updated, cleanerUser.id);
}

export function submitCleanerJobReport({
  bookingId,
  cleanerUser,
  reportType = 'completion',
  severity = 'low',
  title,
  notes = '',
  photoUrl = null
}) {
  const cleanType = String(reportType ?? 'completion').trim().toLowerCase();
  const cleanSeverity = String(severity ?? 'low').trim().toLowerCase();
  const cleanTitle = title !== undefined ? String(title).trim() : '';
  const cleanNotes = notes !== undefined ? String(notes).trim() : '';

  if (!VALID_REPORT_TYPES.includes(cleanType)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Report type must be "completion" or "issue".'
    );
  }
  if (!VALID_SEVERITIES.includes(cleanSeverity)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Severity must be "low", "medium", or "high".'
    );
  }
  if (!cleanTitle) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'A report title is required.'
    );
  }

  const report = reportingService.submitJobReport({
    bookingId,
    cleanerUser,
    reportType: cleanType,
    severity: cleanSeverity,
    title: cleanTitle,
    notes: cleanNotes,
    photoUrl
  });

  return signReportPhotoUrl(report);
}

export function getCleanerAvailability(cleanerId) {
  return availabilityRepository.listAvailabilityForCleaner(cleanerId);
}

export function updateOwnCleanerAvailability({
  cleanerId,
  body = {},
  parseSlotId
}) {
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
    deleteSlotId = parseSlotId(deleteSlotRaw, 'availability slot ID');
  }

  return withTransaction(() => {
    if (deleteSlotId !== null) {
      const existingSlots = availabilityRepository.listAvailabilityForCleaner(
        cleanerId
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
      availabilityRepository.findConflictingBookingsForAvailabilityChange({
        cleanerId,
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
      availabilityRepository.replaceWeeklyAvailability(
        cleanerId,
        normalizedWeekly
      );
    }

    if (normalizedOverride !== null) {
      availabilityRepository.addAvailabilitySlot({
        cleanerId,
        dayOfWeek: null,
        specificDate: normalizedOverride.specific_date,
        startTime: normalizedOverride.start_time,
        endTime: normalizedOverride.end_time,
        isAvailable: normalizedOverride.is_available,
        notes: normalizedOverride.notes
      });
    }

    if (deleteSlotId !== null) {
      const result = availabilityRepository.deleteAvailabilitySlot(
        deleteSlotId,
        cleanerId
      );
      if (result.changes === 0) {
        throw new AppError(
          404,
          'AVAILABILITY_SLOT_NOT_FOUND',
          'Availability slot not found.'
        );
      }
    }

    return availabilityRepository.listAvailabilityForCleaner(cleanerId);
  });
}

export function buildLiveCleanersList(allBookings, today = getTodayDateStr()) {
  const cleaners = staffRepository.listCleanersWithProfiles();
  return cleaners.map((c) => {
    const activeJobs = allBookings
      .filter(
        (b) =>
          b.cleaner_id === c.id &&
          (['on_the_way', 'in_progress'].includes(b.status) ||
            (b.scheduled_date === today &&
              !['completed', 'cancelled'].includes(b.status)))
      )
      .sort((a, b) => {
        const rank = (s) =>
          s === 'in_progress' ? 0 : s === 'on_the_way' ? 1 : 2;
        const diff = rank(a.status) - rank(b.status);
        if (diff !== 0) return diff;
        return String(a.scheduled_time).localeCompare(String(b.scheduled_time));
      })
      .map((j) => ({
        id: j.id,
        reference_code: j.reference_code,
        status: j.status,
        scheduled_date: j.scheduled_date,
        scheduled_time: j.scheduled_time,
        postcode: j.postcode,
        address_line1: j.address_line1,
        service_name: j.service_name,
        customer_name: j.customer_name
      }));

    const inFlightJob =
      activeJobs.find((j) => ['in_progress', 'on_the_way'].includes(j.status)) ||
      null;
    const currentJob = inFlightJob || activeJobs[0] || null;

    let liveStatus = c.employment_status;
    if (!c.is_active || c.employment_status === 'inactive') {
      liveStatus = 'inactive';
    } else if (inFlightJob) {
      liveStatus = 'on_job';
    } else if (c.employment_status === 'on_job' && activeJobs.length === 0) {
      liveStatus = 'available';
    }

    return {
      ...c,
      is_active: Boolean(c.is_active),
      live_status: liveStatus,
      active_jobs: activeJobs,
      current_job: currentJob,
      today_jobs_count: activeJobs.filter((j) => j.scheduled_date === today).length
    };
  });
}

export function getEnrichedCleanerById(cleanerId) {
  const cleaner = staffRepository.findCleanerWithProfile(cleanerId);
  if (!cleaner) return null;
  const today = getTodayDateStr();
  const activeBookings = bookingRepository
    .listBookings({ cleanerId })
    .filter((b) => !['completed', 'cancelled'].includes(b.status))
    .map(bookingSerializers.toManagerBookingView);

  const inFlight = activeBookings.find((b) =>
    ['on_the_way', 'in_progress'].includes(b.status)
  );
  let liveStatus = cleaner.employment_status;
  if (!cleaner.is_active || cleaner.employment_status === 'inactive') {
    liveStatus = 'inactive';
  } else if (inFlight) {
    liveStatus = 'on_job';
  }

  return {
    ...cleaner,
    is_active: Boolean(cleaner.is_active),
    live_status: liveStatus,
    active_jobs_count: activeBookings.length,
    today_jobs_count: activeBookings.filter((b) => b.scheduled_date === today).length,
    active_jobs: activeBookings,
    availability: availabilityRepository.listAvailabilityForCleaner(cleanerId)
  };
}

export function listAllCleanersEnriched() {
  const cleaners = staffRepository.listCleanersWithProfiles();
  const today = getTodayDateStr();
  const activeBookings = bookingRepository
    .listBookings({
      status: ['assigned', 'rescheduled', 'on_the_way', 'in_progress']
    })
    .map(bookingSerializers.toManagerBookingView);

  return cleaners.map((c) => {
    const jobs = activeBookings.filter((b) => b.cleaner_id === c.id);
    const inFlight = jobs.find((b) =>
      ['on_the_way', 'in_progress'].includes(b.status)
    );
    let liveStatus = c.employment_status;
    if (!c.is_active || c.employment_status === 'inactive') {
      liveStatus = 'inactive';
    } else if (inFlight) {
      liveStatus = 'on_job';
    }

    return {
      ...c,
      is_active: Boolean(c.is_active),
      live_status: liveStatus,
      active_jobs_count: jobs.length,
      today_jobs_count: jobs.filter((b) => b.scheduled_date === today).length,
      active_jobs: jobs,
      availability: availabilityRepository.listAvailabilityForCleaner(c.id)
    };
  });
}

export async function createCleanerAccount({ actorUser, body = {} }) {
  const rawEmail = body.email;
  const fullName = body.full_name ?? body.fullName;
  const phone = body.phone ?? null;
  const defaultAddress = body.default_address ?? body.defaultAddress ?? null;
  const rawPostcode = body.default_postcode ?? body.defaultPostcode ?? null;
  const providedPassword = body.password;

  if (!rawEmail || !EMAIL_REGEX.test(String(rawEmail).trim())) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A valid email address is required.');
  }
  if (!fullName || !String(fullName).trim()) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Cleaner full name is required.');
  }
  const hasProvidedPassword =
    providedPassword !== undefined &&
    providedPassword !== null &&
    String(providedPassword) !== '';
  if (hasProvidedPassword) {
    validatePasswordStrength(providedPassword, 'Password');
  }

  let normalizedPostcode = null;
  if (rawPostcode && String(rawPostcode).trim()) {
    if (!isValidUkPostcode(String(rawPostcode))) {
      throw new AppError(
        400,
        'INVALID_POSTCODE',
        'Please provide a valid UK postcode.'
      );
    }
    normalizedPostcode = normalizeUkPostcode(String(rawPostcode));
  }

  const email = String(rawEmail).trim().toLowerCase();
  if (userRepository.findByEmail(email)) {
    throw new AppError(
      409,
      'EMAIL_EXISTS',
      'An account with this email address already exists.'
    );
  }

  let employeeCode = String(body.employee_code ?? body.employeeCode ?? '')
    .trim()
    .toUpperCase();

  if (!employeeCode) {
    const nextNum = staffRepository.countCleanerProfiles() + 1;
    employeeCode = `TMC-CLN-${String(nextNum).padStart(2, '0')}`;
    while (staffRepository.findCleanerProfileByEmployeeCode(employeeCode)) {
      employeeCode = `TMC-CLN-${crypto.randomInt(100, 999)}`;
    }
  } else {
    const codeExists = staffRepository.findCleanerProfileByEmployeeCode(employeeCode);
    if (codeExists) {
      throw new AppError(
        409,
        'EMPLOYEE_CODE_EXISTS',
        `Employee code ${employeeCode} is already assigned.`
      );
    }
  }

  const employmentStatus = String(
    body.employment_status ?? body.employmentStatus ?? 'available'
  ).trim();
  if (!VALID_EMPLOYMENT_STATUSES.includes(employmentStatus)) {
    throw new AppError(
      400,
      'INVALID_STATUS',
      `Employment status must be one of: ${VALID_EMPLOYMENT_STATUSES.join(', ')}.`
    );
  }

  const rawRatePence = body.hourly_rate_pence ?? body.hourlyRatePence;
  const rawRateGbp = body.hourly_rate_gbp ?? body.hourlyRateGbp;
  let hourlyRatePence = 1800;
  if (rawRatePence !== undefined && rawRatePence !== null && rawRatePence !== '') {
    hourlyRatePence = Math.round(Number(rawRatePence));
  } else if (rawRateGbp !== undefined && rawRateGbp !== null && rawRateGbp !== '') {
    hourlyRatePence = Math.round(Number(rawRateGbp) * 100);
  }
  if (!Number.isFinite(hourlyRatePence) || hourlyRatePence < 0) {
    throw new AppError(400, 'INVALID_RATE', 'Hourly rate must be non-negative.');
  }

  const skills = parseStringList(body.skills);
  const coveragePostcodes = parseStringList(
    body.coverage_postcodes ?? body.coveragePostcodes
  ).map((z) => z.toUpperCase());

  const bio = body.bio ? String(body.bio).trim() : '';

  const generatedTemp = !hasProvidedPassword
    ? `Tmc${crypto.randomBytes(8).toString('hex')}!`
    : null;
  const passwordHash = await bcrypt.hash(
    generatedTemp || providedPassword,
    10
  );

  const rawSlots =
    body.availabilitySlots ?? body.availability_slots ?? body.weeklySlots;
  const defaultSlots = [1, 2, 3, 4, 5, 6].map((day) => ({
    day_of_week: day,
    start_time: '08:00',
    end_time: '18:00',
    is_available: 1,
    notes: 'Standard London shift'
  }));

  let slotsToSave = defaultSlots;
  if (rawSlots !== undefined && rawSlots !== null) {
    if (!Array.isArray(rawSlots)) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'availabilitySlots must be an array of weekly slot objects.'
      );
    }
    if (rawSlots.length > 0) {
      slotsToSave = rawSlots.map((slot, index) => {
        if (!slot || typeof slot !== 'object' || Array.isArray(slot)) {
          throw new AppError(
            400,
            'VALIDATION_ERROR',
            `Availability slot #${index + 1} must be an object.`
          );
        }
        const rawDay = slot.day_of_week ?? slot.dayOfWeek;
        const dayOfWeek =
          rawDay === undefined ||
          rawDay === null ||
          rawDay === '' ||
          typeof rawDay === 'boolean'
            ? Number.NaN
            : Number(rawDay);
        if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
          throw new AppError(
            400,
            'VALIDATION_ERROR',
            `Invalid day_of_week in availability slot #${index + 1} (must be integer 0-6).`
          );
        }
        const startTime = String(
          slot.start_time ?? slot.startTime ?? ''
        ).trim();
        const endTime = String(slot.end_time ?? slot.endTime ?? '').trim();
        if (!isValidTimeString(startTime) || !isValidTimeString(endTime)) {
          throw new AppError(
            400,
            'VALIDATION_ERROR',
            `Availability slot #${index + 1} requires valid HH:MM start_time and end_time.`
          );
        }
        if (
          availabilityRepository.timeToMinutes(startTime) >=
          availabilityRepository.timeToMinutes(endTime)
        ) {
          throw new AppError(
            400,
            'VALIDATION_ERROR',
            `Availability slot #${index + 1} start_time must be earlier than end_time.`
          );
        }
        const isAvailable =
          slot.is_available !== undefined
            ? Boolean(slot.is_available)
            : slot.isAvailable !== undefined
              ? Boolean(slot.isAvailable)
              : true;

        return {
          day_of_week: dayOfWeek,
          start_time: startTime,
          end_time: endTime,
          is_available: isAvailable ? 1 : 0,
          notes: slot.notes ? String(slot.notes).trim() : null
        };
      });
    }
  }

  const created = withTransaction(() => {
    const result = staffRepository.createCleanerWithProfile({
      user: {
        email,
        passwordHash,
        fullName: String(fullName).trim(),
        phone: phone ? String(phone).trim() : null,
        defaultAddress: defaultAddress ? String(defaultAddress).trim() : null,
        defaultPostcode: normalizedPostcode,
        isActive: body.is_active !== undefined ? Boolean(body.is_active) : true
      },
      profile: {
        employeeCode,
        bio,
        skills,
        coveragePostcodes,
        hourlyRatePence,
        employmentStatus
      }
    });

    availabilityRepository.replaceWeeklyAvailability(result.id, slotsToSave);

    const createdCleaner = staffRepository.findCleanerWithProfile(result.id);
    auditRepository.recordAuditLog({
      actorUserId: actorUser.id,
      actorRole: 'manager',
      action: 'manager.cleaner_created',
      targetType: 'cleaner',
      targetId: result.id,
      afterState: buildSafeCleanerAuditSnapshot(createdCleaner),
      metadata: {
        employee_code: employeeCode,
        generated_temporary_password: Boolean(generatedTemp)
      }
    });

    return result;
  });

  return {
    cleaner: getEnrichedCleanerById(created.id),
    ...(generatedTemp ? { temporaryPassword: generatedTemp } : {})
  };
}

export async function updateCleanerAccount({ cleanerId, actorUser, body = {} }) {
  const existing = staffRepository.findCleanerWithProfile(cleanerId);
  if (!existing) {
    throw new AppError(404, 'CLEANER_NOT_FOUND', 'Cleaner account not found.');
  }

  const userUpdates = {};
  const profileUpdates = {};

  const rawName = body.full_name ?? body.fullName;
  if (rawName !== undefined) {
    if (!String(rawName).trim()) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Cleaner name cannot be empty.');
    }
    userUpdates.full_name = String(rawName).trim();
  }

  if (body.phone !== undefined) {
    userUpdates.phone = body.phone ? String(body.phone).trim() : null;
  }

  const rawAddress = body.default_address ?? body.defaultAddress;
  if (rawAddress !== undefined) {
    userUpdates.default_address = rawAddress ? String(rawAddress).trim() : null;
  }

  const rawPostcode = body.default_postcode ?? body.defaultPostcode;
  if (rawPostcode !== undefined) {
    if (rawPostcode && String(rawPostcode).trim()) {
      if (!isValidUkPostcode(String(rawPostcode))) {
        throw new AppError(
          400,
          'INVALID_POSTCODE',
          'Please provide a valid UK postcode.'
        );
      }
      userUpdates.default_postcode = normalizeUkPostcode(String(rawPostcode));
    } else {
      userUpdates.default_postcode = null;
    }
  }

  const rawActive = body.is_active ?? body.isActive;
  if (rawActive !== undefined) {
    userUpdates.is_active = Boolean(rawActive);
  }

  let passwordChanged = false;
  if (body.password !== undefined && body.password !== null && body.password !== '') {
    validatePasswordStrength(body.password, 'Password');
    userUpdates.password_hash = await bcrypt.hash(body.password, 10);
    passwordChanged = true;
  }

  let nextEmail = null;
  if (body.email !== undefined) {
    const cleanEmail = String(body.email).trim().toLowerCase();
    if (!EMAIL_REGEX.test(cleanEmail)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Valid email address required.');
    }
    if (cleanEmail !== existing.email.toLowerCase()) {
      const conflict = userRepository.findByEmail(cleanEmail);
      if (conflict && conflict.id !== cleanerId) {
        throw new AppError(
          409,
          'EMAIL_EXISTS',
          'Another user already uses this email address.'
        );
      }
      nextEmail = cleanEmail;
    }
  }

  let nextEmployeeCode = null;
  const rawEmpCode = body.employee_code ?? body.employeeCode;
  if (rawEmpCode !== undefined) {
    const cleanCode = String(rawEmpCode).trim().toUpperCase();
    if (!cleanCode) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Employee code cannot be empty.');
    }
    if (cleanCode !== existing.employee_code) {
      const codeConflict = staffRepository.findCleanerProfileByEmployeeCode(cleanCode);
      if (codeConflict && codeConflict.user_id !== cleanerId) {
        throw new AppError(
          409,
          'EMPLOYEE_CODE_EXISTS',
          `Employee code ${cleanCode} is already in use.`
        );
      }
      nextEmployeeCode = cleanCode;
    }
  }

  if (body.bio !== undefined) {
    profileUpdates.bio = String(body.bio ?? '').trim();
  }

  if (body.skills !== undefined) {
    profileUpdates.skills = parseStringList(body.skills);
  }

  const rawCoverage = body.coverage_postcodes ?? body.coveragePostcodes;
  if (rawCoverage !== undefined) {
    profileUpdates.coverage_postcodes = parseStringList(rawCoverage).map((z) =>
      z.toUpperCase()
    );
  }

  const rawRatePence = body.hourly_rate_pence ?? body.hourlyRatePence;
  const rawRateGbp = body.hourly_rate_gbp ?? body.hourlyRateGbp;
  if (rawRatePence !== undefined && rawRatePence !== null && rawRatePence !== '') {
    const rate = Math.round(Number(rawRatePence));
    if (!Number.isFinite(rate) || rate < 0) {
      throw new AppError(400, 'INVALID_RATE', 'Hourly rate must be non-negative.');
    }
    profileUpdates.hourly_rate_pence = rate;
  } else if (rawRateGbp !== undefined && rawRateGbp !== null && rawRateGbp !== '') {
    const rate = Math.round(Number(rawRateGbp) * 100);
    if (!Number.isFinite(rate) || rate < 0) {
      throw new AppError(400, 'INVALID_RATE', 'Hourly rate must be non-negative.');
    }
    profileUpdates.hourly_rate_pence = rate;
  }

  const rawEmpStatus = body.employment_status ?? body.employmentStatus;
  if (rawEmpStatus !== undefined) {
    const status = String(rawEmpStatus).trim();
    if (!VALID_EMPLOYMENT_STATUSES.includes(status)) {
      throw new AppError(
        400,
        'INVALID_STATUS',
        `Employment status must be one of: ${VALID_EMPLOYMENT_STATUSES.join(', ')}.`
      );
    }
    profileUpdates.employment_status = status;
  }

  const shouldRevokeSessions =
    passwordChanged || userUpdates.is_active === false;
  const beforeState = buildSafeCleanerAuditSnapshot(existing);

  withTransaction(() => {
    userRepository.updateUser(cleanerId, userUpdates);
    staffRepository.updateCleanerProfile(cleanerId, profileUpdates);
    if (nextEmail) {
      userRepository.updateUserEmail(cleanerId, nextEmail);
    }
    if (nextEmployeeCode) {
      staffRepository.updateCleanerEmployeeCode(cleanerId, nextEmployeeCode);
    }
    if (shouldRevokeSessions) {
      userRepository.bumpTokenVersion(cleanerId);
    }
    const updatedCleaner = staffRepository.findCleanerWithProfile(cleanerId);
    auditRepository.recordAuditLog({
      actorUserId: actorUser.id,
      actorRole: 'manager',
      action: 'manager.cleaner_updated',
      targetType: 'cleaner',
      targetId: cleanerId,
      beforeState,
      afterState: buildSafeCleanerAuditSnapshot(updatedCleaner),
      metadata: {
        password_changed: passwordChanged,
        sessions_revoked: shouldRevokeSessions
      }
    });
  });

  return getEnrichedCleanerById(cleanerId);
}

export function updateCleanerAvailabilityAsManager({
  cleanerId,
  actorUser,
  body = {},
  parseSlotId
}) {
  const action = body.action;
  const force = Boolean(body.force);
  const overrideReason =
    body.override_reason ?? body.overrideReason ?? body.reason ?? null;

  let normalizedOverride = null;
  let deleteSlotId = null;
  let normalizedSlots = null;

  if (action === 'add_override') {
    const specificDate = body.specific_date ?? body.specificDate ?? null;
    const startTime = body.start_time ?? body.startTime ?? '08:00';
    const endTime = body.end_time ?? body.endTime ?? '18:00';
    const isAvailable =
      body.is_available !== undefined
        ? Boolean(body.is_available)
        : body.isAvailable !== undefined
          ? Boolean(body.isAvailable)
          : false;
    const notes = body.notes ? String(body.notes).trim() : null;

    if (!specificDate || !isValidDateString(specificDate)) {
      throw new AppError(
        400,
        'INVALID_DATE',
        'Override specific_date must be a valid YYYY-MM-DD date.'
      );
    }
    if (!isValidTimeString(startTime) || !isValidTimeString(endTime)) {
      throw new AppError(
        400,
        'INVALID_TIME',
        'Start and end times must be in HH:MM format.'
      );
    }
    if (
      availabilityRepository.timeToMinutes(startTime) >=
      availabilityRepository.timeToMinutes(endTime)
    ) {
      throw new AppError(
        400,
        'INVALID_TIME_WINDOW',
        'Start time must be earlier than end time.'
      );
    }

    normalizedOverride = {
      specific_date: specificDate,
      start_time: startTime,
      end_time: endTime,
      is_available: isAvailable ? 1 : 0,
      notes
    };
  } else if (action === 'delete_slot') {
    deleteSlotId = parseSlotId(body.slotId ?? body.id, 'Availability slot');
  } else {
    const rawSlots = body.slots ?? body.weeklySlots ?? body.weekly_slots;
    if (!Array.isArray(rawSlots)) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Provide a slots array of weekly availability windows.'
      );
    }

    normalizedSlots = rawSlots.map((slot) => {
      const dayOfWeek = Number(slot.day_of_week ?? slot.dayOfWeek);
      const startTime = String(slot.start_time ?? slot.startTime ?? '').trim();
      const endTime = String(slot.end_time ?? slot.endTime ?? '').trim();
      const isAvailable =
        slot.is_available !== undefined
          ? Boolean(slot.is_available)
          : slot.isAvailable !== undefined
            ? Boolean(slot.isAvailable)
            : true;

      if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
        throw new AppError(
          400,
          'INVALID_DAY',
          'Each weekly slot requires day_of_week between 0 (Sun) and 6 (Sat).'
        );
      }
      if (!isValidTimeString(startTime) || !isValidTimeString(endTime)) {
        throw new AppError(
          400,
          'INVALID_TIME',
          'Each slot requires valid HH:MM start_time and end_time.'
        );
      }
      if (
        availabilityRepository.timeToMinutes(startTime) >=
        availabilityRepository.timeToMinutes(endTime)
      ) {
        throw new AppError(
          400,
          'INVALID_TIME_WINDOW',
          'Slot start_time must be earlier than end_time.'
        );
      }

      return {
        day_of_week: dayOfWeek,
        start_time: startTime,
        end_time: endTime,
        is_available: isAvailable ? 1 : 0,
        notes: slot.notes ? String(slot.notes).trim() : null
      };
    });
  }

  return withTransaction(() => {
    const cleaner = staffRepository.findCleanerWithProfile(cleanerId);
    if (!cleaner) {
      throw new AppError(404, 'CLEANER_NOT_FOUND', 'Cleaner account not found.');
    }

    const conflicts =
      availabilityRepository.findConflictingBookingsForAvailabilityChange({
        cleanerId,
        weeklySlots: normalizedSlots,
        blockedOverride: normalizedOverride,
        deleteSlotId
      });

    if (conflicts.length > 0 && !force) {
      const refs = conflicts.map((c) => c.reference_code).join(', ');
      throw new AppError(
        409,
        'AVAILABILITY_CONFLICT',
        `Availability update conflicts with active assigned booking(s): ${refs}.`,
        {
          conflicting_bookings: conflicts,
          booking_references: conflicts.map((c) => c.reference_code)
        }
      );
    }

    const beforeSlots = availabilityRepository.listAvailabilityForCleaner(cleanerId);

    if (action === 'add_override') {
      availabilityRepository.addAvailabilitySlot({
        cleanerId,
        dayOfWeek: null,
        specificDate: normalizedOverride.specific_date,
        startTime: normalizedOverride.start_time,
        endTime: normalizedOverride.end_time,
        isAvailable: normalizedOverride.is_available,
        notes: normalizedOverride.notes
      });
    } else if (action === 'delete_slot') {
      availabilityRepository.deleteAvailabilitySlot(deleteSlotId, cleanerId);
    } else {
      availabilityRepository.replaceWeeklyAvailability(cleanerId, normalizedSlots);
    }

    const afterSlots = availabilityRepository.listAvailabilityForCleaner(cleanerId);

    if (conflicts.length > 0 && force) {
      auditRepository.recordAuditLog({
        actorUserId: actorUser.id,
        actorRole: 'manager',
        action: 'cleaner.availability_forced',
        targetType: 'cleaner',
        targetId: cleanerId,
        beforeState: beforeSlots,
        afterState: afterSlots,
        reason: overrideReason ? String(overrideReason).trim() : null,
        metadata: {
          cleaner_id: cleanerId,
          change_action: action || 'replace_weekly',
          force: true,
          conflicting_bookings: conflicts
        }
      });
    }

    auditRepository.recordAuditLog({
      actorUserId: actorUser.id,
      actorRole: 'manager',
      action: 'manager.cleaner_availability_updated',
      targetType: 'cleaner',
      targetId: cleanerId,
      beforeState: beforeSlots,
      afterState: afterSlots,
      reason: overrideReason ? String(overrideReason).trim() : null,
      metadata: {
        cleaner_id: cleanerId,
        change_action: action || 'replace_weekly',
        force: Boolean(force),
        conflict_count: conflicts.length
      }
    });

    return afterSlots;
  });
}
