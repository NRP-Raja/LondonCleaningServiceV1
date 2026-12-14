import { withTransaction } from '../../config/db.js';
import {
  AppError,
  extractOutwardCode
} from '../../middleware/validate.js';
import { parseLondonDateTime } from '../../utils/londonTime.js';
import * as bookingRepository from '../bookings/bookingRepository.js';
import * as bookingSerializers from '../bookings/bookingSerializers.js';
import * as bookingService from '../bookings/bookingService.js';
import * as serviceRepository from '../scheduling/serviceRepository.js';
import * as availabilityRepository from '../scheduling/availabilityRepository.js';
import * as assignmentRepository from '../assignments/assignmentRepository.js';
import * as assignmentService from '../assignments/assignmentService.js';
import * as paymentRepository from '../payments/paymentRepository.js';
import * as idempotencyRepository from '../payments/idempotencyRepository.js';
import * as paymentService from '../payments/paymentService.js';
import * as staffRepository from '../staff/staffRepository.js';
import * as staffService from '../staff/staffService.js';
import * as customerAdminService from '../customers/customerAdminService.js';
import * as auditRepository from '../audit/auditRepository.js';
import * as jobReportRepository from './jobReportRepository.js';
import * as reportingService from './reportingService.js';

function parseId(raw, label = 'Resource') {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new AppError(400, 'INVALID_ID', `${label} ID must be a positive integer.`);
  }
  return num;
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

export function getOverview() {
  const { today, allBookings, kpis, financials } =
    reportingService.getOverviewMetrics();
  const liveCleaners = staffService.buildLiveCleanersList(allBookings, today);

  const liveCleanersActiveCount = liveCleaners.filter(
    (c) => c.is_active && !['inactive', 'off_duty'].includes(c.live_status)
  ).length;
  const onJobCleanersCount = liveCleaners.filter(
    (c) => c.live_status === 'on_job'
  ).length;

  return {
    today,
    kpis: {
      ...kpis,
      liveCleanersActiveCount,
      onJobCleanersCount
    },
    financials,
    liveCleaners
  };
}

export function listBookings(query = {}) {
  return reportingService.buildFilteredBookingsResult(query, parseId);
}

export function getBookingDetail(rawBookingId) {
  const bookingId = parseId(rawBookingId, 'Booking');
  const row = bookingRepository.findBookingById(bookingId);
  if (!row) {
    throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  }

  const booking = bookingSerializers.toManagerBookingView(row);
  const events = bookingRepository.listBookingEvents(bookingId);
  const reports = jobReportRepository
    .listReports({ bookingId })
    .map(reportingService.signReportPhotoUrl);
  const refunds = paymentRepository.listRefundsForBooking(bookingId);
  const assignments = assignmentRepository.listAssignmentsForBooking(bookingId);

  const cleaners = staffRepository.listCleanersWithProfiles();
  const candidateCleaners = cleaners
    .map((c) => {
      const check = availabilityRepository.isCleanerAvailable(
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

  return {
    booking,
    events,
    reports,
    refunds,
    assignments,
    candidate_cleaners: candidateCleaners
  };
}

export function assignCleanerToBooking({ rawBookingId, body = {}, actorUser }) {
  const bookingId = parseId(rawBookingId, 'Booking');
  const rawCleanerId = body.cleaner_id ?? body.cleanerId;
  const cleanerId = parseId(rawCleanerId, 'Cleaner');
  const force = Boolean(body.force);
  const overrideReason =
    body.override_reason ?? body.overrideReason ?? body.reason ?? null;
  const expectedVersion = body.expected_version ?? body.expectedVersion;

  const { booking: updated } = assignmentService.assignCleaner({
    bookingId,
    cleanerId,
    actorUser,
    force,
    overrideReason,
    expectedVersion
  });

  return bookingSerializers.toManagerBookingView(updated);
}

export function overrideBookingStatus({ rawBookingId, body = {}, actorUser }) {
  const bookingId = parseId(rawBookingId, 'Booking');
  const nextStatus = String(body.status ?? body.nextStatus ?? '').trim();
  const reason =
    body.reason ?? body.override_reason ?? body.overrideReason ?? '';
  const expectedVersion = body.expected_version ?? body.expectedVersion;

  if (!['on_the_way', 'in_progress', 'completed'].includes(nextStatus)) {
    throw new AppError(
      400,
      'INVALID_STATUS',
      'Status must be one of: on_the_way, in_progress, completed.'
    );
  }

  const updated = assignmentService.advanceJobStatus({
    bookingId,
    nextStatus,
    actorUser,
    managerOverride: true,
    overrideReason: reason,
    expectedVersion
  });

  return bookingSerializers.toManagerBookingView(updated);
}

export async function cancelBooking({
  rawBookingId,
  body = {},
  rawIdempotencyKey = null,
  actorUser
}) {
  const bookingId = parseId(rawBookingId, 'Booking');
  const idempotencyKey =
    idempotencyRepository.normalizeIdempotencyKey(rawIdempotencyKey);
  const reason = body.reason ? String(body.reason).trim() : '';
  const expectedVersion = body.expected_version ?? body.expectedVersion;
  const rawOverride =
    body.override_refund_percent ?? body.overrideRefundPercent;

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

  return bookingService.cancelBooking({
    bookingId,
    actorRole: 'manager',
    actorUser,
    reason,
    overrideRefundPercent,
    idempotencyKey,
    idempotencyScope: `booking:cancel:${bookingId}`,
    expectedVersion,
    formatResponse: ({ booking, refund }) => ({
      booking: bookingSerializers.toManagerBookingView(booking),
      refund
    })
  });
}

export function rescheduleBooking({ rawBookingId, body = {}, actorUser }) {
  const bookingId = parseId(rawBookingId, 'Booking');
  const scheduledDate = body.scheduled_date ?? body.scheduledDate ?? '';
  const scheduledTime = body.scheduled_time ?? body.scheduledTime ?? '';
  const reason = body.reason ? String(body.reason).trim() : '';
  const force = Boolean(body.force);
  const unassignOnConflict = Boolean(
    body.unassign_on_conflict ?? body.unassignOnConflict
  );
  const expectedVersion = body.expected_version ?? body.expectedVersion;

  const cleanScheduledDate = String(scheduledDate || '').trim();
  const cleanScheduledTime = String(scheduledTime || '').trim();
  parseLondonDateTime(cleanScheduledDate, cleanScheduledTime);

  const { booking: updated, unassignedCleanerId } = bookingService.rescheduleBooking({
    bookingId,
    actorRole: 'manager',
    actorUser,
    scheduledDate: cleanScheduledDate,
    scheduledTime: cleanScheduledTime,
    reason,
    force,
    unassignOnConflict,
    expectedVersion
  });

  return {
    booking: bookingSerializers.toManagerBookingView(updated),
    ...(unassignedCleanerId
      ? { unassigned_cleaner_id: unassignedCleanerId }
      : {})
  };
}

export function listCustomers(query = {}) {
  const search = query.search ? String(query.search).trim() : '';
  return customerAdminService.listCustomers({
    search,
    activeOnly: query.activeOnly
  });
}

export function createCustomer({ actorUser, body = {} }) {
  return customerAdminService.createCustomer({ actorUser, body });
}

export function updateCustomer({ rawCustomerId, actorUser, body = {} }) {
  const customerId = parseId(rawCustomerId, 'Customer');
  return customerAdminService.updateCustomer({ customerId, actorUser, body });
}

export function listCleaners() {
  return staffService.listAllCleanersEnriched();
}

export function createCleaner({ actorUser, body = {} }) {
  return staffService.createCleanerAccount({ actorUser, body });
}

export function updateCleaner({ rawCleanerId, actorUser, body = {} }) {
  const cleanerId = parseId(rawCleanerId, 'Cleaner');
  return staffService.updateCleanerAccount({ cleanerId, actorUser, body });
}

export function updateCleanerAvailability({
  rawCleanerId,
  actorUser,
  body = {}
}) {
  const cleanerId = parseId(rawCleanerId, 'Cleaner');
  const slots = staffService.updateCleanerAvailabilityAsManager({
    cleanerId,
    actorUser,
    body,
    parseSlotId: parseId
  });
  return { cleaner_id: cleanerId, slots };
}

export function listServicesAndConfig() {
  return {
    services: serviceRepository.listServices({ activeOnly: false }),
    addons: serviceRepository.listAddons({ activeOnly: false }),
    settings: serviceRepository.getSettings()
  };
}

export function updateService({ rawServiceId, actorUser, body = {} }) {
  const serviceId = parseId(rawServiceId, 'Service');
  const existing = serviceRepository.findServiceById(serviceId);
  if (!existing) {
    throw new AppError(404, 'SERVICE_NOT_FOUND', 'Cleaning service not found.');
  }

  const fields = {};
  if (body.name !== undefined) {
    if (!String(body.name).trim()) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Service name cannot be empty.');
    }
    fields.name = String(body.name).trim();
  }
  if (body.description !== undefined) {
    fields.description = String(body.description).trim();
  }
  if (body.is_active !== undefined) {
    fields.is_active = Boolean(body.is_active);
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
    if (body[key] !== undefined) {
      const val = Math.round(Number(body[key]));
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

  if (body.base_duration_mins !== undefined) {
    const val = Math.round(Number(body.base_duration_mins));
    if (!Number.isFinite(val) || val <= 0) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'base_duration_mins must be greater than zero.'
      );
    }
    fields.base_duration_mins = val;
  }

  return withTransaction(() => {
    const updated = serviceRepository.updateService(serviceId, fields);
    auditRepository.recordAuditLog({
      actorUserId: actorUser.id,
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
}

export function updateAddon({ rawAddonId, actorUser, body = {} }) {
  const addonId = parseId(rawAddonId, 'Add-on');
  const existing = serviceRepository.findAddonById(addonId);
  if (!existing) {
    throw new AppError(404, 'ADDON_NOT_FOUND', 'Service add-on not found.');
  }

  const fields = {};
  if (body.name !== undefined) {
    if (!String(body.name).trim()) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Add-on name cannot be empty.');
    }
    fields.name = String(body.name).trim();
  }
  if (body.description !== undefined) {
    fields.description = String(body.description).trim();
  }
  if (body.is_active !== undefined) {
    fields.is_active = Boolean(body.is_active);
  }
  if (body.price_pence !== undefined) {
    const val = Math.round(Number(body.price_pence));
    if (!Number.isFinite(val) || val < 0) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'price_pence must be a non-negative integer.'
      );
    }
    fields.price_pence = val;
  }
  if (body.extra_duration_mins !== undefined) {
    const val = Math.round(Number(body.extra_duration_mins));
    if (!Number.isFinite(val) || val < 0) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'extra_duration_mins must be a non-negative integer.'
      );
    }
    fields.extra_duration_mins = val;
  }

  return withTransaction(() => {
    const updated = serviceRepository.updateAddon(addonId, fields);
    auditRepository.recordAuditLog({
      actorUserId: actorUser.id,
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
}

export function getSettings() {
  return serviceRepository.getSettings();
}

export function updateSettings({ actorUser, body = {} }) {
  const payload =
    body.settings && typeof body.settings === 'object' ? body.settings : body;

  const current = serviceRepository.getSettings();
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

  return withTransaction(() => {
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
        serviceRepository.upsertSetting(key, merged[key]);
      }
    }
    const afterSettings = serviceRepository.getSettings();
    auditRepository.recordAuditLog({
      actorUserId: actorUser.id,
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
}

export function getFinancials(query = {}) {
  return reportingService.computeFinancialData({
    status: query.status,
    dateFrom: query.dateFrom,
    dateTo: query.dateTo,
    search: query.search
  });
}

export async function refundPaymentById({
  rawPaymentId,
  body = {},
  rawIdempotencyKey = null,
  actorUser
}) {
  const paymentId = parseId(rawPaymentId, 'Payment');
  const idempotencyKey =
    idempotencyRepository.normalizeIdempotencyKey(rawIdempotencyKey);
  const reason = body.reason
    ? String(body.reason).trim()
    : 'Manager manual refund';

  let amountPence;
  const rawPence = body.amount_pence ?? body.amountPence;
  const rawGbp = body.amount_gbp ?? body.amountGbp;

  if (rawPence !== undefined && rawPence !== null && rawPence !== '') {
    amountPence = Math.round(Number(rawPence));
  } else if (rawGbp !== undefined && rawGbp !== null && rawGbp !== '') {
    amountPence = Math.round(Number(rawGbp) * 100);
  }

  const expectedVersion = body.expected_version ?? body.expectedVersion;

  return paymentService.issueManualRefund({
    paymentId,
    actorUser,
    amountPence,
    reason,
    expectedVersion,
    idempotencyKey
  });
}

export async function reconcilePayments({ body = {}, actorUser }) {
  const rawMinutes = body.olderThanMinutes ?? body.older_than_minutes;
  let olderThanMinutes = 15;
  if (rawMinutes !== undefined && rawMinutes !== null && rawMinutes !== '') {
    const parsed = Number(rawMinutes);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'olderThanMinutes must be a non-negative number.'
      );
    }
    olderThanMinutes = parsed;
  }

  return paymentService.reconcileStaleStripePayments({
    actorUser,
    olderThanMinutes
  });
}

export function listReports(query = {}) {
  return reportingService.listJobReports({
    reportType: query.reportType ?? query.report_type ?? undefined,
    severity: query.severity ?? undefined,
    status: query.status ?? undefined,
    cleanerId: query.cleanerId ? parseId(query.cleanerId, 'Cleaner') : undefined,
    bookingId: query.bookingId ? parseId(query.bookingId, 'Booking') : undefined
  });
}

export function updateReportStatus({ rawReportId, body = {}, actorUser }) {
  const reportId = parseId(rawReportId, 'Job report');
  return reportingService.updateJobReportStatus({
    reportId,
    rawStatus: body.status,
    actorUser
  });
}

export async function exportBookings({ query = {}, actorUser }) {
  return reportingService.exportBookingsReport({
    query,
    actorUser,
    parsePositiveId: parseId
  });
}

export async function exportFinancials({ query = {}, actorUser }) {
  return reportingService.exportFinancialsReport({ query, actorUser });
}
