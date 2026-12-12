import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { queryAll, queryGet, execute, withTransaction } from '../config/db.js';
import * as userModel from '../models/userModel.js';
import * as serviceModel from '../models/serviceModel.js';
import * as bookingModel from '../models/bookingModel.js';
import * as availabilityModel from '../models/availabilityModel.js';
import * as paymentModel from '../models/paymentModel.js';
import * as jobReportModel from '../models/jobReportModel.js';
import * as idempotencyModel from '../models/idempotencyModel.js';
import * as assignmentModel from '../models/assignmentModel.js';
import * as auditModel from '../models/auditModel.js';
import * as paymentService from '../services/paymentService.js';
import * as exportService from '../services/exportService.js';
import * as workflowService from '../services/workflowService.js';
import * as notificationService from '../services/notificationService.js';
import { validatePasswordStrength } from '../utils/passwordPolicy.js';
import { signUploadUrl } from '../utils/uploadUrls.js';
import { formatLondonDate, parseLondonDateTime } from '../utils/londonTime.js';
import {
  AppError,
  asyncHandler,
  extractOutwardCode,
  isValidDateString,
  isValidTimeString,
  isValidUkPostcode,
  normalizeUkPostcode
} from '../middleware/validate.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VALID_EMPLOYMENT_STATUSES = ['available', 'on_job', 'off_duty', 'inactive'];
const VALID_REPORT_STATUSES = ['open', 'reviewed', 'resolved'];

function signReportPhotoUrl(report) {
  if (!report) return report;
  return {
    ...report,
    photo_url: report.photo_url ? signUploadUrl(report.photo_url) : null
  };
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

function extractIdempotencyKey(req) {
  const primary = req.get('Idempotency-Key');
  if (primary !== undefined) return primary;
  const secondary = req.get('X-Idempotency-Key');
  if (secondary !== undefined) return secondary;
  return null;
}

function parseId(raw, label = 'Resource') {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new AppError(400, 'INVALID_ID', `${label} ID must be a positive integer.`);
  }
  return num;
}

function getTodayIsoDate() {
  return formatLondonDate();
}

function formatUtcDate(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function computeDateRange(viewRaw = 'all', anchorRaw = null) {
  const view = String(viewRaw || 'all').trim().toLowerCase();
  if (!['day', 'week', 'month', 'all'].includes(view)) {
    throw new AppError(
      400,
      'INVALID_VIEW',
      'View must be one of day, week, month, or all.'
    );
  }

  const anchorDate = anchorRaw ? String(anchorRaw).trim() : getTodayIsoDate();
  if (anchorRaw && !isValidDateString(anchorDate)) {
    throw new AppError(
      400,
      'INVALID_DATE',
      'anchorDate must be formatted as YYYY-MM-DD.'
    );
  }

  if (view === 'all') {
    return { view, anchorDate, dateFrom: null, dateTo: null };
  }

  const [y, m, d] = anchorDate.split('-').map(Number);

  if (view === 'day') {
    return { view, anchorDate, dateFrom: anchorDate, dateTo: anchorDate };
  }

  if (view === 'week') {
    const anchorUtc = new Date(Date.UTC(y, m - 1, d));
    const dayOfWeek = anchorUtc.getUTCDay(); // 0 = Sun, 1 = Mon ... 6 = Sat
    const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const monday = new Date(Date.UTC(y, m - 1, d + mondayOffset));
    const sunday = new Date(Date.UTC(y, m - 1, d + mondayOffset + 6));
    return {
      view,
      anchorDate,
      dateFrom: formatUtcDate(monday),
      dateTo: formatUtcDate(sunday)
    };
  }

  // month
  const lastDayOfMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return {
    view,
    anchorDate,
    dateFrom: `${y}-${mm}-01`,
    dateTo: `${y}-${mm}-${String(lastDayOfMonth).padStart(2, '0')}`
  };
}

function doesCleanerCoverPostcode(coveragePostcodes = [], bookingPostcode = '') {
  const outward = extractOutwardCode(bookingPostcode);
  if (!outward || !Array.isArray(coveragePostcodes)) return false;

  return coveragePostcodes.some((rawZone) => {
    const zone = String(rawZone || '').trim().toUpperCase();
    if (!zone) return false;
    if (outward === zone) return true;
    if (outward.startsWith(zone)) {
      const nextChar = outward.slice(zone.length, zone.length + 1);
      return /^[A-Z]$/.test(nextChar);
    }
    return false;
  });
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

function computeFinancialData(filters = {}) {
  const conditions = [];
  const params = [];

  if (filters.status) {
    conditions.push('p.status = ?');
    params.push(String(filters.status).trim());
  }
  if (filters.dateFrom) {
    conditions.push('date(p.created_at) >= ?');
    params.push(filters.dateFrom);
  }
  if (filters.dateTo) {
    conditions.push('date(p.created_at) <= ?');
    params.push(filters.dateTo);
  }
  if (filters.search) {
    const q = `%${String(filters.search).trim()}%`;
    conditions.push(
      `(upper(b.reference_code) LIKE upper(?)
        OR lower(p.provider_payment_id) LIKE lower(?)
        OR lower(COALESCE(cu.full_name, b.guest_name, '')) LIKE lower(?)
        OR lower(COALESCE(cu.email, b.guest_email, '')) LIKE lower(?)
        OR lower(s.name) LIKE lower(?))`
    );
    params.push(q, q, q, q, q);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const payments = queryAll(
    `SELECT
      p.*,
      b.reference_code,
      b.scheduled_date,
      b.scheduled_time,
      b.status AS booking_status,
      b.postcode,
      s.name AS service_name,
      COALESCE(cu.full_name, b.guest_name, 'Guest') AS customer_name,
      COALESCE(cu.email, b.guest_email) AS customer_email
     FROM payments p
     JOIN bookings b ON b.id = p.booking_id
     JOIN services s ON s.id = b.service_id
     LEFT JOIN users cu ON cu.id = b.customer_id
     ${where}
     ORDER BY p.created_at DESC, p.id DESC`,
    params
  );

  let grossRevenuePence = 0;
  let totalRefundedPence = 0;
  let paymentCount = 0;
  let refundCount = 0;

  for (const p of payments) {
    if (['succeeded', 'partially_refunded', 'refunded'].includes(p.status)) {
      grossRevenuePence += Number(p.amount_pence || 0);
      paymentCount += 1;
    }
    const refunded = Number(p.refunded_amount_pence || 0);
    if (refunded > 0) {
      totalRefundedPence += refunded;
      refundCount += 1;
    }
  }

  return {
    summary: {
      grossRevenuePence,
      totalRefundedPence,
      netRevenuePence: grossRevenuePence - totalRefundedPence,
      paymentCount,
      refundCount
    },
    payments
  };
}

function buildFilteredBookingsResult(query = {}) {
  const { view, anchorDate, dateFrom: computedFrom, dateTo: computedTo } =
    computeDateRange(query.view, query.anchorDate);

  const dateFrom =
    view === 'all' && query.dateFrom && isValidDateString(query.dateFrom)
      ? query.dateFrom
      : computedFrom;
  const dateTo =
    view === 'all' && query.dateTo && isValidDateString(query.dateTo)
      ? query.dateTo
      : computedTo;

  const filters = {};
  if (dateFrom) filters.dateFrom = dateFrom;
  if (dateTo) filters.dateTo = dateTo;

  if (query.status && query.status !== 'all') {
    filters.status = String(query.status).trim();
  }

  if (query.unassignedOnly === 'true' || query.cleanerId === 'unassigned') {
    filters.unassignedOnly = true;
    if (!filters.status) {
      filters.status = ['pending', 'confirmed', 'rescheduled'];
    }
  } else if (
    query.cleanerId !== undefined &&
    query.cleanerId !== '' &&
    query.cleanerId !== 'all'
  ) {
    filters.cleanerId = parseId(query.cleanerId, 'Cleaner');
  }

  if (query.search && String(query.search).trim()) {
    filters.search = String(query.search).trim();
  }
  if (query.postcode && String(query.postcode).trim()) {
    filters.postcode = String(query.postcode).trim();
  }

  const rows = bookingModel.listBookings(filters);
  const bookings = rows.map(bookingModel.toManagerBookingView);

  const byStatus = {};
  let unassigned = 0;
  let totalRevenuePence = 0;

  for (const b of bookings) {
    byStatus[b.status] = (byStatus[b.status] || 0) + 1;
    if (!b.cleaner_id && !['cancelled', 'completed'].includes(b.status)) {
      unassigned += 1;
    }
    if (b.status !== 'cancelled') {
      totalRevenuePence += Number(b.total_price_pence || 0);
    }
  }

  return {
    bookings,
    range: {
      view,
      anchorDate,
      dateFrom,
      dateTo
    },
    summary: {
      total: bookings.length,
      unassigned,
      totalRevenuePence,
      byStatus
    }
  };
}

function buildLiveCleanersList(allBookings, today) {
  const cleaners = userModel.listCleanersWithProfiles();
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

function getCustomerRowById(id) {
  const row = queryGet(
    `SELECT
      u.id, u.email, u.role, u.full_name, u.phone, u.default_address, u.default_postcode,
      u.is_active, u.created_at, u.updated_at,
      COALESCE(bs.booking_count, 0) AS booking_count,
      COALESCE(bs.completed_count, 0) AS completed_count,
      COALESCE(bs.lifetime_spend_pence, 0) AS lifetime_spend_pence,
      bs.last_booking_date
     FROM users u
     LEFT JOIN (
       SELECT
         b.customer_id,
         COUNT(DISTINCT b.id) AS booking_count,
         SUM(CASE WHEN b.status = 'completed' THEN 1 ELSE 0 END) AS completed_count,
         COALESCE(
           SUM(
             CASE
               WHEN p.status IN ('succeeded', 'partially_refunded', 'refunded')
               THEN COALESCE(p.amount_pence, 0) - COALESCE(p.refunded_amount_pence, 0)
               ELSE 0
             END
           ),
           0
         ) AS lifetime_spend_pence,
         MAX(b.scheduled_date) AS last_booking_date
       FROM bookings b
       LEFT JOIN payments p ON p.id = (
         SELECT p2.id FROM payments p2 WHERE p2.booking_id = b.id ORDER BY p2.id DESC LIMIT 1
       )
       WHERE b.customer_id IS NOT NULL
       GROUP BY b.customer_id
     ) bs ON bs.customer_id = u.id
     WHERE u.id = ? AND u.role = 'customer'`,
    [id]
  );
  return row ? { ...row, is_active: Boolean(row.is_active) } : null;
}

function getEnrichedCleanerById(cleanerId) {
  const cleaner = userModel.findCleanerWithProfile(cleanerId);
  if (!cleaner) return null;
  const today = getTodayIsoDate();
  const activeBookings = bookingModel
    .listBookings({ cleanerId })
    .filter((b) => !['completed', 'cancelled'].includes(b.status))
    .map(bookingModel.toManagerBookingView);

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
    availability: availabilityModel.listAvailabilityForCleaner(cleanerId)
  };
}

export const getOverview = asyncHandler(async (_req, res) => {
  const today = getTodayIsoDate();
  const allBookings = bookingModel
    .listBookings()
    .map(bookingModel.toManagerBookingView);

  const unassignedCount = allBookings.filter(
    (b) =>
      !b.cleaner_id && ['pending', 'confirmed', 'rescheduled'].includes(b.status)
  ).length;

  const activeUpcomingCount = allBookings.filter((b) =>
    [
      'pending',
      'confirmed',
      'assigned',
      'on_the_way',
      'in_progress',
      'rescheduled'
    ].includes(b.status)
  ).length;

  const activeTodayCount = allBookings.filter(
    (b) =>
      (b.scheduled_date === today && b.status !== 'cancelled') ||
      ['on_the_way', 'in_progress'].includes(b.status)
  ).length;

  const completedCount = allBookings.filter((b) => b.status === 'completed').length;
  const cancelledCount = allBookings.filter((b) => b.status === 'cancelled').length;

  const openIssueRow = queryGet(
    "SELECT COUNT(*) AS count FROM job_reports WHERE status = 'open' AND report_type = 'issue'"
  );
  const openAllRow = queryGet(
    "SELECT COUNT(*) AS count FROM job_reports WHERE status = 'open'"
  );

  const { summary: financials } = computeFinancialData();
  const liveCleaners = buildLiveCleanersList(allBookings, today);

  const liveCleanersActiveCount = liveCleaners.filter(
    (c) => c.is_active && !['inactive', 'off_duty'].includes(c.live_status)
  ).length;
  const onJobCleanersCount = liveCleaners.filter(
    (c) => c.live_status === 'on_job'
  ).length;

  res.json({
    today,
    kpis: {
      totalBookings: allBookings.length,
      activeUpcomingCount,
      unassignedCount,
      activeTodayCount,
      completedCount,
      cancelledCount,
      openIssueReportsCount: Number(openIssueRow?.count || 0),
      openReportsCount: Number(openAllRow?.count || 0),
      liveCleanersActiveCount,
      onJobCleanersCount
    },
    financials,
    liveCleaners
  });
});

export const listBookings = asyncHandler(async (req, res) => {
  const result = buildFilteredBookingsResult(req.query);
  res.json(result);
});

export const getBookingDetail = asyncHandler(async (req, res) => {
  const bookingId = parseId(req.params.id, 'Booking');
  const row = bookingModel.findBookingById(bookingId);
  if (!row) {
    throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  }

  const booking = bookingModel.toManagerBookingView(row);
  const events = bookingModel.listBookingEvents(bookingId);
  const reports = jobReportModel.listReports({ bookingId }).map(signReportPhotoUrl);
  const refunds = paymentModel.listRefundsForBooking(bookingId);
  const assignments = assignmentModel.listAssignmentsForBooking(bookingId);

  const cleaners = userModel.listCleanersWithProfiles();
  const candidateCleaners = cleaners
    .map((c) => {
      const check = availabilityModel.isCleanerAvailable(
        c.id,
        row.scheduled_date,
        row.scheduled_time,
        row.estimated_duration_mins,
        row.id
      );
      const coversPostcode = doesCleanerCoverPostcode(
        c.coverage_postcodes,
        row.postcode
      );

      return {
        id: c.id,
        full_name: c.full_name,
        email: c.email,
        phone: c.phone,
        employee_code: c.employee_code,
        employment_status: c.employment_status,
        rating_avg: c.rating_avg,
        hourly_rate_pence: c.hourly_rate_pence,
        coverage_postcodes: c.coverage_postcodes,
        skills: c.skills,
        is_active: Boolean(c.is_active),
        available: check.available,
        reason: check.reason || null,
        covers_postcode: coversPostcode,
        is_currently_assigned: row.cleaner_id === c.id
      };
    })
    .sort((a, b) => {
      if (a.is_currently_assigned !== b.is_currently_assigned) {
        return a.is_currently_assigned ? -1 : 1;
      }
      if (a.available !== b.available) return a.available ? -1 : 1;
      if (a.covers_postcode !== b.covers_postcode) {
        return a.covers_postcode ? -1 : 1;
      }
      return a.full_name.localeCompare(b.full_name);
    });

  res.json({
    booking,
    events,
    reports,
    refunds,
    assignments,
    candidate_cleaners: candidateCleaners
  });
});

export const assignCleanerToBooking = asyncHandler(async (req, res) => {
  const bookingId = parseId(req.params.id, 'Booking');
  const rawCleanerId = req.body?.cleaner_id ?? req.body?.cleanerId;
  const cleanerId = parseId(rawCleanerId, 'Cleaner');
  const force = Boolean(req.body?.force);
  const overrideReason =
    req.body?.override_reason ??
    req.body?.overrideReason ??
    req.body?.reason ??
    null;
  const expectedVersion =
    req.body?.expected_version ?? req.body?.expectedVersion;

  const { booking: updated } = workflowService.assignCleaner({
    bookingId,
    cleanerId,
    actorUser: req.user,
    force,
    overrideReason,
    expectedVersion
  });

  res.json({
    booking: bookingModel.toManagerBookingView(updated)
  });
});

export const overrideBookingStatus = asyncHandler(async (req, res) => {
  const bookingId = parseId(req.params.id, 'Booking');
  const nextStatus = String(
    req.body?.status ?? req.body?.nextStatus ?? ''
  ).trim();
  const reason =
    req.body?.reason ??
    req.body?.override_reason ??
    req.body?.overrideReason ??
    '';
  const expectedVersion =
    req.body?.expected_version ?? req.body?.expectedVersion;

  if (!['on_the_way', 'in_progress', 'completed'].includes(nextStatus)) {
    throw new AppError(
      400,
      'INVALID_STATUS',
      'Status must be one of: on_the_way, in_progress, completed.'
    );
  }

  const updated = workflowService.advanceJobStatus({
    bookingId,
    nextStatus,
    actorUser: req.user,
    managerOverride: true,
    overrideReason: reason,
    expectedVersion
  });

  res.json({
    booking: bookingModel.toManagerBookingView(updated)
  });
});

export const cancelBooking = asyncHandler(async (req, res) => {
  const bookingId = parseId(req.params.id, 'Booking');
  const idempotencyKey = idempotencyModel.normalizeIdempotencyKey(
    extractIdempotencyKey(req)
  );
  const reason = req.body?.reason ? String(req.body.reason).trim() : '';
  const expectedVersion =
    req.body?.expected_version ?? req.body?.expectedVersion;
  const rawOverride =
    req.body?.override_refund_percent ?? req.body?.overrideRefundPercent;

  let overrideRefundPercent;
  if (rawOverride !== undefined && rawOverride !== null && rawOverride !== '') {
    const parsed = Number(rawOverride);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
      throw new AppError(
        400,
        'INVALID_REFUND_PERCENT',
        'Override refund percent must be between 0 and 100.'
      );
    }
    overrideRefundPercent = parsed;
  }

  const result = workflowService.cancelBooking({
    bookingId,
    actorRole: 'manager',
    actorUser: req.user,
    reason,
    overrideRefundPercent,
    idempotencyKey,
    idempotencyScope: `booking:cancel:${bookingId}`,
    expectedVersion,
    formatResponse: ({ booking, refund }) => ({
      booking: bookingModel.toManagerBookingView(booking),
      refund
    })
  });

  if (result.replayed) {
    res.set('X-Idempotency-Replayed', 'true');
    return res.status(result.statusCode || 200).json(result.responseBody);
  }

  res.json(result.responseBody);
});

export const rescheduleBooking = asyncHandler(async (req, res) => {
  const bookingId = parseId(req.params.id, 'Booking');
  const scheduledDate =
    req.body?.scheduled_date ?? req.body?.scheduledDate ?? '';
  const scheduledTime =
    req.body?.scheduled_time ?? req.body?.scheduledTime ?? '';
  const reason = req.body?.reason ? String(req.body.reason).trim() : '';
  const force = Boolean(req.body?.force);
  const unassignOnConflict = Boolean(
    req.body?.unassign_on_conflict ?? req.body?.unassignOnConflict
  );
  const expectedVersion =
    req.body?.expected_version ?? req.body?.expectedVersion;

  const cleanScheduledDate = String(scheduledDate || '').trim();
  const cleanScheduledTime = String(scheduledTime || '').trim();
  parseLondonDateTime(cleanScheduledDate, cleanScheduledTime);

  const { booking: updated, unassignedCleanerId } =
    workflowService.rescheduleBooking({
      bookingId,
      actorRole: 'manager',
      actorUser: req.user,
      scheduledDate: cleanScheduledDate,
      scheduledTime: cleanScheduledTime,
      reason,
      force,
      unassignOnConflict,
      expectedVersion
    });

  res.json({
    booking: bookingModel.toManagerBookingView(updated),
    ...(unassignedCleanerId
      ? { unassigned_cleaner_id: unassignedCleanerId }
      : {})
  });
});

export const listCustomers = asyncHandler(async (req, res) => {
  const search = req.query?.search ? String(req.query.search).trim() : '';
  const activeOnly = req.query?.activeOnly;

  const conditions = ["u.role = 'customer'"];
  const params = [];

  if (activeOnly === 'true') {
    conditions.push('u.is_active = 1');
  } else if (activeOnly === 'false') {
    conditions.push('u.is_active = 0');
  }

  if (search) {
    const q = `%${search}%`;
    conditions.push(
      `(lower(u.full_name) LIKE lower(?)
        OR lower(u.email) LIKE lower(?)
        OR lower(COALESCE(u.phone, '')) LIKE lower(?)
        OR upper(COALESCE(u.default_postcode, '')) LIKE upper(?)
        OR lower(COALESCE(u.default_address, '')) LIKE lower(?))`
    );
    params.push(q, q, q, q, q);
  }

  const rows = queryAll(
    `SELECT
      u.id, u.email, u.role, u.full_name, u.phone, u.default_address, u.default_postcode,
      u.is_active, u.created_at, u.updated_at,
      COALESCE(bs.booking_count, 0) AS booking_count,
      COALESCE(bs.completed_count, 0) AS completed_count,
      COALESCE(bs.lifetime_spend_pence, 0) AS lifetime_spend_pence,
      bs.last_booking_date
     FROM users u
     LEFT JOIN (
       SELECT
         b.customer_id,
         COUNT(DISTINCT b.id) AS booking_count,
         SUM(CASE WHEN b.status = 'completed' THEN 1 ELSE 0 END) AS completed_count,
         COALESCE(
           SUM(
             CASE
               WHEN p.status IN ('succeeded', 'partially_refunded', 'refunded')
               THEN COALESCE(p.amount_pence, 0) - COALESCE(p.refunded_amount_pence, 0)
               ELSE 0
             END
           ),
           0
         ) AS lifetime_spend_pence,
         MAX(b.scheduled_date) AS last_booking_date
       FROM bookings b
       LEFT JOIN payments p ON p.id = (
         SELECT p2.id FROM payments p2 WHERE p2.booking_id = b.id ORDER BY p2.id DESC LIMIT 1
       )
       WHERE b.customer_id IS NOT NULL
       GROUP BY b.customer_id
     ) bs ON bs.customer_id = u.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY u.created_at DESC, u.id DESC`,
    params
  );

  res.json({
    customers: rows.map((r) => ({ ...r, is_active: Boolean(r.is_active) }))
  });
});

export const createCustomer = asyncHandler(async (req, res) => {
  const rawEmail = req.body?.email;
  const fullName = req.body?.full_name ?? req.body?.fullName;
  const phone = req.body?.phone ?? null;
  const defaultAddress =
    req.body?.default_address ?? req.body?.defaultAddress ?? null;
  const rawPostcode =
    req.body?.default_postcode ?? req.body?.defaultPostcode ?? null;
  const providedPassword = req.body?.password;

  if (!rawEmail || !EMAIL_REGEX.test(String(rawEmail).trim())) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A valid email address is required.');
  }
  if (!fullName || !String(fullName).trim()) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Full name is required.');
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
        'Please provide a valid UK postcode (e.g., SW1X 8HT).'
      );
    }
    normalizedPostcode = normalizeUkPostcode(String(rawPostcode));
  }

  const email = String(rawEmail).trim().toLowerCase();
  if (userModel.findByEmail(email)) {
    throw new AppError(
      409,
      'EMAIL_EXISTS',
      'An account with this email address already exists.'
    );
  }

  const generatedTemp = !hasProvidedPassword
    ? `Tmc${crypto.randomBytes(8).toString('hex')}!`
    : null;
  const plainPassword = generatedTemp || providedPassword;
  const passwordHash = await bcrypt.hash(plainPassword, 10);

  const created = withTransaction(() => {
    const user = userModel.createUser({
      email,
      passwordHash,
      role: 'customer',
      fullName: String(fullName).trim(),
      phone: phone ? String(phone).trim() : null,
      defaultAddress: defaultAddress ? String(defaultAddress).trim() : null,
      defaultPostcode: normalizedPostcode,
      isActive:
        req.body?.is_active !== undefined ? Boolean(req.body.is_active) : true
    });

    auditModel.recordAuditLog({
      actorUserId: req.user.id,
      actorRole: 'manager',
      action: 'manager.customer_created',
      targetType: 'user',
      targetId: user.id,
      afterState: buildSafeUserAuditSnapshot(user),
      metadata: {
        generated_temporary_password: Boolean(generatedTemp)
      }
    });

    return user;
  });

  const customer = getCustomerRowById(created.id);
  res.status(201).json({
    customer,
    ...(generatedTemp ? { temporaryPassword: generatedTemp } : {})
  });
});

export const updateCustomer = asyncHandler(async (req, res) => {
  const customerId = parseId(req.params.id, 'Customer');
  const existing = userModel.findById(customerId);
  if (!existing || existing.role !== 'customer') {
    throw new AppError(404, 'CUSTOMER_NOT_FOUND', 'Customer account not found.');
  }

  const updates = {};
  const rawName = req.body?.full_name ?? req.body?.fullName;
  if (rawName !== undefined) {
    if (!String(rawName).trim()) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Full name cannot be empty.');
    }
    updates.full_name = String(rawName).trim();
  }

  if (req.body?.phone !== undefined) {
    updates.phone = req.body.phone ? String(req.body.phone).trim() : null;
  }

  const rawAddress =
    req.body?.default_address ?? req.body?.defaultAddress;
  if (rawAddress !== undefined) {
    updates.default_address = rawAddress ? String(rawAddress).trim() : null;
  }

  const rawPostcode =
    req.body?.default_postcode ?? req.body?.defaultPostcode;
  if (rawPostcode !== undefined) {
    if (rawPostcode && String(rawPostcode).trim()) {
      if (!isValidUkPostcode(String(rawPostcode))) {
        throw new AppError(
          400,
          'INVALID_POSTCODE',
          'Please provide a valid UK postcode.'
        );
      }
      updates.default_postcode = normalizeUkPostcode(String(rawPostcode));
    } else {
      updates.default_postcode = null;
    }
  }

  const rawActive = req.body?.is_active ?? req.body?.isActive;
  if (rawActive !== undefined) {
    updates.is_active = Boolean(rawActive);
  }

  const rawEmail = req.body?.email;
  let nextEmail = null;
  if (rawEmail !== undefined) {
    const cleanEmail = String(rawEmail).trim().toLowerCase();
    if (!EMAIL_REGEX.test(cleanEmail)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Valid email address required.');
    }
    if (cleanEmail !== existing.email.toLowerCase()) {
      const conflict = userModel.findByEmail(cleanEmail);
      if (conflict && conflict.id !== customerId) {
        throw new AppError(
          409,
          'EMAIL_EXISTS',
          'Another account already uses this email address.'
        );
      }
      nextEmail = cleanEmail;
    }
  }

  let passwordChanged = false;
  if (
    req.body?.password !== undefined &&
    req.body?.password !== null &&
    req.body?.password !== ''
  ) {
    validatePasswordStrength(req.body.password, 'Password');
    updates.password_hash = await bcrypt.hash(req.body.password, 10);
    passwordChanged = true;
  }

  const shouldRevokeSessions =
    passwordChanged || updates.is_active === false;
  const beforeState = buildSafeUserAuditSnapshot(existing);

  withTransaction(() => {
    userModel.updateUser(customerId, updates);
    if (nextEmail) {
      execute(
        "UPDATE users SET email = ?, updated_at = datetime('now') WHERE id = ?",
        [nextEmail, customerId]
      );
    }
    if (shouldRevokeSessions) {
      userModel.bumpTokenVersion(customerId);
    }
    const updatedUser = userModel.findById(customerId);
    auditModel.recordAuditLog({
      actorUserId: req.user.id,
      actorRole: 'manager',
      action: 'manager.customer_updated',
      targetType: 'user',
      targetId: customerId,
      beforeState,
      afterState: buildSafeUserAuditSnapshot(updatedUser),
      metadata: {
        password_changed: passwordChanged,
        sessions_revoked: shouldRevokeSessions
      }
    });
  });

  res.json({
    customer: getCustomerRowById(customerId)
  });
});

export const listCleaners = asyncHandler(async (_req, res) => {
  const cleaners = userModel.listCleanersWithProfiles();
  const today = getTodayIsoDate();
  const activeBookings = bookingModel
    .listBookings({
      status: ['assigned', 'rescheduled', 'on_the_way', 'in_progress']
    })
    .map(bookingModel.toManagerBookingView);

  const enriched = cleaners.map((c) => {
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
      availability: availabilityModel.listAvailabilityForCleaner(c.id)
    };
  });

  res.json({ cleaners: enriched });
});

export const createCleaner = asyncHandler(async (req, res) => {
  const rawEmail = req.body?.email;
  const fullName = req.body?.full_name ?? req.body?.fullName;
  const phone = req.body?.phone ?? null;
  const defaultAddress =
    req.body?.default_address ?? req.body?.defaultAddress ?? null;
  const rawPostcode =
    req.body?.default_postcode ?? req.body?.defaultPostcode ?? null;
  const providedPassword = req.body?.password;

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
  if (userModel.findByEmail(email)) {
    throw new AppError(
      409,
      'EMAIL_EXISTS',
      'An account with this email address already exists.'
    );
  }

  let employeeCode = String(
    req.body?.employee_code ?? req.body?.employeeCode ?? ''
  )
    .trim()
    .toUpperCase();

  if (!employeeCode) {
    const countRow = queryGet('SELECT COUNT(*) AS count FROM cleaner_profiles');
    const nextNum = Number(countRow?.count || 0) + 1;
    employeeCode = `TMC-CLN-${String(nextNum).padStart(2, '0')}`;
    while (
      queryGet('SELECT id FROM cleaner_profiles WHERE employee_code = ?', [
        employeeCode
      ])
    ) {
      employeeCode = `TMC-CLN-${crypto.randomInt(100, 999)}`;
    }
  } else {
    const codeExists = queryGet(
      'SELECT id FROM cleaner_profiles WHERE upper(employee_code) = upper(?)',
      [employeeCode]
    );
    if (codeExists) {
      throw new AppError(
        409,
        'EMPLOYEE_CODE_EXISTS',
        `Employee code ${employeeCode} is already assigned.`
      );
    }
  }

  const employmentStatus = String(
    req.body?.employment_status ?? req.body?.employmentStatus ?? 'available'
  ).trim();
  if (!VALID_EMPLOYMENT_STATUSES.includes(employmentStatus)) {
    throw new AppError(
      400,
      'INVALID_STATUS',
      `Employment status must be one of: ${VALID_EMPLOYMENT_STATUSES.join(', ')}.`
    );
  }

  const rawRatePence =
    req.body?.hourly_rate_pence ?? req.body?.hourlyRatePence;
  const rawRateGbp = req.body?.hourly_rate_gbp ?? req.body?.hourlyRateGbp;
  let hourlyRatePence = 1800;
  if (rawRatePence !== undefined && rawRatePence !== null && rawRatePence !== '') {
    hourlyRatePence = Math.round(Number(rawRatePence));
  } else if (rawRateGbp !== undefined && rawRateGbp !== null && rawRateGbp !== '') {
    hourlyRatePence = Math.round(Number(rawRateGbp) * 100);
  }
  if (!Number.isFinite(hourlyRatePence) || hourlyRatePence < 0) {
    throw new AppError(400, 'INVALID_RATE', 'Hourly rate must be non-negative.');
  }

  const skills = parseStringList(req.body?.skills);
  const coveragePostcodes = parseStringList(
    req.body?.coverage_postcodes ?? req.body?.coveragePostcodes
  ).map((z) => z.toUpperCase());

  const bio = req.body?.bio ? String(req.body.bio).trim() : '';

  const generatedTemp = !hasProvidedPassword
    ? `Tmc${crypto.randomBytes(8).toString('hex')}!`
    : null;
  const passwordHash = await bcrypt.hash(
    generatedTemp || providedPassword,
    10
  );

  const rawSlots =
    req.body?.availabilitySlots ??
    req.body?.availability_slots ??
    req.body?.weeklySlots;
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
          availabilityModel.timeToMinutes(startTime) >=
          availabilityModel.timeToMinutes(endTime)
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
    const result = userModel.createCleanerWithProfile({
      user: {
        email,
        passwordHash,
        fullName: String(fullName).trim(),
        phone: phone ? String(phone).trim() : null,
        defaultAddress: defaultAddress ? String(defaultAddress).trim() : null,
        defaultPostcode: normalizedPostcode,
        isActive: req.body?.is_active !== undefined ? Boolean(req.body.is_active) : true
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

    availabilityModel.replaceWeeklyAvailability(result.id, slotsToSave);

    const createdCleaner = userModel.findCleanerWithProfile(result.id);
    auditModel.recordAuditLog({
      actorUserId: req.user.id,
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

  res.status(201).json({
    cleaner: getEnrichedCleanerById(created.id),
    ...(generatedTemp ? { temporaryPassword: generatedTemp } : {})
  });
});

export const updateCleaner = asyncHandler(async (req, res) => {
  const cleanerId = parseId(req.params.id, 'Cleaner');
  const existing = userModel.findCleanerWithProfile(cleanerId);
  if (!existing) {
    throw new AppError(404, 'CLEANER_NOT_FOUND', 'Cleaner account not found.');
  }

  const userUpdates = {};
  const profileUpdates = {};

  const rawName = req.body?.full_name ?? req.body?.fullName;
  if (rawName !== undefined) {
    if (!String(rawName).trim()) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Cleaner name cannot be empty.');
    }
    userUpdates.full_name = String(rawName).trim();
  }

  if (req.body?.phone !== undefined) {
    userUpdates.phone = req.body.phone ? String(req.body.phone).trim() : null;
  }

  const rawAddress =
    req.body?.default_address ?? req.body?.defaultAddress;
  if (rawAddress !== undefined) {
    userUpdates.default_address = rawAddress ? String(rawAddress).trim() : null;
  }

  const rawPostcode =
    req.body?.default_postcode ?? req.body?.defaultPostcode;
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

  const rawActive = req.body?.is_active ?? req.body?.isActive;
  if (rawActive !== undefined) {
    userUpdates.is_active = Boolean(rawActive);
  }

  let passwordChanged = false;
  if (
    req.body?.password !== undefined &&
    req.body?.password !== null &&
    req.body?.password !== ''
  ) {
    validatePasswordStrength(req.body.password, 'Password');
    userUpdates.password_hash = await bcrypt.hash(req.body.password, 10);
    passwordChanged = true;
  }

  let nextEmail = null;
  if (req.body?.email !== undefined) {
    const cleanEmail = String(req.body.email).trim().toLowerCase();
    if (!EMAIL_REGEX.test(cleanEmail)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Valid email address required.');
    }
    if (cleanEmail !== existing.email.toLowerCase()) {
      const conflict = userModel.findByEmail(cleanEmail);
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
  const rawEmpCode = req.body?.employee_code ?? req.body?.employeeCode;
  if (rawEmpCode !== undefined) {
    const cleanCode = String(rawEmpCode).trim().toUpperCase();
    if (!cleanCode) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Employee code cannot be empty.');
    }
    if (cleanCode !== existing.employee_code) {
      const codeConflict = queryGet(
        'SELECT user_id FROM cleaner_profiles WHERE upper(employee_code) = upper(?)',
        [cleanCode]
      );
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

  if (req.body?.bio !== undefined) {
    profileUpdates.bio = String(req.body.bio ?? '').trim();
  }

  if (req.body?.skills !== undefined) {
    profileUpdates.skills = parseStringList(req.body.skills);
  }

  const rawCoverage =
    req.body?.coverage_postcodes ?? req.body?.coveragePostcodes;
  if (rawCoverage !== undefined) {
    profileUpdates.coverage_postcodes = parseStringList(rawCoverage).map((z) =>
      z.toUpperCase()
    );
  }

  const rawRatePence =
    req.body?.hourly_rate_pence ?? req.body?.hourlyRatePence;
  const rawRateGbp = req.body?.hourly_rate_gbp ?? req.body?.hourlyRateGbp;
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

  const rawEmpStatus =
    req.body?.employment_status ?? req.body?.employmentStatus;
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
    userModel.updateUser(cleanerId, userUpdates);
    userModel.updateCleanerProfile(cleanerId, profileUpdates);
    if (nextEmail) {
      execute(
        "UPDATE users SET email = ?, updated_at = datetime('now') WHERE id = ?",
        [nextEmail, cleanerId]
      );
    }
    if (nextEmployeeCode) {
      execute(
        "UPDATE cleaner_profiles SET employee_code = ?, updated_at = datetime('now') WHERE user_id = ?",
        [nextEmployeeCode, cleanerId]
      );
    }
    if (shouldRevokeSessions) {
      userModel.bumpTokenVersion(cleanerId);
    }
    const updatedCleaner = userModel.findCleanerWithProfile(cleanerId);
    auditModel.recordAuditLog({
      actorUserId: req.user.id,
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

  res.json({
    cleaner: getEnrichedCleanerById(cleanerId)
  });
});

export const updateCleanerAvailability = asyncHandler(async (req, res) => {
  const cleanerId = parseId(req.params.id, 'Cleaner');
  const action = req.body?.action;
  const force = Boolean(req.body?.force);
  const overrideReason =
    req.body?.override_reason ??
    req.body?.overrideReason ??
    req.body?.reason ??
    null;

  let normalizedOverride = null;
  let deleteSlotId = null;
  let normalizedSlots = null;

  if (action === 'add_override') {
    const specificDate =
      req.body?.specific_date ?? req.body?.specificDate ?? null;
    const startTime = req.body?.start_time ?? req.body?.startTime ?? '08:00';
    const endTime = req.body?.end_time ?? req.body?.endTime ?? '18:00';
    const isAvailable =
      req.body?.is_available !== undefined
        ? Boolean(req.body.is_available)
        : req.body?.isAvailable !== undefined
          ? Boolean(req.body.isAvailable)
          : false;
    const notes = req.body?.notes ? String(req.body.notes).trim() : null;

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
      availabilityModel.timeToMinutes(startTime) >=
      availabilityModel.timeToMinutes(endTime)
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
    deleteSlotId = parseId(
      req.body?.slotId ?? req.body?.id,
      'Availability slot'
    );
  } else {
    const rawSlots =
      req.body?.slots ?? req.body?.weeklySlots ?? req.body?.weekly_slots;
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
        availabilityModel.timeToMinutes(startTime) >=
        availabilityModel.timeToMinutes(endTime)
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

  const slots = withTransaction(() => {
    const cleaner = userModel.findCleanerWithProfile(cleanerId);
    if (!cleaner) {
      throw new AppError(404, 'CLEANER_NOT_FOUND', 'Cleaner account not found.');
    }

    const conflicts =
      availabilityModel.findConflictingBookingsForAvailabilityChange({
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

    const beforeSlots = availabilityModel.listAvailabilityForCleaner(cleanerId);

    if (action === 'add_override') {
      availabilityModel.addAvailabilitySlot({
        cleanerId,
        dayOfWeek: null,
        specificDate: normalizedOverride.specific_date,
        startTime: normalizedOverride.start_time,
        endTime: normalizedOverride.end_time,
        isAvailable: normalizedOverride.is_available,
        notes: normalizedOverride.notes
      });
    } else if (action === 'delete_slot') {
      availabilityModel.deleteAvailabilitySlot(deleteSlotId, cleanerId);
    } else {
      availabilityModel.replaceWeeklyAvailability(cleanerId, normalizedSlots);
    }

    const afterSlots = availabilityModel.listAvailabilityForCleaner(cleanerId);

    if (conflicts.length > 0 && force) {
      auditModel.recordAuditLog({
        actorUserId: req.user.id,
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

    auditModel.recordAuditLog({
      actorUserId: req.user.id,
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

  res.json({
    cleaner_id: cleanerId,
    slots
  });
});

export const listServicesAndConfig = asyncHandler(async (_req, res) => {
  res.json({
    services: serviceModel.listServices({ activeOnly: false }),
    addons: serviceModel.listAddons({ activeOnly: false }),
    settings: serviceModel.getSettings()
  });
});

export const updateService = asyncHandler(async (req, res) => {
  const serviceId = parseId(req.params.id, 'Service');
  const existing = serviceModel.findServiceById(serviceId);
  if (!existing) {
    throw new AppError(404, 'SERVICE_NOT_FOUND', 'Cleaning service not found.');
  }

  const fields = {};
  if (req.body?.name !== undefined) {
    if (!String(req.body.name).trim()) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Service name cannot be empty.');
    }
    fields.name = String(req.body.name).trim();
  }
  if (req.body?.description !== undefined) {
    fields.description = String(req.body.description).trim();
  }
  if (req.body?.is_active !== undefined) {
    fields.is_active = Boolean(req.body.is_active);
  }

  const nonNegIntFields = [
    'base_price_pence',
    'per_bedroom_pence',
    'per_bathroom_pence',
    'per_100sqft_pence',
    'mins_per_bedroom',
    'mins_per_bathroom'
  ];

  for (const key of nonNegIntFields) {
    if (req.body?.[key] !== undefined) {
      const val = Math.round(Number(req.body[key]));
      if (!Number.isFinite(val) || val < 0) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          `${key} must be a non-negative integer.`
        );
      }
      fields[key] = val;
    }
  }

  if (req.body?.base_duration_mins !== undefined) {
    const val = Math.round(Number(req.body.base_duration_mins));
    if (!Number.isFinite(val) || val <= 0) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'base_duration_mins must be greater than zero.'
      );
    }
    fields.base_duration_mins = val;
  }

  const service = withTransaction(() => {
    const updated = serviceModel.updateService(serviceId, fields);
    auditModel.recordAuditLog({
      actorUserId: req.user.id,
      actorRole: 'manager',
      action: 'manager.service_updated',
      targetType: 'service',
      targetId: serviceId,
      beforeState: existing,
      afterState: updated,
      metadata: {
        updated_fields: Object.keys(fields)
      }
    });
    return updated;
  });
  res.json({ service });
});

export const updateAddon = asyncHandler(async (req, res) => {
  const addonId = parseId(req.params.id, 'Add-on');
  const existing = serviceModel.findAddonById(addonId);
  if (!existing) {
    throw new AppError(404, 'ADDON_NOT_FOUND', 'Service add-on not found.');
  }

  const fields = {};
  if (req.body?.name !== undefined) {
    if (!String(req.body.name).trim()) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Add-on name cannot be empty.');
    }
    fields.name = String(req.body.name).trim();
  }
  if (req.body?.description !== undefined) {
    fields.description = String(req.body.description).trim();
  }
  if (req.body?.is_active !== undefined) {
    fields.is_active = Boolean(req.body.is_active);
  }
  if (req.body?.price_pence !== undefined) {
    const val = Math.round(Number(req.body.price_pence));
    if (!Number.isFinite(val) || val < 0) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'price_pence must be a non-negative integer.'
      );
    }
    fields.price_pence = val;
  }
  if (req.body?.extra_duration_mins !== undefined) {
    const val = Math.round(Number(req.body.extra_duration_mins));
    if (!Number.isFinite(val) || val < 0) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'extra_duration_mins must be a non-negative integer.'
      );
    }
    fields.extra_duration_mins = val;
  }

  const addon = withTransaction(() => {
    const updated = serviceModel.updateAddon(addonId, fields);
    auditModel.recordAuditLog({
      actorUserId: req.user.id,
      actorRole: 'manager',
      action: 'manager.addon_updated',
      targetType: 'addon',
      targetId: addonId,
      beforeState: existing,
      afterState: updated,
      metadata: {
        updated_fields: Object.keys(fields)
      }
    });
    return updated;
  });
  res.json({ addon });
});

export const getSettings = asyncHandler(async (_req, res) => {
  res.json({ settings: serviceModel.getSettings() });
});

export const updateSettings = asyncHandler(async (req, res) => {
  const payload = req.body?.settings && typeof req.body.settings === 'object'
    ? req.body.settings
    : req.body || {};

  const current = serviceModel.getSettings();
  const merged = { ...current };

  const numericBounds = {
    free_cancel_hours: { min: 0, max: 720 },
    partial_cancel_hours: { min: 0, max: 720 },
    partial_refund_percent: { min: 0, max: 100 },
    min_reschedule_hours: { min: 0, max: 720 },
    vat_rate_percent: { min: 0, max: 100 },
    travel_buffer_mins: { min: 0, max: 180, integer: true },
    on_the_way_lead_mins: { min: 0, max: 1440, integer: true },
    in_progress_lead_mins: { min: 0, max: 240, integer: true },
    min_complete_elapsed_mins: { min: 0, max: 240, integer: true }
  };

  for (const [key, bounds] of Object.entries(numericBounds)) {
    if (payload[key] !== undefined) {
      const val =
        typeof payload[key] === 'boolean' ||
        (typeof payload[key] === 'string' && payload[key].trim() === '')
          ? Number.NaN
          : Number(payload[key]);
      const validNum = bounds.integer
        ? Number.isInteger(val)
        : Number.isFinite(val);
      if (!validNum || val < bounds.min || val > bounds.max) {
        throw new AppError(
          400,
          'INVALID_SETTING',
          `${key} must be ${bounds.integer ? 'an integer' : 'a number'} between ${bounds.min} and ${bounds.max}.`
        );
      }
      merged[key] = String(val);
    }
  }

  if (Number(merged.free_cancel_hours) < Number(merged.partial_cancel_hours)) {
    throw new AppError(
      400,
      'INVALID_POLICY_WINDOW',
      'Free cancellation hours must be greater than or equal to partial cancellation hours.'
    );
  }

  if (payload.company_name !== undefined) {
    const name = String(payload.company_name).trim();
    if (!name) {
      throw new AppError(400, 'INVALID_SETTING', 'company_name cannot be empty.');
    }
    merged.company_name = name;
  }

  const updatedSettings = withTransaction(() => {
    const editableKeys = [
      'company_name',
      'free_cancel_hours',
      'partial_cancel_hours',
      'partial_refund_percent',
      'min_reschedule_hours',
      'vat_rate_percent',
      'travel_buffer_mins',
      'on_the_way_lead_mins',
      'in_progress_lead_mins',
      'min_complete_elapsed_mins'
    ];
    for (const key of editableKeys) {
      if (merged[key] !== undefined) {
        serviceModel.upsertSetting(key, merged[key]);
      }
    }
    const afterSettings = serviceModel.getSettings();
    auditModel.recordAuditLog({
      actorUserId: req.user.id,
      actorRole: 'manager',
      action: 'manager.settings_updated',
      targetType: 'settings',
      targetId: 'global',
      beforeState: current,
      afterState: afterSettings,
      metadata: {
        updated_keys: Object.keys(payload)
      }
    });
    return afterSettings;
  });

  res.json({ settings: updatedSettings });
});

export const getFinancials = asyncHandler(async (req, res) => {
  const data = computeFinancialData({
    status: req.query?.status,
    dateFrom: req.query?.dateFrom,
    dateTo: req.query?.dateTo,
    search: req.query?.search
  });
  res.json(data);
});

export const refundPaymentById = asyncHandler(async (req, res) => {
  const paymentId = parseId(req.params.id, 'Payment');
  const idempotencyKey = idempotencyModel.normalizeIdempotencyKey(
    extractIdempotencyKey(req)
  );
  const idempotencyScope = `payment:refund:${paymentId}`;

  const reason = req.body?.reason
    ? String(req.body.reason).trim()
    : 'Manager manual refund';

  let amountPence;
  const rawPence = req.body?.amount_pence ?? req.body?.amountPence;
  const rawGbp = req.body?.amount_gbp ?? req.body?.amountGbp;

  if (rawPence !== undefined && rawPence !== null && rawPence !== '') {
    amountPence = Math.round(Number(rawPence));
  } else if (rawGbp !== undefined && rawGbp !== null && rawGbp !== '') {
    amountPence = Math.round(Number(rawGbp) * 100);
  }

  const rawExpectedVersion =
    req.body?.expected_version ?? req.body?.expectedVersion;
  let expectedVersion;
  if (
    rawExpectedVersion !== undefined &&
    rawExpectedVersion !== null &&
    rawExpectedVersion !== ''
  ) {
    const parsedVersion = Number(rawExpectedVersion);
    if (!Number.isInteger(parsedVersion) || parsedVersion < 1) {
      throw new AppError(
        400,
        'INVALID_VERSION',
        'expected_version must be a positive integer.'
      );
    }
    expectedVersion = parsedVersion;
  }

  const requestHash = idempotencyKey
    ? idempotencyModel.computeRequestHash({
        paymentId,
        amountPence: amountPence ?? null,
        reason,
        expectedVersion: expectedVersion ?? null
      })
    : null;

  const txResult = withTransaction(() => {
    const payment = paymentModel.findPaymentById(paymentId);
    if (!payment) {
      throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment record not found.');
    }

    if (idempotencyKey) {
      const existingRecord = idempotencyModel.findValidIdempotencyRecord(
        idempotencyScope,
        idempotencyKey
      );
      if (existingRecord) {
        if (existingRecord.request_hash !== requestHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
            'This Idempotency-Key was already used with a different refund payload.'
          );
        }
        return {
          replayed: true,
          statusCode: existingRecord.status_code,
          responseBody: existingRecord.response_body
        };
      }
    }

    if (
      expectedVersion !== undefined &&
      Number(payment.version) !== expectedVersion
    ) {
      throw new AppError(
        409,
        'CONCURRENT_MODIFICATION',
        'Payment was modified concurrently. Please refresh and retry.'
      );
    }

    const booking = bookingModel.findBookingById(payment.booking_id);
    const beforePayment = {
      id: payment.id,
      booking_id: payment.booking_id,
      status: payment.status,
      amount_pence: Number(payment.amount_pence ?? 0),
      refunded_amount_pence: Number(payment.refunded_amount_pence ?? 0),
      version: Number(payment.version ?? 1)
    };

    const refundResult = paymentService.refundPayment({
      payment,
      amountPence,
      reason
    });

    const savedPayment = paymentModel.updatePayment(
      payment.id,
      {
        status: refundResult.status,
        refunded_amount_pence: refundResult.refundedAmountPence,
        refund_reason: refundResult.refundReason,
        refunded_at: refundResult.refundedAt
      },
      {
        expectedVersion: payment.version,
        expectedRefundedAmountPence: payment.refunded_amount_pence
      }
    );

    const refundRecord = paymentModel.createRefundRecord({
      paymentId: payment.id,
      bookingId: payment.booking_id,
      providerRefundId: refundResult.providerRefundId,
      amountPence: refundResult.refundIncrementPence,
      currency: payment.currency || 'GBP',
      reason: refundResult.refundReason,
      actorUserId: req.user.id,
      actorRole: 'manager',
      idempotencyKey
    });

    if (booking) {
      bookingModel.addBookingEvent({
        bookingId: booking.id,
        actorUserId: req.user.id,
        actorRole: 'manager',
        eventType: 'refund_issued',
        fromStatus: booking.status,
        toStatus: booking.status,
        metadata: {
          payment_id: payment.id,
          refund_id: refundRecord.id,
          provider_refund_id: refundResult.providerRefundId,
          refund_increment_pence: refundResult.refundIncrementPence,
          total_refunded_pence: refundResult.refundedAmountPence,
          reason: refundResult.refundReason
        }
      });
    }

    auditModel.recordAuditLog({
      actorUserId: req.user.id,
      actorRole: 'manager',
      action: 'payment.refund',
      targetType: 'payment',
      targetId: payment.id,
      beforeState: beforePayment,
      afterState: {
        id: savedPayment.id,
        booking_id: savedPayment.booking_id,
        status: savedPayment.status,
        amount_pence: Number(savedPayment.amount_pence ?? 0),
        refunded_amount_pence: Number(savedPayment.refunded_amount_pence ?? 0),
        version: Number(savedPayment.version ?? 1)
      },
      reason: refundResult.refundReason,
      metadata: {
        booking_id: payment.booking_id,
        reference_code: booking?.reference_code ?? null,
        refund_id: refundRecord.id,
        provider_refund_id: refundResult.providerRefundId,
        refund_increment_pence: refundResult.refundIncrementPence,
        total_refunded_pence: refundResult.refundedAmountPence
      }
    });

    const responseBody = {
      payment: savedPayment,
      refund: {
        ...refundResult,
        refundId: refundRecord.id
      }
    };

    if (idempotencyKey) {
      idempotencyModel.saveIdempotencyRecord({
        scope: idempotencyScope,
        key: idempotencyKey,
        requestHash,
        statusCode: 200,
        responseBody
      });
    }

    return {
      replayed: false,
      statusCode: 200,
      responseBody,
      booking,
      updatedPayment: savedPayment,
      refundResult
    };
  });

  if (txResult.replayed) {
    res.set('X-Idempotency-Replayed', 'true');
    return res.status(txResult.statusCode || 200).json(txResult.responseBody);
  }

  if (txResult.booking) {
    notificationService.notifyRefundProcessed(
      txResult.booking,
      txResult.updatedPayment,
      txResult.refundResult.refundIncrementPence
    );
  }

  res.json(txResult.responseBody);
});

export const listReports = asyncHandler(async (req, res) => {
  const reports = jobReportModel
    .listReports({
      reportType:
        req.query?.reportType ?? req.query?.report_type ?? undefined,
      severity: req.query?.severity ?? undefined,
      status: req.query?.status ?? undefined,
      cleanerId: req.query?.cleanerId
        ? parseId(req.query.cleanerId, 'Cleaner')
        : undefined,
      bookingId: req.query?.bookingId
        ? parseId(req.query.bookingId, 'Booking')
        : undefined
    })
    .map(signReportPhotoUrl);

  res.json({ reports });
});

export const updateReportStatus = asyncHandler(async (req, res) => {
  const reportId = parseId(req.params.id, 'Job report');
  const existing = jobReportModel.findReportById(reportId);
  if (!existing) {
    throw new AppError(404, 'REPORT_NOT_FOUND', 'Job report not found.');
  }

  const status = String(req.body?.status || '').trim().toLowerCase();
  if (!VALID_REPORT_STATUSES.includes(status)) {
    throw new AppError(
      400,
      'INVALID_REPORT_STATUS',
      `Report status must be one of: ${VALID_REPORT_STATUSES.join(', ')}.`
    );
  }

  const report = withTransaction(() => {
    const updated = jobReportModel.updateReportStatus(reportId, status);
    bookingModel.addBookingEvent({
      bookingId: existing.booking_id,
      actorUserId: req.user.id,
      actorRole: 'manager',
      eventType: 'job_report_updated',
      fromStatus: null,
      toStatus: null,
      metadata: {
        report_id: reportId,
        previous_status: existing.status,
        new_status: status
      }
    });
    auditModel.recordAuditLog({
      actorUserId: req.user.id,
      actorRole: 'manager',
      action: 'manager.report_status_updated',
      targetType: 'job_report',
      targetId: reportId,
      beforeState: {
        id: existing.id,
        booking_id: existing.booking_id,
        status: existing.status
      },
      afterState: {
        id: updated.id,
        booking_id: updated.booking_id,
        status: updated.status
      },
      metadata: {
        booking_id: existing.booking_id,
        report_type: existing.report_type
      }
    });
    return updated;
  });

  res.json({ report: signReportPhotoUrl(report) });
});

export const exportBookings = asyncHandler(async (req, res) => {
  const format = req.query?.format || 'xlsx';
  const { bookings } = buildFilteredBookingsResult(req.query);
  const { buffer, contentType, filename } =
    await exportService.buildBookingsExport({
      bookings,
      format
    });

  auditModel.recordAuditLog({
    actorUserId: req.user.id,
    actorRole: 'manager',
    action: 'export.bookings',
    targetType: 'export',
    targetId: 'bookings',
    metadata: {
      format: String(format).trim().toLowerCase(),
      row_count: bookings.length,
      filename
    }
  });

  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buffer);
});

export const exportFinancials = asyncHandler(async (req, res) => {
  const format = req.query?.format || 'xlsx';
  const { payments, summary } = computeFinancialData({
    status: req.query?.status,
    dateFrom: req.query?.dateFrom,
    dateTo: req.query?.dateTo,
    search: req.query?.search
  });
  const { buffer, contentType, filename } =
    await exportService.buildFinancialsExport({
      payments,
      summary,
      format
    });

  auditModel.recordAuditLog({
    actorUserId: req.user.id,
    actorRole: 'manager',
    action: 'export.financials',
    targetType: 'export',
    targetId: 'financials',
    metadata: {
      format: String(format).trim().toLowerCase(),
      row_count: payments.length,
      filename
    }
  });

  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buffer);
});
