import { env, isPlaceholderSecret } from '../config/env.js';
import * as serviceModel from '../models/serviceModel.js';
import * as bookingModel from '../models/bookingModel.js';
import * as paymentModel from '../models/paymentModel.js';
import * as jobReportModel from '../models/jobReportModel.js';
import * as idempotencyModel from '../models/idempotencyModel.js';
import * as pricingService from '../services/pricingService.js';
import * as paymentService from '../services/paymentService.js';
import * as policyService from '../services/policyService.js';
import * as workflowService from '../services/workflowService.js';
import { guestReferenceTracker } from '../middleware/rateLimit.js';
import { signUploadUrl } from '../utils/uploadUrls.js';
import { parseLondonDateTime } from '../utils/londonTime.js';
import {
  AppError,
  asyncHandler,
  isValidUkPostcode,
  normalizeUkPostcode
} from '../middleware/validate.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const CUSTOMER_SAFE_EVENT_METADATA_KEYS = new Set([
  'reference_code',
  'total_price_pence',
  'amount_pence',
  'card_last4',
  'cleaner_name',
  'previous_date',
  'previous_time',
  'scheduled_date',
  'scheduled_time',
  'refund_percent',
  'refund_amount_pence',
  'report_type',
  'title',
  'has_photo'
]);

function extractIdempotencyKey(req) {
  const primary = req.get('Idempotency-Key');
  if (primary !== undefined) return primary;
  const secondary = req.get('X-Idempotency-Key');
  if (secondary !== undefined) return secondary;
  return null;
}

export function sanitizeEventForCustomer(event) {
  const rawMetadata =
    event?.metadata && typeof event.metadata === 'object' ? event.metadata : {};
  const safeMetadata = {};
  for (const key of CUSTOMER_SAFE_EVENT_METADATA_KEYS) {
    if (rawMetadata[key] !== undefined && rawMetadata[key] !== null) {
      safeMetadata[key] = rawMetadata[key];
    }
  }

  return {
    id: event.id,
    booking_id: event.booking_id,
    actor_role: event.actor_role,
    event_type: event.event_type,
    from_status: event.from_status,
    to_status: event.to_status,
    metadata: safeMetadata,
    created_at: event.created_at
  };
}

export function sanitizeReportForCustomer(report) {
  return {
    id: report.id,
    booking_id: report.booking_id,
    report_type: report.report_type,
    title: report.title,
    notes: report.notes ?? '',
    photo_url: report.photo_url ? signUploadUrl(report.photo_url) : null,
    status: report.status,
    cleaner_name: report.cleaner_name ?? null,
    created_at: report.created_at
  };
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

const CUSTOMER_HIDDEN_EVENT_TYPES = new Set([
  'issue_reported',
  'job_report_updated'
]);

export function enrichCustomerBooking(row, { includeEvents = false } = {}) {
  if (!row) return null;
  const view = bookingModel.toCustomerBookingView(row);
  const completionReports = jobReportModel
    .listReportsByBooking(row.id)
    .filter((r) => r.report_type === 'completion')
    .map(sanitizeReportForCustomer);

  const enriched = {
    ...view,
    reports: completionReports,
    completion_reports: completionReports,
    policy_preview: policyService.evaluateCancellationPolicy(row),
    reschedule_preview: policyService.evaluateReschedulePolicy(row)
  };

  if (includeEvents) {
    enriched.events = bookingModel
      .listBookingEvents(row.id)
      .filter((ev) => !CUSTOMER_HIDDEN_EVENT_TYPES.has(ev.event_type))
      .map(sanitizeEventForCustomer);
  }

  return enriched;
}

export const getCatalog = asyncHandler(async (_req, res) => {
  const services = serviceModel.listServices({ activeOnly: true });
  const addons = serviceModel.listAddons({ activeOnly: true });
  const policy = policyService.getPolicyRules();
  const paymentMode = paymentService.getPaymentMode();
  const rawPublishableKey = String(
    process.env.STRIPE_PUBLISHABLE_KEY || env.stripePublishableKey || ''
  ).trim();
  const stripePublishableKey =
    paymentMode === 'stripe' &&
    rawPublishableKey &&
    !isPlaceholderSecret(rawPublishableKey)
      ? rawPublishableKey
      : null;

  res.json({
    services,
    addons,
    policy,
    paymentMode,
    ...(paymentMode === 'stripe' ? { stripePublishableKey } : {})
  });
});

export const getCheckoutStatus = asyncHandler(async (req, res) => {
  const sessionId = String(
    req.query?.session_id ?? req.query?.sessionId ?? ''
  ).trim();
  if (!sessionId) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Query parameter session_id is required.'
    );
  }

  const payment = paymentModel.findPaymentByCheckoutSessionId(sessionId);
  if (!payment) {
    throw new AppError(
      404,
      'BOOKING_NOT_FOUND',
      'No checkout session found for that identifier.'
    );
  }

  const booking = bookingModel.findBookingById(payment.booking_id);
  if (!booking) {
    throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  }

  res.json({
    reference_code: booking.reference_code,
    booking_status: booking.status,
    payment_status: payment.status,
    settled: payment.status === 'succeeded' && booking.status !== 'pending'
  });
});

export const computeQuote = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const hasService =
    (body.serviceId !== undefined && body.serviceId !== null && body.serviceId !== '') ||
    (body.service_id !== undefined && body.service_id !== null && body.service_id !== '') ||
    Boolean(body.serviceSlug || body.service_slug);

  if (!hasService) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Please select a cleaning service to calculate a quote.'
    );
  }

  const numericChecks = [
    ['bedrooms', body.bedrooms, 0, 30],
    ['bathrooms', body.bathrooms, 0, 30],
    ['squareFootage', body.squareFootage ?? body.square_footage, 0, 100000]
  ];
  for (const [field, val, min, max] of numericChecks) {
    if (val !== undefined && val !== null && val !== '') {
      const parsed =
        typeof val === 'boolean' || (typeof val === 'string' && val.trim() === '')
          ? Number.NaN
          : Number(val);
      if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          `Field "${field}" must be an integer between ${min} and ${max}.`
        );
      }
    }
  }

  const quote = pricingService.calculateQuote(body);
  res.json({ quote });
});

export const createPublicBooking = asyncHandler(async (req, res) => {
  const idempotencyKey = idempotencyModel.normalizeIdempotencyKey(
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

  const result = await workflowService.createAndPayBooking({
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
      booking: bookingModel.toCustomerBookingView(result.booking),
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

  const booking = bookingModel.findGuestBooking(referenceCode, email);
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
    booking: enrichCustomerBooking(booking, { includeEvents: true })
  });
});

export const cancelGuestBooking = asyncHandler(async (req, res) => {
  const idempotencyKey = idempotencyModel.normalizeIdempotencyKey(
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

  const booking = bookingModel.findGuestBooking(referenceCode, email);
  if (!booking) {
    guestReferenceTracker.recordFailure(referenceCode);
    throw new AppError(
      404,
      'BOOKING_NOT_FOUND',
      'No booking was found matching that reference code and email address.'
    );
  }
  guestReferenceTracker.reset(referenceCode);

  const result = await workflowService.cancelBooking({
    bookingId: booking.id,
    actorRole: 'guest',
    guestEmail: email,
    reason,
    idempotencyKey,
    idempotencyScope: `booking:cancel:${booking.reference_code}`,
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

  const booking = bookingModel.findGuestBooking(referenceCode, email);
  if (!booking) {
    guestReferenceTracker.recordFailure(referenceCode);
    throw new AppError(
      404,
      'BOOKING_NOT_FOUND',
      'No booking was found matching that reference code and email address.'
    );
  }
  guestReferenceTracker.reset(referenceCode);

  const { booking: updated } = await workflowService.rescheduleBooking({
    bookingId: booking.id,
    actorRole: 'guest',
    guestEmail: email,
    scheduledDate,
    scheduledTime,
    reason,
    expectedVersion
  });

  res.json({
    booking: enrichCustomerBooking(updated, { includeEvents: true })
  });
});
