import { queryGet, execute, withTransaction } from '../config/db.js';
import {
  AppError,
  isValidUkPostcode,
  normalizeUkPostcode,
  isValidDateString,
  isValidTimeString
} from '../middleware/validate.js';
import * as bookingModel from '../models/bookingModel.js';
import * as userModel from '../models/userModel.js';
import * as availabilityModel from '../models/availabilityModel.js';
import * as paymentModel from '../models/paymentModel.js';
import * as jobReportModel from '../models/jobReportModel.js';
import * as pricingService from './pricingService.js';
import * as paymentService from './paymentService.js';
import * as policyService from './policyService.js';
import * as notificationService from './notificationService.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ALLOWED_STATUS_TRANSITIONS = {
  assigned: ['on_the_way'],
  rescheduled: ['on_the_way'],
  on_the_way: ['in_progress'],
  in_progress: ['completed']
};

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
    const expectedEmail = String(
      booking.guest_email || booking.registered_customer_email || ''
    )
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

export function createAndPayBooking({ customerUser = null, payload = {} }) {
  const bedrooms = payload.bedrooms !== undefined ? Number(payload.bedrooms) : 1;
  const bathrooms = payload.bathrooms !== undefined ? Number(payload.bathrooms) : 1;
  const squareFootage =
    payload.squareFootage !== undefined
      ? Number(payload.squareFootage)
      : payload.square_footage !== undefined
        ? Number(payload.square_footage)
        : 0;

  if (!Number.isFinite(bedrooms) || bedrooms < 0 || bedrooms > 30) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Bedrooms must be between 0 and 30.');
  }
  if (!Number.isFinite(bathrooms) || bathrooms < 0 || bathrooms > 30) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Bathrooms must be between 0 and 30.');
  }
  if (!Number.isFinite(squareFootage) || squareFootage < 0 || squareFootage > 100000) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Square footage must be 0 or greater.');
  }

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

  if (!isValidDateString(scheduledDate)) {
    throw new AppError(
      400,
      'INVALID_DATE',
      'Please provide a valid scheduled date (YYYY-MM-DD).'
    );
  }
  if (!isValidTimeString(scheduledTime)) {
    throw new AppError(
      400,
      'INVALID_TIME',
      'Please provide a valid scheduled time (HH:MM).'
    );
  }

  const scheduledAt = policyService.combineScheduleDateTime(
    scheduledDate,
    scheduledTime
  );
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

  const { bookingId, payment } = withTransaction(() => {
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

    bookingModel.updateBooking(pendingBooking.id, { status: 'confirmed' });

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

    return {
      bookingId: pendingBooking.id,
      payment: createdPayment
    };
  });

  const confirmedBooking = bookingModel.findBookingById(bookingId);
  notificationService.notifyBookingConfirmed(confirmedBooking, payment);
  notificationService.notifyManagersNewBooking(confirmedBooking);

  return {
    booking: confirmedBooking,
    payment
  };
}

export function assignCleaner({
  bookingId,
  cleanerId,
  actorUser,
  force = false
}) {
  const booking = bookingModel.findBookingById(Number(bookingId));
  if (!booking) {
    throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  }

  if (['completed', 'cancelled'].includes(booking.status)) {
    throw new AppError(
      400,
      'INVALID_BOOKING_STATE',
      `Cannot assign a cleaner to a ${booking.status} booking.`
    );
  }

  const parsedCleanerId = Number(cleanerId);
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

  if (!force) {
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

  const previousCleanerId = booking.cleaner_id ?? null;
  const fromStatus = booking.status;
  const isReassignment =
    Boolean(previousCleanerId) &&
    Number(previousCleanerId) !== Number(cleanerUser.id);

  withTransaction(() => {
    bookingModel.updateBooking(booking.id, {
      cleaner_id: cleanerUser.id,
      status: 'assigned',
      cleaner_acknowledged: 0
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
        force: Boolean(force)
      }
    });
  });

  const updated = bookingModel.findBookingById(booking.id);
  notificationService.notifyCleanerAssigned(
    updated,
    cleanerUser,
    previousCleanerId
  );
  notificationService.notifyCustomerCleanerAssigned(updated, cleanerUser);

  return updated;
}

export function acknowledgeJob({ bookingId, cleanerUser }) {
  const booking = bookingModel.findBookingById(Number(bookingId));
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

  if (!['assigned', 'rescheduled'].includes(booking.status)) {
    throw new AppError(
      400,
      'INVALID_STATUS_TRANSITION',
      `Cannot acknowledge a booking with status "${booking.status}".`
    );
  }

  const fromStatus = booking.status;
  const toStatus = fromStatus === 'rescheduled' ? 'assigned' : fromStatus;

  withTransaction(() => {
    bookingModel.updateBooking(booking.id, {
      cleaner_acknowledged: 1,
      status: toStatus
    });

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
  });

  const updated = bookingModel.findBookingById(booking.id);
  notificationService.notifyManagersCleanerAcknowledged(updated, cleanerUser);

  return updated;
}

export function advanceJobStatus({ bookingId, cleanerUser, nextStatus }) {
  const booking = bookingModel.findBookingById(Number(bookingId));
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

  const allowedNext = ALLOWED_STATUS_TRANSITIONS[booking.status] || [];
  if (!allowedNext.includes(nextStatus)) {
    throw new AppError(
      400,
      'INVALID_STATUS_TRANSITION',
      `Invalid status transition from "${booking.status}" to "${nextStatus}".`
    );
  }

  const fromStatus = booking.status;

  withTransaction(() => {
    bookingModel.updateBooking(booking.id, {
      status: nextStatus,
      cleaner_acknowledged: 1
    });

    if (nextStatus === 'completed') {
      execute(
        "UPDATE bookings SET completed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
        [booking.id]
      );
    }

    const profile = userModel.findCleanerProfileByUserId(cleanerUser.id);
    if (profile) {
      if (nextStatus === 'on_the_way' || nextStatus === 'in_progress') {
        if (profile.employment_status !== 'inactive') {
          userModel.updateCleanerProfile(cleanerUser.id, {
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
          [cleanerUser.id, booking.id]
        );
        const hasOtherActive = Number(otherActive?.count || 0) > 0;
        const nextEmploymentStatus = hasOtherActive
          ? 'on_job'
          : profile.employment_status === 'inactive' ||
              profile.employment_status === 'off_duty'
            ? profile.employment_status
            : 'available';

        userModel.updateCleanerProfile(cleanerUser.id, {
          completed_jobs_count: Number(profile.completed_jobs_count || 0) + 1,
          employment_status: nextEmploymentStatus
        });
      }
    }

    bookingModel.addBookingEvent({
      bookingId: booking.id,
      actorUserId: cleanerUser.id,
      actorRole: 'cleaner',
      eventType: 'status_changed',
      fromStatus,
      toStatus: nextStatus,
      metadata: {
        cleaner_id: cleanerUser.id
      }
    });
  });

  const updated = bookingModel.findBookingById(booking.id);
  if (nextStatus === 'completed') {
    notificationService.notifyJobCompleted(updated, cleanerUser);
  } else {
    notificationService.notifyJobStatusUpdate(updated, cleanerUser, nextStatus);
  }

  return updated;
}

export function cancelBooking({
  bookingId,
  actorRole,
  actorUser = null,
  guestEmail = null,
  reason = '',
  overrideRefundPercent = undefined
}) {
  const booking = bookingModel.findBookingById(Number(bookingId));
  if (!booking) {
    throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  }

  const verifiedRole = assertBookingAccess({
    booking,
    actorRole,
    actorUser,
    guestEmail
  });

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

  if (verifiedRole === 'customer' || verifiedRole === 'guest') {
    const policy = policyService.evaluateCancellationPolicy(booking);
    if (!policy.allowed) {
      throw new AppError(400, 'POLICY_BLOCKED', policy.reason);
    }
    refundPercent = policy.refundPercent;
    refundAmountPence = Math.min(refundableRemaining, policy.refundAmountPence);
  } else {
    if (
      overrideRefundPercent !== undefined &&
      overrideRefundPercent !== null &&
      overrideRefundPercent !== ''
    ) {
      const parsedPct = Number(overrideRefundPercent);
      if (!Number.isFinite(parsedPct)) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          'overrideRefundPercent must be a valid number between 0 and 100.'
        );
      }
      refundPercent = Math.max(0, Math.min(100, parsedPct));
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
  }

  const cleanReason = String(reason || '').trim();
  const fromStatus = booking.status;

  const refundResult = withTransaction(() => {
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

      const updatedPayment = paymentModel.updatePayment(payment.id, {
        status: refundOutput.status,
        refunded_amount_pence: refundOutput.refundedAmountPence,
        refund_reason: refundOutput.refundReason,
        refunded_at: refundOutput.refundedAt
      });

      txRefund = {
        ...refundOutput,
        refundPercent,
        payment: updatedPayment
      };
    }

    bookingModel.updateBooking(booking.id, {
      status: 'cancelled',
      cancellation_reason:
        cleanReason || `Cancelled by ${verifiedRole}`
    });
    execute(
      "UPDATE bookings SET cancelled_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
      [booking.id]
    );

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
        refund_amount_pence: txRefund?.refundIncrementPence ?? 0
      }
    });

    return txRefund;
  });

  const updated = bookingModel.findBookingById(booking.id);
  notificationService.notifyBookingCancelled(
    updated,
    refundResult,
    verifiedRole
  );

  return {
    booking: updated,
    refund: refundResult
  };
}

export function rescheduleBooking({
  bookingId,
  actorRole,
  actorUser = null,
  guestEmail = null,
  scheduledDate,
  scheduledTime,
  reason = ''
}) {
  const cleanDate = String(scheduledDate || '').trim();
  const cleanTime = String(scheduledTime || '').trim();

  if (!isValidDateString(cleanDate)) {
    throw new AppError(
      400,
      'INVALID_DATE',
      'Please provide a valid new date (YYYY-MM-DD).'
    );
  }
  if (!isValidTimeString(cleanTime)) {
    throw new AppError(
      400,
      'INVALID_TIME',
      'Please provide a valid new time (HH:MM).'
    );
  }

  const booking = bookingModel.findBookingById(Number(bookingId));
  if (!booking) {
    throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  }

  const verifiedRole = assertBookingAccess({
    booking,
    actorRole,
    actorUser,
    guestEmail
  });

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
      throw new AppError(400, 'POLICY_BLOCKED', policy.reason);
    }
  } else {
    const newStart = policyService.combineScheduleDateTime(cleanDate, cleanTime);
    if (Number.isNaN(newStart.getTime()) || newStart <= new Date()) {
      throw new AppError(
        400,
        'PAST_SCHEDULE',
        'New scheduled date and time must be in the future.'
      );
    }
  }

  const fromStatus = booking.status;
  const cleanReason = String(reason || '').trim();

  withTransaction(() => {
    bookingModel.updateBooking(booking.id, {
      scheduled_date: cleanDate,
      scheduled_time: cleanTime,
      status: 'rescheduled',
      cleaner_acknowledged: 0
    });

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
        reason: cleanReason || null
      }
    });
  });

  const updated = bookingModel.findBookingById(booking.id);
  notificationService.notifyBookingRescheduled(updated, verifiedRole);

  return updated;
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
  const booking = bookingModel.findBookingById(Number(bookingId));
  if (!booking) {
    throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  }

  if (!cleanerUser || Number(booking.cleaner_id) !== Number(cleanerUser.id)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'You can only submit reports for your assigned bookings.'
    );
  }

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

  const report = withTransaction(() => {
    const created = jobReportModel.createJobReport({
      bookingId: booking.id,
      cleanerId: cleanerUser.id,
      reportType: normalizedType,
      severity: normalizedSeverity,
      title: cleanTitle,
      notes: cleanNotes,
      photoUrl: photoUrl || null,
      status: 'open'
    });

    bookingModel.addBookingEvent({
      bookingId: booking.id,
      actorUserId: cleanerUser.id,
      actorRole: 'cleaner',
      eventType:
        normalizedType === 'issue' ? 'issue_reported' : 'completion_reported',
      fromStatus: booking.status,
      toStatus: booking.status,
      metadata: {
        report_id: created.id,
        report_type: normalizedType,
        severity: normalizedSeverity,
        title: cleanTitle,
        has_photo: Boolean(photoUrl)
      }
    });

    return created;
  });

  notificationService.notifyManagersJobReport(booking, cleanerUser, report);

  return report;
}
