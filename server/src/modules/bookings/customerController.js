import * as bookingService from './bookingService.js';
import * as idempotencyRepository from '../payments/idempotencyRepository.js';
import { AppError, asyncHandler } from '../../middleware/validate.js';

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

export const listCustomerBookings = asyncHandler(async (req, res) => {
  res.json(bookingService.listCustomerBookingsForUser(req.user.id));
});

export const getCustomerBooking = asyncHandler(async (req, res) => {
  const bookingId = parseBookingId(req.params.id);
  const booking = bookingService.getCustomerBookingById(bookingId, req.user.id);
  res.json({ booking });
});

export const cancelCustomerBooking = asyncHandler(async (req, res) => {
  const bookingId = parseBookingId(req.params.id);
  const idempotencyKey = idempotencyRepository.normalizeIdempotencyKey(
    extractIdempotencyKey(req)
  );
  const reason = String(req.body?.reason ?? '').trim();
  const expectedVersion =
    req.body?.expected_version ?? req.body?.expectedVersion;

  const result = await bookingService.cancelCustomerBookingById({
    bookingId,
    customerUser: req.user,
    reason,
    idempotencyKey,
    expectedVersion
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

  const booking = await bookingService.rescheduleCustomerBookingById({
    bookingId,
    customerUser: req.user,
    scheduledDate,
    scheduledTime,
    reason,
    expectedVersion
  });

  res.json({ booking });
});
