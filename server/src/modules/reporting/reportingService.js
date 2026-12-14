import fs from 'node:fs';
import path from 'node:path';
import { withTransaction } from '../../config/db.js';
import { env } from '../../config/env.js';
import { AppError, isValidDateString } from '../../middleware/validate.js';
import { formatLondonDate } from '../../utils/londonTime.js';
import {
  isSafeUploadFilename,
  signUploadUrl,
  verifyUploadSignature
} from '../../utils/uploadUrls.js';
import * as bookingRepository from '../bookings/bookingRepository.js';
import * as bookingSerializers from '../bookings/bookingSerializers.js';
import * as jobReportRepository from './jobReportRepository.js';
import * as uploadRepository from './uploadRepository.js';
import * as reportingRepository from './reportingRepository.js';
import * as auditRepository from '../audit/auditRepository.js';
import * as notificationService from '../notifications/notificationService.js';
import * as exportService from './exportService.js';

const VALID_REPORT_STATUSES = ['open', 'reviewed', 'resolved'];

const EXT_CONTENT_TYPE = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp'
};

export function signReportPhotoUrl(report) {
  if (!report) return report;
  return {
    ...report,
    photo_url: report.photo_url ? signUploadUrl(report.photo_url) : null
  };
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

export function computeDateRange(viewRaw = 'all', anchorRaw = null) {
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

export function computeFinancialData(filters = {}) {
  const payments = reportingRepository.listFinancialPayments(filters);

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

export function buildFilteredBookingsResult(query = {}, parsePositiveId) {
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
    filters.cleanerId = parsePositiveId
      ? parsePositiveId(query.cleanerId, 'Cleaner')
      : Number(query.cleanerId);
  }

  if (query.search && String(query.search).trim()) {
    filters.search = String(query.search).trim();
  }
  if (query.postcode && String(query.postcode).trim()) {
    filters.postcode = String(query.postcode).trim();
  }

  const rows = bookingRepository.listBookings(filters);
  const bookings = rows.map(bookingSerializers.toManagerBookingView);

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

export function getOverviewMetrics() {
  const today = getTodayIsoDate();
  const allBookings = bookingRepository
    .listBookings()
    .map(bookingSerializers.toManagerBookingView);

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

  const { openIssueReportsCount, openReportsCount } =
    jobReportRepository.countOpenReports();
  const { summary: financials } = computeFinancialData();

  return {
    today,
    allBookings,
    kpis: {
      totalBookings: allBookings.length,
      activeUpcomingCount,
      unassignedCount,
      activeTodayCount,
      completedCount,
      cancelledCount,
      openIssueReportsCount,
      openReportsCount
    },
    financials
  };
}

export function submitJobReport({
  bookingId,
  cleanerUser,
  reportType = 'completion',
  severity = 'low',
  title,
  notes = '',
  photoUrl = null
}) {
  const parsedBookingId = Number(bookingId);
  const normalizedType = String(reportType || 'completion').trim().toLowerCase();
  if (!['completion', 'issue'].includes(normalizedType)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Report type must be "completion" or "issue".'
    );
  }

  const normalizedSeverity = String(severity || 'low').trim().toLowerCase();
  if (!['low', 'medium', 'high'].includes(normalizedSeverity)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Report severity must be "low", "medium", or "high".'
    );
  }

  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Report title is required.'
    );
  }

  const cleanNotes = String(notes || '').trim();

  const { booking, report } = withTransaction(() => {
    const currentBooking = bookingRepository.findBookingById(parsedBookingId);
    if (!currentBooking) {
      throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    }

    if (
      !cleanerUser ||
      Number(currentBooking.cleaner_id) !== Number(cleanerUser.id)
    ) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'You can only submit reports for your assigned bookings.'
      );
    }

    if (normalizedType === 'completion') {
      if (!['in_progress', 'completed'].includes(currentBooking.status)) {
        throw new AppError(
          400,
          'INVALID_BOOKING_STATE',
          `Completion reports can only be submitted for in-progress or completed jobs (current status: "${currentBooking.status}").`
        );
      }
    } else if (normalizedType === 'issue') {
      if (
        ![
          'assigned',
          'rescheduled',
          'on_the_way',
          'in_progress',
          'completed'
        ].includes(currentBooking.status)
      ) {
        throw new AppError(
          400,
          'INVALID_BOOKING_STATE',
          `Issue reports cannot be submitted for a booking with status "${currentBooking.status}".`
        );
      }
    }

    const created = jobReportRepository.createJobReport({
      bookingId: currentBooking.id,
      cleanerId: cleanerUser.id,
      reportType: normalizedType,
      severity: normalizedSeverity,
      title: cleanTitle,
      notes: cleanNotes,
      photoUrl: photoUrl || null,
      status: 'open'
    });

    bookingRepository.addBookingEvent({
      bookingId: currentBooking.id,
      actorUserId: cleanerUser.id,
      actorRole: 'cleaner',
      eventType:
        normalizedType === 'issue' ? 'issue_reported' : 'completion_reported',
      fromStatus: currentBooking.status,
      toStatus: currentBooking.status,
      metadata: {
        report_id: created.id,
        report_type: normalizedType,
        severity: normalizedSeverity,
        title: cleanTitle,
        has_photo: Boolean(photoUrl)
      }
    });

    return { booking: currentBooking, report: created };
  });

  notificationService.notifyManagersJobReport(booking, cleanerUser, report);

  return report;
}

export function listJobReports({
  reportType,
  severity,
  status,
  cleanerId,
  bookingId
} = {}) {
  return jobReportRepository
    .listReports({ reportType, severity, status, cleanerId, bookingId })
    .map(signReportPhotoUrl);
}

export function updateJobReportStatus({ reportId, rawStatus, actorUser }) {
  const existing = jobReportRepository.findReportById(reportId);
  if (!existing) {
    throw new AppError(404, 'REPORT_NOT_FOUND', 'Job report not found.');
  }

  const status = String(rawStatus || '').trim().toLowerCase();
  if (!VALID_REPORT_STATUSES.includes(status)) {
    throw new AppError(
      400,
      'INVALID_REPORT_STATUS',
      `Report status must be one of: ${VALID_REPORT_STATUSES.join(', ')}.`
    );
  }

  const report = withTransaction(() => {
    const updated = jobReportRepository.updateReportStatus(reportId, status);
    bookingRepository.addBookingEvent({
      bookingId: existing.booking_id,
      actorUserId: actorUser.id,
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
    auditRepository.recordAuditLog({
      actorUserId: actorUser.id,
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

  return signReportPhotoUrl(report);
}

export async function exportBookingsReport({ query = {}, actorUser, parsePositiveId }) {
  const format = query.format || 'xlsx';
  const { bookings } = buildFilteredBookingsResult(query, parsePositiveId);
  const { buffer, contentType, filename } =
    await exportService.buildBookingsExport({
      bookings,
      format
    });

  auditRepository.recordAuditLog({
    actorUserId: actorUser.id,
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

  return { buffer, contentType, filename };
}

export async function exportFinancialsReport({ query = {}, actorUser }) {
  const format = query.format || 'xlsx';
  const { payments, summary } = computeFinancialData({
    status: query.status,
    dateFrom: query.dateFrom,
    dateTo: query.dateTo,
    search: query.search
  });
  const { buffer, contentType, filename } =
    await exportService.buildFinancialsExport({
      payments,
      summary,
      format
    });

  auditRepository.recordAuditLog({
    actorUserId: actorUser.id,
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

  return { buffer, contentType, filename };
}

function isUserAuthorizedForReport(user, row) {
  if (!user || !row) return false;
  if (user.role === 'manager') {
    return true;
  }
  if (user.role === 'cleaner') {
    return (
      row.booking_cleaner_id !== null &&
      row.booking_cleaner_id !== undefined &&
      Number(row.booking_cleaner_id) === Number(user.id)
    );
  }
  if (user.role === 'customer') {
    return (
      row.booking_customer_id !== null &&
      row.booking_customer_id !== undefined &&
      Number(row.booking_customer_id) === Number(user.id) &&
      row.report_type === 'completion'
    );
  }
  return false;
}

export function resolveAuthorizedUpload({
  filename,
  rawExp,
  rawSig,
  user = null
}) {
  const cleanFilename = String(filename ?? '');
  if (!isSafeUploadFilename(cleanFilename)) {
    throw new AppError(400, 'INVALID_FILENAME', 'Invalid upload filename.');
  }

  const hasSignedParams =
    (rawExp !== undefined && rawExp !== '') ||
    (rawSig !== undefined && rawSig !== '');

  let cacheMaxAgeSec = 300;

  if (hasSignedParams) {
    const valid = verifyUploadSignature(cleanFilename, rawExp, rawSig);
    if (!valid) {
      throw new AppError(
        403,
        'INVALID_UPLOAD_SIGNATURE',
        'Upload signature is invalid or has expired.'
      );
    }
    const expInt = Number.parseInt(String(rawExp), 10);
    const nowSec = Math.floor(Date.now() / 1000);
    cacheMaxAgeSec = Math.max(1, Math.min(86400, expInt - nowSec));
  } else {
    if (!user) {
      throw new AppError(
        401,
        'UNAUTHORIZED',
        'Authentication is required to access this upload.'
      );
    }

    const reportRow = uploadRepository.findReportOwnershipByFilename(cleanFilename);
    if (!isUserAuthorizedForReport(user, reportRow)) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'You do not have permission to view this upload.'
      );
    }
  }

  const uploadsRoot = path.resolve(env.uploadsDir);
  const resolvedPath = path.resolve(uploadsRoot, cleanFilename);
  const relative = path.relative(uploadsRoot, resolvedPath);

  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    relative.startsWith('../') ||
    path.isAbsolute(relative)
  ) {
    throw new AppError(400, 'INVALID_FILENAME', 'Invalid upload filename.');
  }

  let stat;
  try {
    stat = fs.statSync(resolvedPath);
  } catch {
    throw new AppError(
      404,
      'FILE_NOT_FOUND',
      'Requested upload could not be found.'
    );
  }

  if (!stat.isFile()) {
    throw new AppError(
      404,
      'FILE_NOT_FOUND',
      'Requested upload could not be found.'
    );
  }

  const ext = path.extname(cleanFilename).toLowerCase();
  const contentType = EXT_CONTENT_TYPE[ext] || 'application/octet-stream';

  return {
    filename: cleanFilename,
    uploadsRoot,
    cacheMaxAgeSec,
    contentType
  };
}
