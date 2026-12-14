import crypto from 'node:crypto';
import { withTransaction } from '../../config/db.js';
import { env, isPlaceholderSecret } from '../../config/env.js';
import {
  AppError,
  isValidDateString,
  isValidTimeString,
  isValidUkPostcode,
  normalizeUkPostcode
} from '../../middleware/validate.js';
import { signUploadUrl } from '../../utils/uploadUrls.js';
import { parseLondonDateTime } from '../../utils/londonTime.js';
import * as bookingRepository from './bookingRepository.js';
import * as bookingSerializers from './bookingSerializers.js';
import * as userRepository from '../auth/userRepository.js';
import * as serviceRepository from '../scheduling/serviceRepository.js';
import * as availabilityRepository from '../scheduling/availabilityRepository.js';
import * as pricingService from '../scheduling/pricingService.js';
import * as policyService from '../scheduling/policyService.js';
import * as paymentRepository from '../payments/paymentRepository.js';
import * as idempotencyRepository from '../payments/idempotencyRepository.js';
import * as paymentService from '../payments/paymentService.js';
import * as assignmentRepository from '../assignments/assignmentRepository.js';
import { reconcileCleanerAvailabilityAfterLeavingActiveJob } from '../assignments/assignmentService.js';
import * as auditRepository from '../audit/auditRepository.js';
import * as notificationService from '../notifications/notificationService.js';
import * as jobReportRepository from '../reporting/jobReportRepository.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PAST_STATUSES = new Set(['completed', 'cancelled']);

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

const CUSTOMER_HIDDEN_EVENT_TYPES = new Set([
  'issue_reported',
  'job_report_updated'
]);

function parseBoundedInteger(raw, defaultValue, field, min, max) {
  if (raw === undefined || raw === null || raw === '') {
    return defaultValue;
  }
  if (
    typeof raw === 'boolean' ||
    (typeof raw === 'string' && raw.trim() === '')
  ) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Field "${field}" must be an integer between ${min} and ${max}.`
    );
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Field "${field}" must be an integer between ${min} and ${max}.`
    );
  }
  return num;
}

function parseOptionalExpectedVersion(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1) {
    throw new AppError(
      400,
      'INVALID_VERSION',
      'expected_version must be a positive integer.'
    );
  }
  return num;
}

function buildSafeBookingSnapshot(booking) {
  if (!booking) return null;
  return {
    id: booking.id,
    reference_code: booking.reference_code,
    status: booking.status,
    version: Number(booking.version ?? 1),
    cleaner_id: booking.cleaner_id ?? null,
    cleaner_acknowledged: Boolean(booking.cleaner_acknowledged),
    acknowledged_at: booking.acknowledged_at ?? null,
    on_the_way_at: booking.on_the_way_at ?? null,
    started_at: booking.started_at ?? null,
    completed_at: booking.completed_at ?? null,
    scheduled_date: booking.scheduled_date,
    scheduled_time: booking.scheduled_time,
    original_scheduled_date:
      booking.original_scheduled_date ?? booking.scheduled_date,
    original_scheduled_time:
      booking.original_scheduled_time ?? booking.scheduled_time,
    reschedule_count: Number(booking.reschedule_count ?? 0),
    cancellation_reason: booking.cancellation_reason ?? null
  };
}

function buildSafePaymentSnapshot(payment) {
  if (!payment) return null;
  return {
    id: payment.id,
    booking_id: payment.booking_id,
    status: payment.status,
    amount_pence: Number(payment.amount_pence ?? 0),
    refunded_amount_pence: Number(payment.refunded_amount_pence ?? 0),
    version: Number(payment.version ?? 1)
  };
}

function assertBookingAccess({ booking, actorRole, actorUser, guestEmail }) {
  const role = actorRole || actorUser?.role;
  if (role === 'manager') {
    if (actorUser && actorUser.role !== 'manager') {
      throw new AppError(403, 'FORBIDDEN', 'Manager permissions required.');
    }
    return 'manager';
  }

  if (role === 'customer') {
    if (
      !actorUser ||
      actorUser.role !== 'customer' ||
      Number(booking.customer_id) !== Number(actorUser.id)
    ) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'You do not have permission to modify this booking.'
      );
    }
    return 'customer';
  }

  if (role === 'guest') {
    if (!Boolean(booking.is_guest) || booking.customer_id !== null) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'Guest access is not permitted for this booking.'
      );
    }
    const expectedEmail = String(booking.guest_email || '')
      .trim()
      .toLowerCase();
    const providedEmail = String(guestEmail || '').trim().toLowerCase();
    if (!expectedEmail || !providedEmail || expectedEmail !== providedEmail) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'Booking email verification failed.'
      );
    }
    return 'guest';
  }

  throw new AppError(403, 'FORBIDDEN', 'Unauthorized actor role.');
}

function parseCardExpiry(payload) {
  let expiryMonth = payload.expiryMonth ?? payload.expiry_month ?? payload.card?.expiryMonth;
  let expiryYear = payload.expiryYear ?? payload.expiry_year ?? payload.card?.expiryYear;

  if ((expiryMonth === undefined || expiryYear === undefined) && payload.expiry) {
    const parts = String(payload.expiry).trim().split('/');
    if (parts.length === 2) {
      expiryMonth = parts[0].trim();
      expiryYear = parts[1].trim();
    }
  }

  return { expiryMonth, expiryYear };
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

export function enrichCustomerBooking(row, { includeEvents = false } = {}) {
  if (!row) return null;
  const view = bookingSerializers.toCustomerBookingView(row);
  const completionReports = jobReportRepository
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
    enriched.events = bookingRepository
      .listBookingEvents(row.id)
      .filter((ev) => !CUSTOMER_HIDDEN_EVENT_TYPES.has(ev.event_type))
      .map(sanitizeEventForCustomer);
  }

  return enriched;
}

export function getPublicCatalog() {
  const services = serviceRepository.listServices({ activeOnly: true });
  const addons = serviceRepository.listAddons({ activeOnly: true });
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

  return {
    services,
    addons,
    policy,
    paymentMode,
    ...(paymentMode === 'stripe' ? { stripePublishableKey } : {})
  };
}

export function getCheckoutStatus(rawSessionId) {
  const sessionId = String(rawSessionId ?? '').trim();
  if (!sessionId) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Query parameter session_id is required.'
    );
  }

  const payment = paymentRepository.findPaymentByCheckoutSessionId(sessionId);
  if (!payment) {
    throw new AppError(
      404,
      'BOOKING_NOT_FOUND',
      'No checkout session found for that identifier.'
    );
  }

  const booking = bookingRepository.findBookingById(payment.booking_id);
  if (!booking) {
    throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  }

  return {
    reference_code: booking.reference_code,
    booking_status: booking.status,
    payment_status: payment.status,
    settled: payment.status === 'succeeded' && booking.status !== 'pending'
  };
}

export function computePublicQuote(body = {}) {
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

  return pricingService.calculateQuote(body);
}

export async function createAndPayBooking({
  customerUser = null,
  payload = {},
  idempotencyKey = null,
  idempotencyScope = null,
  clientBaseUrl = null
}) {
  const normalizedKey = idempotencyRepository.normalizeIdempotencyKey(idempotencyKey);
  const scope =
    idempotencyScope || `booking:create:${customerUser?.id ?? 'guest'}`;

  const bedrooms = parseBoundedInteger(payload.bedrooms, 1, 'bedrooms', 0, 30);
  const bathrooms = parseBoundedInteger(payload.bathrooms, 1, 'bathrooms', 0, 30);
  const squareFootage = parseBoundedInteger(
    payload.squareFootage ?? payload.square_footage,
    0,
    'squareFootage',
    0,
    100000
  );

  const quote = pricingService.calculateQuote({
    ...payload,
    bedrooms,
    bathrooms,
    squareFootage
  });

  const addressLine1 = String(
    payload.addressLine1 ?? payload.address_line1 ?? ''
  ).trim();
  const addressLine2 = String(
    payload.addressLine2 ?? payload.address_line2 ?? ''
  ).trim();
  const city = String(payload.city ?? 'London').trim() || 'London';
  const rawPostcode = payload.postcode;

  if (!addressLine1) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Property street address (addressLine1) is required.'
    );
  }
  if (!isValidUkPostcode(rawPostcode)) {
    throw new AppError(
      400,
      'INVALID_POSTCODE',
      'Please enter a valid London or UK postcode (e.g., SW1X 8HT).'
    );
  }
  const postcode = normalizeUkPostcode(rawPostcode);

  const scheduledDate = String(
    payload.scheduledDate ?? payload.scheduled_date ?? ''
  ).trim();
  const scheduledTime = String(
    payload.scheduledTime ?? payload.scheduled_time ?? ''
  ).trim();

  const scheduledAt = parseLondonDateTime(scheduledDate, scheduledTime);
  if (Number.isNaN(scheduledAt.getTime()) || scheduledAt <= new Date()) {
    throw new AppError(
      400,
      'PAST_SCHEDULE',
      'Scheduled appointment date and time must be in the future.'
    );
  }

  const isGuest = !customerUser;
  let guestName = null;
  let guestEmail = null;
  let guestPhone = null;

  if (isGuest) {
    guestName = String(payload.guestName ?? payload.guest_name ?? '').trim();
    guestEmail = String(payload.guestEmail ?? payload.guest_email ?? '')
      .trim()
      .toLowerCase();
    guestPhone = String(payload.guestPhone ?? payload.guest_phone ?? '').trim();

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
        'Contact phone number is required for guest bookings.'
      );
    }
  }

  const cleaningInstructions = String(
    payload.cleaningInstructions ?? payload.cleaning_instructions ?? ''
  ).trim();

  const paymentMode = paymentService.getPaymentMode();
  const cardNumber =
    payload.cardNumber ?? payload.card_number ?? payload.card?.number;
  const { expiryMonth, expiryYear } = parseCardExpiry(payload);
  const cvc = payload.cvc ?? payload.card?.cvc;

  const requestHash = normalizedKey
    ? idempotencyRepository.computeRequestHash({
        paymentMode,
        customerId: customerUser ? customerUser.id : null,
        serviceId: quote.service.id,
        bedrooms: quote.bedrooms,
        bathrooms: quote.bathrooms,
        squareFootage: quote.squareFootage,
        addonIds: quote.addons.map((a) => a.id).sort((a, b) => a - b),
        addressLine1,
        addressLine2,
        city,
        postcode,
        scheduledDate,
        scheduledTime,
        cleaningInstructions,
        guestName,
        guestEmail,
        guestPhone,
        ...(paymentMode === 'simulated'
          ? {
              cardNumber,
              expiryMonth: expiryMonth !== undefined ? Number(expiryMonth) : null,
              expiryYear: expiryYear !== undefined ? Number(expiryYear) : null
            }
          : {})
      })
    : null;

  if (paymentMode === 'simulated') {
    const txResult = withTransaction(() => {
      if (normalizedKey) {
        const existing = idempotencyRepository.findValidIdempotencyRecord(
          scope,
          normalizedKey
        );
        if (existing) {
          if (existing.request_hash !== requestHash) {
            throw new AppError(
              409,
              'IDEMPOTENCY_KEY_CONFLICT',
              'This Idempotency-Key was already used with a different booking payload.'
            );
          }
          return {
            replayed: true,
            statusCode: existing.status_code,
            responseBody: existing.response_body
          };
        }
      }

      const pendingBooking = bookingRepository.createBooking({
        customerId: customerUser ? customerUser.id : null,
        isGuest: isGuest ? 1 : 0,
        guestName,
        guestEmail,
        guestPhone,
        serviceId: quote.service.id,
        status: 'pending',
        bedrooms: quote.bedrooms,
        bathrooms: quote.bathrooms,
        squareFootage: quote.squareFootage,
        addonsJson: JSON.stringify(quote.addons),
        addressLine1,
        addressLine2,
        city,
        postcode,
        scheduledDate,
        scheduledTime,
        estimatedDurationMins: quote.estimatedDurationMins,
        cleaningInstructions,
        subtotalPence: quote.subtotalPence,
        vatPence: quote.vatPence,
        totalPricePence: quote.totalPricePence
      });

      const intent = paymentService.createPaymentIntent({
        amountPence: quote.totalPricePence,
        currency: 'GBP',
        cardNumber,
        expiryMonth,
        expiryYear,
        cvc
      });

      const createdPayment = paymentRepository.createPayment({
        bookingId: pendingBooking.id,
        provider: intent.provider,
        providerPaymentId: intent.providerPaymentId,
        amountPence: intent.amountPence,
        currency: intent.currency,
        status: intent.status,
        cardBrand: intent.cardBrand,
        cardLast4: intent.cardLast4,
        settledAt: new Date().toISOString()
      });

      const confirmedBooking = bookingRepository.updateBooking(
        pendingBooking.id,
        { status: 'confirmed' },
        { expectedVersion: pendingBooking.version, expectedStatus: 'pending' }
      );

      const actorRole = customerUser ? customerUser.role : 'guest';
      const actorUserId = customerUser ? customerUser.id : null;

      bookingRepository.addBookingEvent({
        bookingId: pendingBooking.id,
        actorUserId,
        actorRole,
        eventType: 'booking_created',
        fromStatus: null,
        toStatus: 'pending',
        metadata: {
          reference_code: pendingBooking.reference_code,
          total_price_pence: quote.totalPricePence
        }
      });

      bookingRepository.addBookingEvent({
        bookingId: pendingBooking.id,
        actorUserId,
        actorRole,
        eventType: 'payment_confirmed',
        fromStatus: 'pending',
        toStatus: 'confirmed',
        metadata: {
          provider_payment_id: createdPayment.provider_payment_id,
          amount_pence: createdPayment.amount_pence,
          card_last4: createdPayment.card_last4
        }
      });

      const responseBody = {
        booking: bookingSerializers.toCustomerBookingView(confirmedBooking),
        payment: createdPayment
      };

      if (normalizedKey) {
        idempotencyRepository.saveIdempotencyRecord({
          scope,
          key: normalizedKey,
          requestHash,
          statusCode: 201,
          responseBody
        });
      }

      return {
        replayed: false,
        statusCode: 201,
        booking: confirmedBooking,
        payment: createdPayment,
        responseBody
      };
    });

    if (txResult.replayed) {
      return {
        booking: txResult.responseBody?.booking ?? null,
        payment: txResult.responseBody?.payment ?? null,
        statusCode: txResult.statusCode,
        responseBody: txResult.responseBody,
        replayed: true
      };
    }

    notificationService.notifyBookingConfirmed(txResult.booking, txResult.payment);
    notificationService.notifyManagersNewBooking(txResult.booking);

    return {
      booking: txResult.booking,
      payment: txResult.payment,
      statusCode: txResult.statusCode,
      responseBody: txResult.responseBody,
      replayed: false
    };
  }

  // Stripe Checkout mode:
  // tx1 creates pending booking + pending payment -> external Stripe API call -> tx2 saves session ID
  const tx1Result = withTransaction(() => {
    if (normalizedKey) {
      const existing = idempotencyRepository.findValidIdempotencyRecord(
        scope,
        normalizedKey
      );
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
            'This Idempotency-Key was already used with a different booking payload.'
          );
        }
        return {
          replayed: true,
          statusCode: existing.status_code,
          responseBody: existing.response_body
        };
      }
    }

    const pendingBooking = bookingRepository.createBooking({
      customerId: customerUser ? customerUser.id : null,
      isGuest: isGuest ? 1 : 0,
      guestName,
      guestEmail,
      guestPhone,
      serviceId: quote.service.id,
      status: 'pending',
      bedrooms: quote.bedrooms,
      bathrooms: quote.bathrooms,
      squareFootage: quote.squareFootage,
      addonsJson: JSON.stringify(quote.addons),
      addressLine1,
      addressLine2,
      city,
      postcode,
      scheduledDate,
      scheduledTime,
      estimatedDurationMins: quote.estimatedDurationMins,
      cleaningInstructions,
      subtotalPence: quote.subtotalPence,
      vatPence: quote.vatPence,
      totalPricePence: quote.totalPricePence
    });

    const pendingPaymentId = `stripe_pending_${pendingBooking.reference_code}_${crypto
      .randomBytes(6)
      .toString('hex')}`;
    const pendingPayment = paymentRepository.createPayment({
      bookingId: pendingBooking.id,
      provider: 'stripe',
      providerPaymentId: pendingPaymentId,
      paymentIntentStatus: 'requires_payment_method',
      amountPence: quote.totalPricePence,
      currency: 'GBP',
      status: 'pending'
    });

    const actorRole = customerUser ? customerUser.role : 'guest';
    const actorUserId = customerUser ? customerUser.id : null;
    bookingRepository.addBookingEvent({
      bookingId: pendingBooking.id,
      actorUserId,
      actorRole,
      eventType: 'booking_created',
      fromStatus: null,
      toStatus: 'pending',
      metadata: {
        reference_code: pendingBooking.reference_code,
        total_price_pence: quote.totalPricePence,
        payment_mode: 'stripe'
      }
    });

    return {
      replayed: false,
      pendingBooking,
      pendingPayment
    };
  });

  if (tx1Result.replayed) {
    return {
      booking: tx1Result.responseBody?.booking ?? null,
      payment: tx1Result.responseBody?.payment ?? null,
      checkoutUrl: tx1Result.responseBody?.checkoutUrl ?? null,
      checkoutSessionId: tx1Result.responseBody?.checkoutSessionId ?? null,
      requiresPaymentRedirect: Boolean(
        tx1Result.responseBody?.requiresPaymentRedirect
      ),
      statusCode: tx1Result.statusCode,
      responseBody: tx1Result.responseBody,
      replayed: true
    };
  }

  const resolvedClientBase = String(
    process.env.CLIENT_URL || clientBaseUrl || env.clientUrl || 'http://localhost:5173'
  )
    .split(',')[0]
    .trim()
    .replace(/\/+$/, '');
  const successUrl = `${resolvedClientBase}/book?checkout=success&session_id={CHECKOUT_SESSION_ID}`;
  const cancelUrl = `${resolvedClientBase}/book?checkout=cancelled`;

  let session;
  try {
    session = await paymentService.createCheckoutSession({
      booking: tx1Result.pendingBooking,
      amountPence: quote.totalPricePence,
      currency: 'gbp',
      customerEmail: customerUser ? customerUser.email : guestEmail,
      successUrl,
      cancelUrl,
      idempotencyKey: normalizedKey
        ? `checkout_${scope}_${normalizedKey}`
        : `checkout_booking_${tx1Result.pendingBooking.id}`
    });
  } catch (err) {
    withTransaction(() => {
      const latest = paymentRepository.findPaymentById(tx1Result.pendingPayment.id);
      if (latest && latest.status === 'pending') {
        paymentRepository.updatePayment(
          latest.id,
          {
            status: 'failed',
            payment_intent_status: 'checkout_session_failed'
          },
          { expectedVersion: latest.version }
        );
      }
    });
    throw err;
  }

  const tx2Result = withTransaction(() => {
    const latestPayment = paymentRepository.findPaymentById(tx1Result.pendingPayment.id);
    const paymentUpdate = {
      provider_checkout_session_id: session.checkoutSessionId
    };
    if (latestPayment.status === 'pending') {
      paymentUpdate.payment_intent_status = session.paymentIntentStatus || 'unpaid';
    }
    if (
      session.paymentIntentId &&
      String(latestPayment.provider_payment_id || '').startsWith('stripe_pending_')
    ) {
      paymentUpdate.provider_payment_id = session.paymentIntentId;
    }

    const updatedPayment = paymentRepository.updatePayment(
      latestPayment.id,
      paymentUpdate,
      { expectedVersion: latestPayment.version }
    );
    const latestBooking = bookingRepository.findBookingById(tx1Result.pendingBooking.id);

    const responseBody = {
      booking: bookingSerializers.toCustomerBookingView(latestBooking),
      payment: updatedPayment,
      checkoutUrl: session.checkoutUrl,
      checkoutSessionId: session.checkoutSessionId,
      requiresPaymentRedirect: true
    };

    if (normalizedKey) {
      idempotencyRepository.saveIdempotencyRecord({
        scope,
        key: normalizedKey,
        requestHash,
        statusCode: 201,
        responseBody
      });
    }

    return {
      statusCode: 201,
      booking: latestBooking,
      payment: updatedPayment,
      checkoutUrl: session.checkoutUrl,
      checkoutSessionId: session.checkoutSessionId,
      requiresPaymentRedirect: true,
      responseBody
    };
  });

  return {
    ...tx2Result,
    replayed: false
  };
}

function commitCancellationInTx({
  booking,
  payment,
  verifiedRole,
  cleanReason,
  refundPercent,
  refundOutput = null,
  usedManagerOverride,
  actorUser,
  normalizedKey,
  scope,
  requestHash,
  formatResponse,
  expectedBookingVersion,
  expectedPaymentVersion,
  expectedRefundedAmountPence
}) {
  const fromStatus = booking.status;
  const beforeBooking = buildSafeBookingSnapshot(booking);
  const beforePayment = buildSafePaymentSnapshot(payment);
  let txRefund = null;

  if (refundOutput && payment) {
    const existingRefund = paymentRepository.findRefundByProviderRefundId(
      refundOutput.providerRefundId
    );

    const updatedPayment = paymentRepository.updatePayment(
      payment.id,
      {
        status: refundOutput.status,
        refunded_amount_pence: refundOutput.refundedAmountPence,
        refund_reason: refundOutput.refundReason,
        refunded_at: refundOutput.refundedAt
      },
      {
        expectedVersion: expectedPaymentVersion ?? payment.version,
        expectedRefundedAmountPence:
          expectedRefundedAmountPence ?? payment.refunded_amount_pence ?? 0
      }
    );

    const refundRecord =
      existingRefund ||
      paymentRepository.createRefundRecord({
        paymentId: payment.id,
        bookingId: booking.id,
        providerRefundId: refundOutput.providerRefundId,
        amountPence: refundOutput.refundIncrementPence,
        currency: payment.currency || 'GBP',
        reason: refundOutput.refundReason,
        actorUserId: actorUser?.id ?? null,
        actorRole: verifiedRole,
        idempotencyKey: normalizedKey
      });

    txRefund = {
      ...refundOutput,
      refundId: refundRecord.id,
      refundPercent,
      payment: updatedPayment
    };
  }

  const updatedBooking = bookingRepository.updateBooking(
    booking.id,
    {
      status: 'cancelled',
      cancellation_reason: cleanReason || `Cancelled by ${verifiedRole}`,
      cancelled_at: bookingRepository.getSqliteNow()
    },
    {
      expectedVersion: expectedBookingVersion ?? booking.version,
      expectedStatus: booking.status
    }
  );

  assignmentRepository.deactivateActiveAssignment(booking.id, 'booking_cancelled');

  if (booking.cleaner_id) {
    reconcileCleanerAvailabilityAfterLeavingActiveJob(
      booking.cleaner_id,
      booking.id
    );
  }

  bookingRepository.addBookingEvent({
    bookingId: booking.id,
    actorUserId: actorUser?.id ?? null,
    actorRole: verifiedRole,
    eventType: 'booking_cancelled',
    fromStatus,
    toStatus: 'cancelled',
    metadata: {
      reason: cleanReason || null,
      refund_percent: refundPercent,
      refund_amount_pence: txRefund?.refundIncrementPence ?? 0,
      provider_refund_id: txRefund?.providerRefundId ?? null,
      override_refund_percent: usedManagerOverride ? refundPercent : null
    }
  });

  auditRepository.recordAuditLog({
    actorUserId: actorUser?.id ?? null,
    actorRole: verifiedRole,
    action: usedManagerOverride
      ? 'booking.cancel_override_refund'
      : 'booking.cancel',
    targetType: 'booking',
    targetId: booking.id,
    beforeState: {
      booking: beforeBooking,
      payment: beforePayment
    },
    afterState: {
      booking: buildSafeBookingSnapshot(updatedBooking),
      payment: txRefund?.payment
        ? buildSafePaymentSnapshot(txRefund.payment)
        : beforePayment
    },
    reason: cleanReason || null,
    metadata: {
      reference_code: booking.reference_code,
      refund_percent: refundPercent,
      refund_amount_pence: txRefund?.refundIncrementPence ?? 0,
      provider_refund_id: txRefund?.providerRefundId ?? null,
      override_refund_percent: usedManagerOverride ? refundPercent : null
    }
  });

  const finalBooking = bookingRepository.findBookingById(booking.id);
  const responseBody = formatResponse
    ? formatResponse({ booking: finalBooking, refund: txRefund })
    : { booking: finalBooking, refund: txRefund };

  if (normalizedKey) {
    idempotencyRepository.saveIdempotencyRecord({
      scope,
      key: normalizedKey,
      requestHash,
      statusCode: 200,
      responseBody
    });
  }

  return {
    completed: true,
    replayed: false,
    statusCode: 200,
    booking: finalBooking,
    refund: txRefund,
    verifiedRole,
    responseBody
  };
}

export async function cancelBooking({
  bookingId,
  actorRole,
  actorUser = null,
  guestEmail = null,
  reason = '',
  overrideRefundPercent = undefined,
  idempotencyKey = null,
  idempotencyScope = null,
  expectedVersion = undefined,
  formatResponse = null
}) {
  const parsedBookingId = Number(bookingId);
  const normalizedKey = idempotencyRepository.normalizeIdempotencyKey(idempotencyKey);
  const parsedExpectedVersion = parseOptionalExpectedVersion(expectedVersion);
  const cleanReason = String(reason || '').trim();
  const hasOverrideInput =
    overrideRefundPercent !== undefined &&
    overrideRefundPercent !== null &&
    overrideRefundPercent !== '';
  let parsedOverridePct;
  if (hasOverrideInput) {
    parsedOverridePct = Number(overrideRefundPercent);
    if (!Number.isFinite(parsedOverridePct)) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'overrideRefundPercent must be a valid number between 0 and 100.'
      );
    }
  }

  const scope = idempotencyScope || `booking:cancel:${parsedBookingId}`;
  const requestHash = normalizedKey
    ? idempotencyRepository.computeRequestHash({
        bookingId: parsedBookingId,
        actorRole: actorRole || actorUser?.role || null,
        actorUserId: actorUser?.id ?? null,
        guestEmail: guestEmail ? String(guestEmail).trim().toLowerCase() : null,
        reason: cleanReason,
        overrideRefundPercent: hasOverrideInput ? parsedOverridePct : null,
        expectedVersion: parsedExpectedVersion ?? null
      })
    : null;

  const tx1Result = withTransaction(() => {
    const booking = bookingRepository.findBookingById(parsedBookingId);
    if (!booking) {
      throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    }

    const verifiedRole = assertBookingAccess({
      booking,
      actorRole,
      actorUser,
      guestEmail
    });

    if (normalizedKey) {
      const existing = idempotencyRepository.findValidIdempotencyRecord(
        scope,
        normalizedKey
      );
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
            'This Idempotency-Key was already used with a different cancellation payload.'
          );
        }
        return {
          completed: true,
          replayed: true,
          statusCode: existing.status_code,
          responseBody: existing.response_body,
          verifiedRole
        };
      }
    }

    if (
      parsedExpectedVersion !== undefined &&
      Number(booking.version) !== parsedExpectedVersion
    ) {
      throw new AppError(
        409,
        'CONCURRENT_MODIFICATION',
        'Booking was modified concurrently. Please refresh and retry.'
      );
    }

    if (['completed', 'cancelled'].includes(booking.status)) {
      throw new AppError(
        400,
        'INVALID_BOOKING_STATE',
        `Cannot cancel a booking that is already ${booking.status}.`
      );
    }

    const payment = paymentRepository.findPaymentByBookingId(booking.id);
    const paidPence = Number(
      payment?.amount_pence ??
        booking.payment_amount_pence ??
        booking.total_price_pence ??
        0
    );
    const alreadyRefunded = Number(payment?.refunded_amount_pence ?? 0);
    const refundableRemaining = Math.max(0, paidPence - alreadyRefunded);

    let refundPercent = 0;
    let refundAmountPence = 0;
    let usedManagerOverride = false;

    if (verifiedRole === 'customer' || verifiedRole === 'guest') {
      const policy = policyService.evaluateCancellationPolicy(booking);
      if (!policy.allowed) {
        throw new AppError(400, 'POLICY_BLOCKED', policy.reason);
      }
      refundPercent = policy.refundPercent;
      refundAmountPence = Math.min(refundableRemaining, policy.refundAmountPence);
    } else if (hasOverrideInput) {
      usedManagerOverride = true;
      refundPercent = Math.max(0, Math.min(100, parsedOverridePct));
      refundAmountPence = Math.min(
        refundableRemaining,
        Math.round(paidPence * (refundPercent / 100))
      );
    } else {
      const policy = policyService.evaluateCancellationPolicy(booking);
      if (policy.allowed) {
        refundPercent = policy.refundPercent;
        refundAmountPence = Math.min(
          refundableRemaining,
          policy.refundAmountPence
        );
      }
    }

    const canRefund =
      refundAmountPence > 0 &&
      payment &&
      ['succeeded', 'partially_refunded'].includes(payment.status);

    if (canRefund && payment.provider === 'stripe') {
      return {
        completed: false,
        replayed: false,
        booking,
        payment,
        verifiedRole,
        refundPercent,
        refundAmountPence,
        usedManagerOverride
      };
    }

    let refundOutput = null;
    if (canRefund) {
      refundOutput = paymentService.refundPayment({
        payment,
        amountPence: refundAmountPence,
        reason: cleanReason || `Booking cancelled by ${verifiedRole}`
      });
    }

    return commitCancellationInTx({
      booking,
      payment,
      verifiedRole,
      cleanReason,
      refundPercent,
      refundOutput,
      usedManagerOverride,
      actorUser,
      normalizedKey,
      scope,
      requestHash,
      formatResponse,
      expectedBookingVersion: booking.version,
      expectedPaymentVersion: payment?.version,
      expectedRefundedAmountPence: alreadyRefunded
    });
  });

  if (tx1Result.replayed) {
    return {
      booking: tx1Result.responseBody?.booking ?? null,
      refund: tx1Result.responseBody?.refund ?? null,
      replayed: true,
      statusCode: tx1Result.statusCode,
      responseBody: tx1Result.responseBody
    };
  }

  let finalResult = tx1Result;
  if (!tx1Result.completed) {
    const refundOutput = await paymentService.refundPayment({
      payment: tx1Result.payment,
      amountPence: tx1Result.refundAmountPence,
      reason: cleanReason || `Booking cancelled by ${tx1Result.verifiedRole}`,
      idempotencyKey: normalizedKey
        ? `cancel_refund_${parsedBookingId}_${normalizedKey}`
        : `cancel_refund_${parsedBookingId}_v${tx1Result.payment.version}_${tx1Result.refundAmountPence}`
    });

    finalResult = withTransaction(() => {
      const freshBooking = bookingRepository.findBookingById(parsedBookingId);
      if (!freshBooking) {
        throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
      }
      if (['completed', 'cancelled'].includes(freshBooking.status)) {
        throw new AppError(
          409,
          'CONCURRENT_MODIFICATION',
          'Booking was modified concurrently. Please refresh and retry.'
        );
      }
      const freshPayment = paymentRepository.findPaymentById(tx1Result.payment.id);
      return commitCancellationInTx({
        booking: freshBooking,
        payment: freshPayment,
        verifiedRole: tx1Result.verifiedRole,
        cleanReason,
        refundPercent: tx1Result.refundPercent,
        refundOutput,
        usedManagerOverride: tx1Result.usedManagerOverride,
        actorUser,
        normalizedKey,
        scope,
        requestHash,
        formatResponse,
        expectedBookingVersion: tx1Result.booking.version,
        expectedPaymentVersion: tx1Result.payment.version,
        expectedRefundedAmountPence:
          tx1Result.payment.refunded_amount_pence ?? 0
      });
    });
  }

  notificationService.notifyBookingCancelled(
    finalResult.booking,
    finalResult.refund,
    finalResult.verifiedRole
  );

  return {
    booking: finalResult.booking,
    refund: finalResult.refund,
    replayed: false,
    statusCode: finalResult.statusCode,
    responseBody: finalResult.responseBody
  };
}

export function rescheduleBooking({
  bookingId,
  actorRole,
  actorUser = null,
  guestEmail = null,
  scheduledDate,
  scheduledTime,
  reason = '',
  force = false,
  unassignOnConflict = false,
  expectedVersion = undefined
}) {
  const parsedBookingId = Number(bookingId);
  const cleanDate = String(scheduledDate || '').trim();
  const cleanTime = String(scheduledTime || '').trim();
  const cleanReason = String(reason || '').trim();
  const parsedExpectedVersion = parseOptionalExpectedVersion(expectedVersion);

  const newStart = parseLondonDateTime(cleanDate, cleanTime);

  const txResult = withTransaction(() => {
    const booking = bookingRepository.findBookingById(parsedBookingId);
    if (!booking) {
      throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    }

    const verifiedRole = assertBookingAccess({
      booking,
      actorRole,
      actorUser,
      guestEmail
    });

    if (
      parsedExpectedVersion !== undefined &&
      Number(booking.version) !== parsedExpectedVersion
    ) {
      throw new AppError(
        409,
        'CONCURRENT_MODIFICATION',
        'Booking was modified concurrently. Please refresh and retry.'
      );
    }

    if (['completed', 'cancelled'].includes(booking.status)) {
      throw new AppError(
        400,
        'INVALID_BOOKING_STATE',
        `Cannot reschedule a booking that is ${booking.status}.`
      );
    }

    if (verifiedRole === 'customer' || verifiedRole === 'guest') {
      const policy = policyService.evaluateReschedulePolicy(
        booking,
        cleanDate,
        cleanTime
      );
      if (!policy.allowed) {
        throw new AppError(400, policy.code || 'POLICY_BLOCKED', policy.reason);
      }
    } else {
      if (Number.isNaN(newStart.getTime()) || newStart <= new Date()) {
        throw new AppError(
          400,
          'PAST_SCHEDULE',
          'New scheduled date and time must be in the future.'
        );
      }
    }

    let unassignedCleanerId = null;
    let conflictReason = null;
    let forceOverrideUsed = false;

    // DI-3: Always re-verify assigned cleaner availability inside transaction
    if (booking.cleaner_id) {
      const availability = availabilityRepository.isCleanerAvailable(
        booking.cleaner_id,
        cleanDate,
        cleanTime,
        booking.estimated_duration_mins,
        booking.id
      );

      if (!availability.available) {
        conflictReason =
          availability.reason ||
          'Assigned cleaner is unavailable at the rescheduled slot.';

        const shouldUnassign =
          verifiedRole === 'customer' ||
          verifiedRole === 'guest' ||
          (verifiedRole === 'manager' && Boolean(unassignOnConflict));

        if (shouldUnassign) {
          unassignedCleanerId = booking.cleaner_id;
        } else if (verifiedRole === 'manager' && Boolean(force)) {
          forceOverrideUsed = true;
        } else {
          throw new AppError(409, 'CLEANER_UNAVAILABLE', conflictReason);
        }
      }
    }

    const fromStatus = booking.status;
    const beforeState = buildSafeBookingSnapshot(booking);
    const nextRescheduleCount = Number(booking.reschedule_count || 0) + 1;
    const originalScheduledDate =
      booking.original_scheduled_date || booking.scheduled_date;
    const originalScheduledTime =
      booking.original_scheduled_time || booking.scheduled_time;

    const updateFields = {
      scheduled_date: cleanDate,
      scheduled_time: cleanTime,
      original_scheduled_date: originalScheduledDate,
      original_scheduled_time: originalScheduledTime,
      reschedule_count: nextRescheduleCount,
      status: 'rescheduled',
      cleaner_acknowledged: 0
    };
    if (unassignedCleanerId !== null) {
      updateFields.cleaner_id = null;
    }

    const updatedBooking = bookingRepository.updateBooking(booking.id, updateFields, {
      expectedVersion: booking.version,
      expectedStatus: booking.status
    });

    if (unassignedCleanerId !== null) {
      assignmentRepository.deactivateActiveAssignment(
        booking.id,
        'reschedule_conflict'
      );
    }

    if (
      booking.cleaner_id &&
      ['on_the_way', 'in_progress'].includes(fromStatus)
    ) {
      reconcileCleanerAvailabilityAfterLeavingActiveJob(
        booking.cleaner_id,
        booking.id
      );
    }

    bookingRepository.addBookingEvent({
      bookingId: booking.id,
      actorUserId: actorUser?.id ?? null,
      actorRole: verifiedRole,
      eventType: 'booking_rescheduled',
      fromStatus,
      toStatus: 'rescheduled',
      metadata: {
        previous_date: booking.scheduled_date,
        previous_time: booking.scheduled_time,
        scheduled_date: cleanDate,
        scheduled_time: cleanTime,
        reschedule_count: nextRescheduleCount,
        reason: cleanReason || null,
        unassigned_cleaner_id: unassignedCleanerId,
        conflict_reason: conflictReason,
        force: forceOverrideUsed
      }
    });

    if (unassignedCleanerId !== null) {
      auditRepository.recordAuditLog({
        actorUserId: actorUser?.id ?? null,
        actorRole: verifiedRole,
        action: 'booking.reschedule_unassigned_conflict',
        targetType: 'booking',
        targetId: booking.id,
        beforeState,
        afterState: buildSafeBookingSnapshot(updatedBooking),
        reason: cleanReason || conflictReason,
        metadata: {
          reference_code: booking.reference_code,
          unassigned_cleaner_id: unassignedCleanerId,
          conflict_reason: conflictReason,
          previous_date: booking.scheduled_date,
          previous_time: booking.scheduled_time,
          scheduled_date: cleanDate,
          scheduled_time: cleanTime
        }
      });
    } else if (forceOverrideUsed) {
      auditRepository.recordAuditLog({
        actorUserId: actorUser?.id ?? null,
        actorRole: verifiedRole,
        action: 'booking.reschedule_forced',
        targetType: 'booking',
        targetId: booking.id,
        beforeState,
        afterState: buildSafeBookingSnapshot(updatedBooking),
        reason: cleanReason || conflictReason,
        metadata: {
          reference_code: booking.reference_code,
          cleaner_id: booking.cleaner_id,
          conflict_reason: conflictReason,
          force: true,
          previous_date: booking.scheduled_date,
          previous_time: booking.scheduled_time,
          scheduled_date: cleanDate,
          scheduled_time: cleanTime
        }
      });
    } else if (verifiedRole === 'manager') {
      auditRepository.recordAuditLog({
        actorUserId: actorUser?.id ?? null,
        actorRole: verifiedRole,
        action: 'booking.reschedule',
        targetType: 'booking',
        targetId: booking.id,
        beforeState,
        afterState: buildSafeBookingSnapshot(updatedBooking),
        reason: cleanReason || null,
        metadata: {
          reference_code: booking.reference_code,
          previous_date: booking.scheduled_date,
          previous_time: booking.scheduled_time,
          scheduled_date: cleanDate,
          scheduled_time: cleanTime
        }
      });
    }

    return {
      booking: updatedBooking,
      verifiedRole,
      unassignedCleanerId,
      conflictReason
    };
  });

  notificationService.notifyBookingRescheduled(
    txResult.booking,
    txResult.verifiedRole
  );

  if (txResult.unassignedCleanerId) {
    const prevCleaner = userRepository.findById(txResult.unassignedCleanerId);
    if (prevCleaner) {
      notificationService.sendNotification({
        recipientUserId: prevCleaner.id,
        recipientEmail: prevCleaner.email,
        bookingId: txResult.booking.id,
        type: 'job_reassigned_away',
        title: `Job Unassigned After Reschedule (${txResult.booking.reference_code})`,
        message: `Booking ${txResult.booking.reference_code} was rescheduled to ${txResult.booking.scheduled_date} at ${txResult.booking.scheduled_time} and unassigned due to a schedule conflict.`,
        channel: 'both'
      });
    }
  }

  return {
    booking: txResult.booking,
    unassignedCleanerId: txResult.unassignedCleanerId,
    conflictReason: txResult.conflictReason
  };
}

export function listCustomerBookingsForUser(customerId) {
  const rows = bookingRepository.listBookings({ customerId });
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

  return { upcoming, past, bookings };
}

export function getCustomerBookingById(bookingId, customerId) {
  const booking = bookingRepository.findBookingById(bookingId);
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

  return enrichCustomerBooking(booking, { includeEvents: true });
}

export async function cancelCustomerBookingById({
  bookingId,
  customerUser,
  reason = '',
  idempotencyKey = null,
  expectedVersion = undefined
}) {
  return cancelBooking({
    bookingId,
    actorRole: 'customer',
    actorUser: customerUser,
    reason,
    idempotencyKey,
    idempotencyScope: `booking:cancel:${bookingId}`,
    expectedVersion,
    formatResponse: ({ booking: updated, refund }) => ({
      booking: enrichCustomerBooking(updated, { includeEvents: true }),
      refund
    })
  });
}

export function rescheduleCustomerBookingById({
  bookingId,
  customerUser,
  scheduledDate,
  scheduledTime,
  reason = '',
  expectedVersion = undefined
}) {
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

  const { booking: updated } = rescheduleBooking({
    bookingId,
    actorRole: 'customer',
    actorUser: customerUser,
    scheduledDate,
    scheduledTime,
    reason,
    expectedVersion
  });

  return enrichCustomerBooking(updated, { includeEvents: true });
}

export function findGuestBookingOrThrow(referenceCode, email) {
  return bookingRepository.findGuestBooking(referenceCode, email);
}
