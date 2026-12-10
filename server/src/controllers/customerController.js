import * as bookingModel from '../models/bookingModel.js';
import * as idempotencyModel from '../models/idempotencyModel.js';
import * as workflowService from '../services/workflowService.js';
import { enrichCustomerBooking } from './publicBookingController.js';
import {
  AppError,
  asyncHandler,
  isValidDateString,
  isValidTimeString
} from '../middleware/validate.js';

const PAST_STATUSES = new Set(['completed', 'cancelled']);

function extractIdempotencyKey(req) {
  const primary = req.get('Idempotency-Key');
  if (primary !== undefined) return primary;
  const secondary = req.get('X-Idempotency-Key');
  if (secondary !== undefined) return secondary;
  return null;
}

function parseBookingId(rawId) {
  const bookingId = Number(rawId);
  if (!Number.isInteger(bookingId) || bookingId <= 0) {
    throw new AppError(400, 'INVALID_ID', 'Invalid booking identifier.');
  }
  return bookingId;
}

function assertCustomerOwnsBooking(rawId, customerId) {
  const bookingId = parseBookingId(rawId);

  const booking = bookingModel.findBookingById(bookingId);
  if (!booking) {
    throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  }

  if (booking.customer_id !== customerId) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'You do not have permission to access this booking.'
    );
  }

  return booking;
}

export const listCustomerBookings = asyncHandler(async (req, res) => {
  const rows = bookingModel.listBookings({ customerId: req.user.id });
  const bookings = rows.map((row) =>
    enrichCustomerBooking(row, { includeEvents: false })
  );

  const upcoming = bookings.filter((b) => !PAST_STATUSES.has(b.status));
  const past = bookings
    .filter((b) => PAST_STATUSES.has(b.status))
    .sort((a, b) => {
      if (a.scheduled_date === b.scheduled_date) {
        return String(b.scheduled_time).localeCompare(String(a.scheduled_time));
      }
      return String(b.scheduled_date).localeCompare(String(a.scheduled_date));
    });

  res.json({
    upcoming,
    past,
    bookings
  });
});

export const getCustomerBooking = asyncHandler(async (req, res) => {
  const booking = assertCustomerOwnsBooking(req.params.id, req.user.id);
  res.json({
    booking: enrichCustomerBooking(booking, { includeEvents: true })
  });
});

export const cancelCustomerBooking = asyncHandler(async (req, res) => {
  const bookingId = parseBookingId(req.params.id);
  const idempotencyKey = idempotencyModel.normalizeIdempotencyKey(
    extractIdempotencyKey(req)
  );
  const reason = String(req.body?.reason ?? '').trim();
  const expectedVersion =
    req.body?.expected_version ?? req.body?.expectedVersion;

  const result = await workflowService.cancelBooking({
    bookingId,
    actorRole: 'customer',
    actorUser: req.user,
    reason,
    idempotencyKey,
    idempotencyScope: `booking:cancel:${bookingId}`,
    expectedVersion,
    formatResponse: ({ booking: updated, refund }) => ({
      booking: enrichCustomerBooking(updated, { includeEvents: true }),
      refund
    })
  });

  if (result.replayed) {
    res.set('X-Idempotency-Replayed', 'true');
    return res.status(result.statusCode || 200).json(result.responseBody);
  }

  res.json(result.responseBody);
});

export const rescheduleCustomerBooking = asyncHandler(async (req, res) => {
  const bookingId = parseBookingId(req.params.id);
  const scheduledDate = String(
    req.body?.scheduledDate ?? req.body?.scheduled_date ?? ''
  ).trim();
  const scheduledTime = String(
    req.body?.scheduledTime ?? req.body?.scheduled_time ?? ''
  ).trim();
  const reason = String(req.body?.reason ?? '').trim();
  const expectedVersion =
    req.body?.expected_version ?? req.body?.expectedVersion;

  if (!isValidDateString(scheduledDate)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Please provide a valid scheduled date (YYYY-MM-DD).'
    );
  }
  if (!isValidTimeString(scheduledTime)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Please provide a valid scheduled time (HH:MM).'
    );
  }

  const { booking: updated } = await workflowService.rescheduleBooking({
    bookingId,
    actorRole: 'customer',
    actorUser: req.user,
    scheduledDate,
    scheduledTime,
    reason,
    expectedVersion
  });

  res.json({
    booking: enrichCustomerBooking(updated, { includeEvents: true })
  });
});
