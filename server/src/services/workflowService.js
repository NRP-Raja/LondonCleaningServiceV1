import { queryGet, withTransaction } from '../config/db.js';
import {
  AppError,
  isValidUkPostcode,
  normalizeUkPostcode
} from '../middleware/validate.js';
import * as bookingModel from '../models/bookingModel.js';
import * as userModel from '../models/userModel.js';
import * as availabilityModel from '../models/availabilityModel.js';
import * as paymentModel from '../models/paymentModel.js';
import * as jobReportModel from '../models/jobReportModel.js';
import * as idempotencyModel from '../models/idempotencyModel.js';
import * as assignmentModel from '../models/assignmentModel.js';
import * as auditModel from '../models/auditModel.js';
import * as pricingService from './pricingService.js';
import * as paymentService from './paymentService.js';
import * as policyService from './policyService.js';
import * as notificationService from './notificationService.js';
import { parseLondonDateTime } from '../utils/londonTime.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ALLOWED_STATUS_TRANSITIONS = {
  assigned: ['on_the_way'],
  rescheduled: ['on_the_way'],
  on_the_way: ['in_progress'],
  in_progress: ['completed']
};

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

function getSqliteNow() {
  const row = queryGet("SELECT datetime('now') AS now");
  return row?.now || new Date().toISOString().replace('T', ' ').slice(0, 19);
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

function reconcileCleanerAvailabilityAfterLeavingActiveJob(cleanerId, excludeBookingId) {
  if (!cleanerId) return;
  const profile = userModel.findCleanerProfileByUserId(cleanerId);
  if (!profile || profile.employment_status !== 'on_job') return;

  const otherActive = queryGet(
    `SELECT COUNT(*) AS count
     FROM bookings
     WHERE cleaner_id = ?
       AND id != ?
       AND status IN ('on_the_way', 'in_progress')`,
    [cleanerId, excludeBookingId]
  );

  if (Number(otherActive?.count || 0) === 0) {
    userModel.updateCleanerProfile(cleanerId, {
      employment_status: 'available'
    });
  }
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

export function createAndPayBooking({
  customerUser = null,
  payload = {},
  idempotencyKey = null,
  idempotencyScope = null
}) {
  const normalizedKey = idempotencyModel.normalizeIdempotencyKey(idempotencyKey);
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

  const cardNumber =
    payload.cardNumber ?? payload.card_number ?? payload.card?.number;
  const { expiryMonth, expiryYear } = parseCardExpiry(payload);
  const cvc = payload.cvc ?? payload.card?.cvc;

  const requestHash = normalizedKey
    ? idempotencyModel.computeRequestHash({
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
        cardNumber,
        expiryMonth: expiryMonth !== undefined ? Number(expiryMonth) : null,
        expiryYear: expiryYear !== undefined ? Number(expiryYear) : null
      })
    : null;

  const txResult = withTransaction(() => {
    if (normalizedKey) {
      const existing = idempotencyModel.findValidIdempotencyRecord(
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

    const pendingBooking = bookingModel.createBooking({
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

    const createdPayment = paymentModel.createPayment({
      bookingId: pendingBooking.id,
      provider: intent.provider,
      providerPaymentId: intent.providerPaymentId,
      amountPence: intent.amountPence,
      currency: intent.currency,
      status: intent.status,
      cardBrand: intent.cardBrand,
      cardLast4: intent.cardLast4
    });

    const confirmedBooking = bookingModel.updateBooking(
      pendingBooking.id,
      { status: 'confirmed' },
      { expectedVersion: pendingBooking.version, expectedStatus: 'pending' }
    );

    const actorRole = customerUser ? customerUser.role : 'guest';
    const actorUserId = customerUser ? customerUser.id : null;

    bookingModel.addBookingEvent({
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

    bookingModel.addBookingEvent({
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
      booking: bookingModel.toCustomerBookingView(confirmedBooking),
      payment: createdPayment
    };

    if (normalizedKey) {
      idempotencyModel.saveIdempotencyRecord({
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

export function assignCleaner({
  bookingId,
  cleanerId,
  actorUser,
  force = false,
  overrideReason = null,
  expectedVersion = undefined
}) {
  const parsedBookingId = Number(bookingId);
  const parsedCleanerId = Number(cleanerId);
  const parsedExpectedVersion = parseOptionalExpectedVersion(expectedVersion);
  const cleanOverrideReason =
    overrideReason !== undefined &&
    overrideReason !== null &&
    String(overrideReason).trim() !== ''
      ? String(overrideReason).trim()
      : null;

  const txResult = withTransaction(() => {
    const booking = bookingModel.findBookingById(parsedBookingId);
    if (!booking) {
      throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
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

    if (['pending', 'completed', 'cancelled'].includes(booking.status)) {
      throw new AppError(
        400,
        'INVALID_BOOKING_STATE',
        `Cannot assign a cleaner to a ${booking.status} booking.`
      );
    }

    const cleanerUser = Number.isInteger(parsedCleanerId)
      ? userModel.findCleanerWithProfile(parsedCleanerId)
      : null;

    if (
      !cleanerUser ||
      !cleanerUser.is_active ||
      cleanerUser.employment_status === 'inactive'
    ) {
      throw new AppError(
        404,
        'CLEANER_NOT_FOUND',
        'Active cleaner profile was not found.'
      );
    }

    const previousCleanerId = booking.cleaner_id ?? null;
    const fromStatus = booking.status;

    // DI-6: Repeating assignment for the same cleaner on a non-rescheduled booking
    // is an idempotent no-op so in-flight statuses, on_job state, and history stay intact.
    if (
      previousCleanerId &&
      Number(previousCleanerId) === Number(cleanerUser.id) &&
      fromStatus !== 'rescheduled'
    ) {
      const activeAssignment = assignmentModel.findActiveAssignment(booking.id);
      if (!activeAssignment) {
        assignmentModel.recordAssignment({
          bookingId: booking.id,
          cleanerId: cleanerUser.id,
          assignedByUserId: actorUser?.id ?? null,
          overrideForced: Boolean(force),
          overrideReason: cleanOverrideReason
        });
      }

      return {
        booking,
        cleanerUser,
        previousCleanerId,
        idempotentNoop: true
      };
    }

    if (!force) {
      if (cleanerUser.employment_status === 'off_duty') {
        throw new AppError(
          409,
          'CLEANER_UNAVAILABLE',
          'Cleaner is currently off duty and cannot be assigned without a manager override.'
        );
      }

      const availability = availabilityModel.isCleanerAvailable(
        cleanerUser.id,
        booking.scheduled_date,
        booking.scheduled_time,
        booking.estimated_duration_mins,
        booking.id
      );
      if (!availability.available) {
        throw new AppError(
          409,
          'CLEANER_UNAVAILABLE',
          availability.reason || 'Cleaner is unavailable for this booking slot.'
        );
      }
    }

    const isReassignment =
      Boolean(previousCleanerId) &&
      Number(previousCleanerId) !== Number(cleanerUser.id);
    const beforeState = buildSafeBookingSnapshot(booking);

    const updatedBooking = bookingModel.updateBooking(
      booking.id,
      {
        cleaner_id: cleanerUser.id,
        status: 'assigned',
        cleaner_acknowledged: 0
      },
      {
        expectedVersion: booking.version,
        expectedStatus: booking.status
      }
    );

    assignmentModel.recordAssignment({
      bookingId: booking.id,
      cleanerId: cleanerUser.id,
      assignedByUserId: actorUser?.id ?? null,
      overrideForced: Boolean(force),
      overrideReason: cleanOverrideReason
    });

    if (
      isReassignment &&
      ['on_the_way', 'in_progress'].includes(fromStatus)
    ) {
      reconcileCleanerAvailabilityAfterLeavingActiveJob(
        previousCleanerId,
        booking.id
      );
    }

    bookingModel.addBookingEvent({
      bookingId: booking.id,
      actorUserId: actorUser?.id ?? null,
      actorRole: actorUser?.role ?? 'manager',
      eventType: isReassignment ? 'cleaner_reassigned' : 'cleaner_assigned',
      fromStatus,
      toStatus: 'assigned',
      metadata: {
        cleaner_id: cleanerUser.id,
        cleaner_name: cleanerUser.full_name,
        previous_cleaner_id: previousCleanerId,
        force: Boolean(force),
        override_reason: cleanOverrideReason
      }
    });

    auditModel.recordAuditLog({
      actorUserId: actorUser?.id ?? null,
      actorRole: actorUser?.role ?? 'manager',
      action: force
        ? 'booking.assign_cleaner_forced'
        : isReassignment
          ? 'booking.reassign_cleaner'
          : 'booking.assign_cleaner',
      targetType: 'booking',
      targetId: booking.id,
      beforeState,
      afterState: buildSafeBookingSnapshot(updatedBooking),
      reason: cleanOverrideReason,
      metadata: {
        reference_code: booking.reference_code,
        cleaner_id: cleanerUser.id,
        cleaner_name: cleanerUser.full_name,
        previous_cleaner_id: previousCleanerId,
        force: Boolean(force)
      }
    });

    return {
      booking: updatedBooking,
      cleanerUser,
      previousCleanerId,
      idempotentNoop: false
    };
  });

  if (!txResult.idempotentNoop) {
    notificationService.notifyCleanerAssigned(
      txResult.booking,
      txResult.cleanerUser,
      txResult.previousCleanerId
    );
    notificationService.notifyCustomerCleanerAssigned(
      txResult.booking,
      txResult.cleanerUser
    );
  }

  return {
    booking: txResult.booking,
    idempotentNoop: txResult.idempotentNoop
  };
}

export function acknowledgeJob({
  bookingId,
  cleanerUser,
  expectedVersion = undefined
}) {
  const parsedBookingId = Number(bookingId);
  const parsedExpectedVersion = parseOptionalExpectedVersion(expectedVersion);

  const updated = withTransaction(() => {
    const booking = bookingModel.findBookingById(parsedBookingId);
    if (!booking) {
      throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    }

    if (!cleanerUser || Number(booking.cleaner_id) !== Number(cleanerUser.id)) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'You are not assigned to this booking.'
      );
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

    if (!['assigned', 'rescheduled'].includes(booking.status)) {
      throw new AppError(
        400,
        'INVALID_STATUS_TRANSITION',
        `Cannot acknowledge a booking with status "${booking.status}".`
      );
    }

    const fromStatus = booking.status;
    const toStatus = fromStatus === 'rescheduled' ? 'assigned' : fromStatus;

    const savedBooking = bookingModel.updateBooking(
      booking.id,
      {
        cleaner_acknowledged: 1,
        acknowledged_at: new Date().toISOString(),
        status: toStatus
      },
      {
        expectedVersion: booking.version,
        expectedStatus: booking.status
      }
    );

    bookingModel.addBookingEvent({
      bookingId: booking.id,
      actorUserId: cleanerUser.id,
      actorRole: 'cleaner',
      eventType: 'job_acknowledged',
      fromStatus,
      toStatus,
      metadata: {
        cleaner_id: cleanerUser.id,
        cleaner_name: cleanerUser.full_name
      }
    });

    return savedBooking;
  });

  notificationService.notifyManagersCleanerAcknowledged(updated, cleanerUser);

  return updated;
}

export function advanceJobStatus({
  bookingId,
  cleanerUser = null,
  nextStatus,
  actorUser = null,
  managerOverride = false,
  overrideReason = null,
  expectedVersion = undefined,
  now = new Date()
}) {
  const parsedBookingId = Number(bookingId);
  const parsedExpectedVersion = parseOptionalExpectedVersion(expectedVersion);
  const isManagerOverride = Boolean(managerOverride);
  const cleanOverrideReason =
    overrideReason !== undefined && overrideReason !== null
      ? String(overrideReason).trim()
      : '';
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowIso = nowDate.toISOString();

  const txResult = withTransaction(() => {
    const booking = bookingModel.findBookingById(parsedBookingId);
    if (!booking) {
      throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    }

    if (isManagerOverride) {
      if (!actorUser || actorUser.role !== 'manager') {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Manager permissions are required to override job status.'
        );
      }
      if (cleanOverrideReason.length < 5) {
        throw new AppError(
          400,
          'OVERRIDE_REASON_REQUIRED',
          'A manager override reason of at least 5 characters is required.'
        );
      }
    } else if (
      !cleanerUser ||
      Number(booking.cleaner_id) !== Number(cleanerUser.id)
    ) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'You are not assigned to this booking.'
      );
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

    const allowedNext = ALLOWED_STATUS_TRANSITIONS[booking.status] || [];
    if (!allowedNext.includes(nextStatus)) {
      throw new AppError(
        400,
        'INVALID_STATUS_TRANSITION',
        `Invalid status transition from "${booking.status}" to "${nextStatus}".`
      );
    }

    if (!isManagerOverride) {
      const windowCheck = policyService.evaluateJobStatusWindow(
        booking,
        nextStatus,
        nowDate
      );
      if (!windowCheck.allowed) {
        throw new AppError(
          400,
          windowCheck.code || 'SCHEDULE_WINDOW_BLOCKED',
          windowCheck.reason
        );
      }
    }

    const fromStatus = booking.status;
    const beforeState = buildSafeBookingSnapshot(booking);
    const updateFields = {
      status: nextStatus,
      cleaner_acknowledged: 1
    };
    if (!booking.acknowledged_at) {
      updateFields.acknowledged_at = nowIso;
    }
    if (nextStatus === 'on_the_way') {
      updateFields.on_the_way_at = nowIso;
    } else if (nextStatus === 'in_progress') {
      updateFields.started_at = nowIso;
    } else if (nextStatus === 'completed') {
      updateFields.completed_at = nowIso;
    }

    const savedBooking = bookingModel.updateBooking(booking.id, updateFields, {
      expectedVersion: booking.version,
      expectedStatus: booking.status
    });

    if (nextStatus === 'completed') {
      assignmentModel.deactivateActiveAssignment(booking.id, 'completed');
    }

    const targetCleanerId = booking.cleaner_id ?? cleanerUser?.id ?? null;
    const resolvedCleaner =
      cleanerUser ||
      (targetCleanerId ? userModel.findById(targetCleanerId) : null);

    if (targetCleanerId) {
      const profile = userModel.findCleanerProfileByUserId(targetCleanerId);
      if (profile) {
        if (nextStatus === 'on_the_way' || nextStatus === 'in_progress') {
          if (profile.employment_status !== 'inactive') {
            userModel.updateCleanerProfile(targetCleanerId, {
              employment_status: 'on_job'
            });
          }
        } else if (nextStatus === 'completed') {
          const otherActive = queryGet(
            `SELECT COUNT(*) AS count
             FROM bookings
             WHERE cleaner_id = ?
               AND id != ?
               AND status IN ('on_the_way', 'in_progress')`,
            [targetCleanerId, booking.id]
          );
          const hasOtherActive = Number(otherActive?.count || 0) > 0;
          const nextEmploymentStatus = hasOtherActive
            ? 'on_job'
            : profile.employment_status === 'inactive' ||
                profile.employment_status === 'off_duty'
              ? profile.employment_status
              : 'available';

          userModel.updateCleanerProfile(targetCleanerId, {
            completed_jobs_count: Number(profile.completed_jobs_count || 0) + 1,
            employment_status: nextEmploymentStatus
          });
        }
      }
    }

    const eventMetadata = {
      cleaner_id: targetCleanerId
    };
    if (isManagerOverride) {
      eventMetadata.manager_override = true;
      eventMetadata.override_reason = cleanOverrideReason;
    }

    bookingModel.addBookingEvent({
      bookingId: booking.id,
      actorUserId: isManagerOverride ? actorUser.id : cleanerUser.id,
      actorRole: isManagerOverride ? 'manager' : 'cleaner',
      eventType: 'status_changed',
      fromStatus,
      toStatus: nextStatus,
      metadata: eventMetadata
    });

    if (isManagerOverride) {
      auditModel.recordAuditLog({
        actorUserId: actorUser.id,
        actorRole: 'manager',
        action: 'booking.status_override',
        targetType: 'booking',
        targetId: booking.id,
        beforeState,
        afterState: buildSafeBookingSnapshot(savedBooking),
        reason: cleanOverrideReason,
        metadata: {
          reference_code: booking.reference_code,
          from_status: fromStatus,
          to_status: nextStatus,
          cleaner_id: targetCleanerId,
          override_reason: cleanOverrideReason
        }
      });
    }

    return { savedBooking, resolvedCleaner };
  });

  if (nextStatus === 'completed') {
    notificationService.notifyJobCompleted(
      txResult.savedBooking,
      txResult.resolvedCleaner
    );
  } else {
    notificationService.notifyJobStatusUpdate(
      txResult.savedBooking,
      txResult.resolvedCleaner,
      nextStatus
    );
  }

  return txResult.savedBooking;
}

export function cancelBooking({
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
  const normalizedKey = idempotencyModel.normalizeIdempotencyKey(idempotencyKey);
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
    ? idempotencyModel.computeRequestHash({
        bookingId: parsedBookingId,
        actorRole: actorRole || actorUser?.role || null,
        actorUserId: actorUser?.id ?? null,
        guestEmail: guestEmail ? String(guestEmail).trim().toLowerCase() : null,
        reason: cleanReason,
        overrideRefundPercent: hasOverrideInput ? parsedOverridePct : null,
        expectedVersion: parsedExpectedVersion ?? null
      })
    : null;

  const txResult = withTransaction(() => {
    const booking = bookingModel.findBookingById(parsedBookingId);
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
      const existing = idempotencyModel.findValidIdempotencyRecord(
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

    const payment = paymentModel.findPaymentByBookingId(booking.id);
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

    const fromStatus = booking.status;
    const beforeBooking = buildSafeBookingSnapshot(booking);
    const beforePayment = buildSafePaymentSnapshot(payment);
    let txRefund = null;

    if (
      refundAmountPence > 0 &&
      payment &&
      ['succeeded', 'partially_refunded'].includes(payment.status)
    ) {
      const refundOutput = paymentService.refundPayment({
        payment,
        amountPence: refundAmountPence,
        reason: cleanReason || `Booking cancelled by ${verifiedRole}`
      });

      const updatedPayment = paymentModel.updatePayment(
        payment.id,
        {
          status: refundOutput.status,
          refunded_amount_pence: refundOutput.refundedAmountPence,
          refund_reason: refundOutput.refundReason,
          refunded_at: refundOutput.refundedAt
        },
        {
          expectedVersion: payment.version,
          expectedRefundedAmountPence: alreadyRefunded
        }
      );

      const refundRecord = paymentModel.createRefundRecord({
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

    const updatedBooking = bookingModel.updateBooking(
      booking.id,
      {
        status: 'cancelled',
        cancellation_reason: cleanReason || `Cancelled by ${verifiedRole}`,
        cancelled_at: getSqliteNow()
      },
      {
        expectedVersion: booking.version,
        expectedStatus: booking.status
      }
    );

    assignmentModel.deactivateActiveAssignment(booking.id, 'booking_cancelled');

    if (booking.cleaner_id) {
      reconcileCleanerAvailabilityAfterLeavingActiveJob(
        booking.cleaner_id,
        booking.id
      );
    }

    bookingModel.addBookingEvent({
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

    auditModel.recordAuditLog({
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

    const finalBooking = bookingModel.findBookingById(booking.id);
    const responseBody = formatResponse
      ? formatResponse({ booking: finalBooking, refund: txRefund })
      : { booking: finalBooking, refund: txRefund };

    if (normalizedKey) {
      idempotencyModel.saveIdempotencyRecord({
        scope,
        key: normalizedKey,
        requestHash,
        statusCode: 200,
        responseBody
      });
    }

    return {
      replayed: false,
      statusCode: 200,
      booking: finalBooking,
      refund: txRefund,
      verifiedRole,
      responseBody
    };
  });

  if (txResult.replayed) {
    return {
      booking: txResult.responseBody?.booking ?? null,
      refund: txResult.responseBody?.refund ?? null,
      replayed: true,
      statusCode: txResult.statusCode,
      responseBody: txResult.responseBody
    };
  }

  notificationService.notifyBookingCancelled(
    txResult.booking,
    txResult.refund,
    txResult.verifiedRole
  );

  return {
    booking: txResult.booking,
    refund: txResult.refund,
    replayed: false,
    statusCode: txResult.statusCode,
    responseBody: txResult.responseBody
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
    const booking = bookingModel.findBookingById(parsedBookingId);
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
      const availability = availabilityModel.isCleanerAvailable(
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

    const updatedBooking = bookingModel.updateBooking(booking.id, updateFields, {
      expectedVersion: booking.version,
      expectedStatus: booking.status
    });

    if (unassignedCleanerId !== null) {
      assignmentModel.deactivateActiveAssignment(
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

    bookingModel.addBookingEvent({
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
      auditModel.recordAuditLog({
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
      auditModel.recordAuditLog({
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
      auditModel.recordAuditLog({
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
    const prevCleaner = userModel.findById(txResult.unassignedCleanerId);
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
    const currentBooking = bookingModel.findBookingById(parsedBookingId);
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

    const created = jobReportModel.createJobReport({
      bookingId: currentBooking.id,
      cleanerId: cleanerUser.id,
      reportType: normalizedType,
      severity: normalizedSeverity,
      title: cleanTitle,
      notes: cleanNotes,
      photoUrl: photoUrl || null,
      status: 'open'
    });

    bookingModel.addBookingEvent({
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
