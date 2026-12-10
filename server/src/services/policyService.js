import * as serviceModel from '../models/serviceModel.js';

export function getPolicyRules() {
  const settings = serviceModel.getSettings();
  return {
    freeCancelHours: Number(settings.free_cancel_hours ?? 24),
    partialCancelHours: Number(settings.partial_cancel_hours ?? 12),
    partialRefundPercent: Number(settings.partial_refund_percent ?? 50),
    minRescheduleHours: Number(settings.min_reschedule_hours ?? 12)
  };
}

export function combineScheduleDateTime(scheduledDate, scheduledTime) {
  const timeStr = String(scheduledTime || '09:00').slice(0, 5);
  return new Date(`${scheduledDate}T${timeStr}:00`);
}

export function evaluateCancellationPolicy(booking, now = new Date()) {
  if (!booking) {
    return { allowed: false, reason: 'Booking not found.' };
  }
  if (['cancelled', 'completed'].includes(booking.status)) {
    return {
      allowed: false,
      reason: `Cannot cancel a booking that is already ${booking.status}.`
    };
  }
  if (booking.status === 'in_progress') {
    return {
      allowed: false,
      reason: 'Cannot self-cancel while cleaning is in progress. Please contact our support desk.'
    };
  }

  const rules = getPolicyRules();
  const scheduledAt = combineScheduleDateTime(
    booking.scheduled_date,
    booking.scheduled_time
  );
  const hoursRemaining =
    (scheduledAt.getTime() - now.getTime()) / (1000 * 60 * 60);

  let tier = 'none';
  let refundPercent = 0;

  if (hoursRemaining >= rules.freeCancelHours) {
    tier = 'full';
    refundPercent = 100;
  } else if (hoursRemaining >= rules.partialCancelHours) {
    tier = 'partial';
    refundPercent = rules.partialRefundPercent;
  }

  const paidPence = Number(
    booking.payment_amount_pence ?? booking.total_price_pence ?? 0
  );
  const alreadyRefunded = Number(booking.refunded_amount_pence ?? 0);
  const refundableRemaining = Math.max(0, paidPence - alreadyRefunded);
  const calculatedRefund = Math.round(paidPence * (refundPercent / 100));
  const refundAmountPence = Math.min(refundableRemaining, calculatedRefund);

  return {
    allowed: true,
    tier,
    hoursRemaining: Number(hoursRemaining.toFixed(2)),
    refundPercent,
    refundAmountPence,
    ...rules
  };
}

export function evaluateReschedulePolicy(
  booking,
  newDate,
  newTime,
  now = new Date()
) {
  if (!booking) {
    return { allowed: false, reason: 'Booking not found.' };
  }
  if (['cancelled', 'completed', 'in_progress'].includes(booking.status)) {
    return {
      allowed: false,
      reason: `Cannot reschedule a booking with status "${booking.status}".`
    };
  }

  const rules = getPolicyRules();
  const currentScheduledAt = combineScheduleDateTime(
    booking.scheduled_date,
    booking.scheduled_time
  );
  const hoursRemaining =
    (currentScheduledAt.getTime() - now.getTime()) / (1000 * 60 * 60);

  if (hoursRemaining < rules.minRescheduleHours) {
    return {
      allowed: false,
      reason: `Rescheduling requires at least ${rules.minRescheduleHours} hours notice before your appointment.`,
      hoursRemaining: Number(hoursRemaining.toFixed(2)),
      ...rules
    };
  }

  if (newDate && newTime) {
    const newScheduledAt = combineScheduleDateTime(newDate, newTime);
    if (Number.isNaN(newScheduledAt.getTime()) || newScheduledAt <= now) {
      return {
        allowed: false,
        reason: 'New scheduled date and time must be in the future.',
        hoursRemaining: Number(hoursRemaining.toFixed(2)),
        ...rules
      };
    }
  }

  return {
    allowed: true,
    hoursRemaining: Number(hoursRemaining.toFixed(2)),
    ...rules
  };
}
