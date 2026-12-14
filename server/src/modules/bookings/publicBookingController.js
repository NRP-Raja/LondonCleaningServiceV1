import * as bookingService from './bookingService.js';
import * as bookingSerializers from './bookingSerializers.js';
import * as idempotencyRepository from '../payments/idempotencyRepository.js';
import { guestReferenceTracker } from '../../middleware/rateLimit.js';
import { parseLondonDateTime } from '../../utils/londonTime.js';
import {
  AppError,
  asyncHandler,
  isValidUkPostcode,
  normalizeUkPostcode
} from '../../middleware/validate.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const {
  sanitizeEventForCustomer,
  sanitizeReportForCustomer,
  enrichCustomerBooking
} = bookingService;

function extractIdempotencyKey(req) {
  const primary = req.get('Idempotency-Key');
  if (primary !== undefined) return primary;
  const secondary = req.get('X-Idempotency-Key');
  if (secondary !== undefined) return secondary;
  return null;
}

function assertGuestReferenceNotLocked(referenceCode, res) {
  const lockoutStatus = guestReferenceTracker.check(referenceCode);
  if (!lockoutStatus.allowed) {
    res.setHeader('Retry-After', String(lockoutStatus.retryAfterSec));
    throw new AppError(
      429,
      'RATE_LIMITED',
      'Too many failed attempts for this booking reference. Please try again shortly.'
    );
  }
}

export const getCatalog = asyncHandler(async (_req, res) => {
  res.json(bookingService.getPublicCatalog());
});

export const getCheckoutStatus = asyncHandler(async (req, res) => {
  const sessionId = req.query?.session_id ?? req.query?.sessionId ?? '';
  res.json(bookingService.getCheckoutStatus(sessionId));
});

export const computeQuote = asyncHandler(async (req, res) => {
  const quote = bookingService.computePublicQuote(req.body || {});
  res.json({ quote });
});

export const createPublicBooking = asyncHandler(async (req, res) => {
  const idempotencyKey = idempotencyRepository.normalizeIdempotencyKey(
    extractIdempotencyKey(req)
  );
  const body = req.body || {};

  const rawPostcode = body.postcode;
  if (!isValidUkPostcode(rawPostcode)) {
    throw new AppError(
      400,
      'INVALID_POSTCODE',
      'Please provide a valid UK postcode (e.g., SW1A 1AA).'
    );
  }
  const postcode = normalizeUkPostcode(rawPostcode);

  const addressLine1 = String(
    body.addressLine1 ?? body.address_line1 ?? ''
  ).trim();
  if (!addressLine1) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Street address (addressLine1) is required.'
    );
  }

  const scheduledDate = String(
    body.scheduledDate ?? body.scheduled_date ?? ''
  ).trim();
  const scheduledTime = String(
    body.scheduledTime ?? body.scheduled_time ?? ''
  ).trim();
  parseLondonDateTime(scheduledDate, scheduledTime);

  const customerUser = req.user?.role === 'customer' ? req.user : null;

  const guestName = String(body.guestName ?? body.guest_name ?? '').trim();
  const guestEmail = String(body.guestEmail ?? body.guest_email ?? '').trim();
  const guestPhone = String(body.guestPhone ?? body.guest_phone ?? '').trim();

  if (!customerUser) {
    if (!guestName) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Full name is required for guest bookings.'
      );
    }
    if (!guestEmail || !EMAIL_REGEX.test(guestEmail)) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'A valid email address is required for guest bookings.'
      );
    }
    if (!guestPhone) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'A contact telephone number is required for guest bookings.'
      );
    }
  }

  const normalizedPayload = {
    ...body,
    addressLine1,
    addressLine2: String(body.addressLine2 ?? body.address_line2 ?? '').trim(),
    city: String(body.city ?? 'London').trim() || 'London',
    postcode,
    scheduledDate,
    scheduledTime,
    cleaningInstructions: String(
      body.cleaningInstructions ?? body.cleaning_instructions ?? ''
    ).trim(),
    guestName: guestName || undefined,
    guestEmail: guestEmail ? guestEmail.toLowerCase() : undefined,
    guestPhone: guestPhone || undefined
  };

  const result = await bookingService.createAndPayBooking({
    customerUser,
    payload: normalizedPayload,
    idempotencyKey,
    clientBaseUrl: req.get('origin') || null
  });

  if (result.replayed) {
    res.set('X-Idempotency-Replayed', 'true');
    return res.status(result.statusCode || 201).json(result.responseBody);
  }

  res.status(201).json(
    result.responseBody || {
      booking: bookingSerializers.toCustomerBookingView(result.booking),
      payment: result.payment
    }
  );
});

export const guestLookup = asyncHandler(async (req, res) => {
  const referenceCode = String(
    req.body?.referenceCode ?? req.body?.reference_code ?? ''
  ).trim();
  const email = String(req.body?.email ?? '').trim().toLowerCase();

  if (!referenceCode || !email || !EMAIL_REGEX.test(email)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Both a booking reference code and a valid email address are required.'
    );
  }

  assertGuestReferenceNotLocked(referenceCode, res);

  const booking = bookingService.findGuestBookingOrThrow(referenceCode, email);
  if (!booking) {
    guestReferenceTracker.recordFailure(referenceCode);
    throw new AppError(
      404,
      'BOOKING_NOT_FOUND',
      'No booking was found matching that reference code and email address.'
    );
  }
  guestReferenceTracker.reset(referenceCode);

  res.json({
    booking: bookingService.enrichCustomerBooking(booking, { includeEvents: true })
  });
});

export const cancelGuestBooking = asyncHandler(async (req, res) => {
  const idempotencyKey = idempotencyRepository.normalizeIdempotencyKey(
    extractIdempotencyKey(req)
  );
  const referenceCode = String(req.params.reference || '').trim();
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  const reason = String(req.body?.reason ?? '').trim();
  const expectedVersion =
    req.body?.expected_version ?? req.body?.expectedVersion;

  if (!referenceCode || !email || !EMAIL_REGEX.test(email)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'A valid email address is required to verify and cancel a guest booking.'
    );
  }

  assertGuestReferenceNotLocked(referenceCode, res);

  const booking = bookingService.findGuestBookingOrThrow(referenceCode, email);
  if (!booking) {
    guestReferenceTracker.recordFailure(referenceCode);
    throw new AppError(
      404,
      'BOOKING_NOT_FOUND',
      'No booking was found matching that reference code and email address.'
    );
  }
  guestReferenceTracker.reset(referenceCode);

  const result = await bookingService.cancelBooking({
    bookingId: booking.id,
    actorRole: 'guest',
    guestEmail: email,
    reason,
    idempotencyKey,
    idempotencyScope: `booking:cancel:${booking.reference_code}`,
    expectedVersion,
    formatResponse: ({ booking: updated, refund }) => ({
      booking: bookingService.enrichCustomerBooking(updated, { includeEvents: true }),
      refund
    })
  });

  if (result.replayed) {
    res.set('X-Idempotency-Replayed', 'true');
    return res.status(result.statusCode || 200).json(result.responseBody);
  }

  res.json(result.responseBody);
});

export const rescheduleGuestBooking = asyncHandler(async (req, res) => {
  const referenceCode = String(req.params.reference || '').trim();
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  const scheduledDate = String(
    req.body?.scheduledDate ?? req.body?.scheduled_date ?? ''
  ).trim();
  const scheduledTime = String(
    req.body?.scheduledTime ?? req.body?.scheduled_time ?? ''
  ).trim();
  const reason = String(req.body?.reason ?? '').trim();
  const expectedVersion =
    req.body?.expected_version ?? req.body?.expectedVersion;

  if (!referenceCode || !email || !EMAIL_REGEX.test(email)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'A valid email address is required to verify and reschedule a guest booking.'
    );
  }
  parseLondonDateTime(scheduledDate, scheduledTime);

  assertGuestReferenceNotLocked(referenceCode, res);

  const booking = bookingService.findGuestBookingOrThrow(referenceCode, email);
  if (!booking) {
    guestReferenceTracker.recordFailure(referenceCode);
    throw new AppError(
      404,
      'BOOKING_NOT_FOUND',
      'No booking was found matching that reference code and email address.'
    );
  }
  guestReferenceTracker.reset(referenceCode);

  const { booking: updated } = await bookingService.rescheduleBooking({
    bookingId: booking.id,
    actorRole: 'guest',
    guestEmail: email,
    scheduledDate,
    scheduledTime,
    reason,
    expectedVersion
  });

  res.json({
    booking: bookingService.enrichCustomerBooking(updated, { includeEvents: true })
  });
});
