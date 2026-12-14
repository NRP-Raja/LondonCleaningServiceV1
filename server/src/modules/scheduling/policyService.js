import * as serviceRepository from './serviceRepository.js';
import {
  formatLondonDate,
  formatLondonTime,
  parseLondonDateTime
} from '../../utils/londonTime.js';

export const JOB_SCHEDULE_RULES = {
  onTheWayLeadMins: 120,
  inProgressLeadMins: 15,
  minCompleteElapsedMins: 10
};

export function getPolicyRules() {
  const settings = serviceRepository.getSettings();
  return {
    freeCancelHours: Number(settings.free_cancel_hours ?? 24),
    partialCancelHours: Number(settings.partial_cancel_hours ?? 12),
    partialRefundPercent: Number(settings.partial_refund_percent ?? 50),
    minRescheduleHours: Number(settings.min_reschedule_hours ?? 12)
  };
}

export function getJobScheduleRules() {
  const settings = serviceRepository.getSettings();
  const parseNonNeg = (raw, fallback) => {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const num = Number(raw);
    return Number.isFinite(num) && num >= 0 ? num : fallback;
  };
  return {
    onTheWayLeadMins: parseNonNeg(
      settings.on_the_way_lead_mins,
      JOB_SCHEDULE_RULES.onTheWayLeadMins
    ),
    inProgressLeadMins: parseNonNeg(
      settings.in_progress_lead_mins,
      JOB_SCHEDULE_RULES.inProgressLeadMins
    ),
    minCompleteElapsedMins: parseNonNeg(
      settings.min_complete_elapsed_mins,
      JOB_SCHEDULE_RULES.minCompleteElapsedMins
    )
  };
}

function parseUtcTimestamp(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const raw = String(value).trim();
  if (!raw) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatLondonSlot(date) {
  return `${formatLondonDate(date)} ${formatLondonTime(date)} (Europe/London)`;
}

export function combineScheduleDateTime(scheduledDate, scheduledTime) {
  const dateStr = String(scheduledDate ?? '').trim();
  const rawTime =
    scheduledTime === undefined || scheduledTime === null
      ? '09:00'
      : String(scheduledTime).trim();
  const timeStr = /^\d{2}:\d{2}:\d{2}$/.test(rawTime)
    ? rawTime.slice(0, 5)
    : rawTime;
  return parseLondonDateTime(dateStr, timeStr);
}

export function evaluateJobStatusWindow(booking, nextStatus, now = new Date()) {
  if (!booking) {
    return {
      allowed: false,
      code: 'BOOKING_NOT_FOUND',
      reason: 'Booking not found.'
    };
  }

  const nowDate = now instanceof Date ? now : new Date(now);
  const rules = getJobScheduleRules();
  const scheduledAt = combineScheduleDateTime(
    booking.scheduled_date,
    booking.scheduled_time
  );

  if (nextStatus === 'on_the_way') {
    if (!Boolean(booking.cleaner_acknowledged)) {
      return {
        allowed: false,
        code: 'JOB_NOT_ACKNOWLEDGED',
        reason: 'Please acknowledge this job before marking On the Way.'
      };
    }

    const earliestAt = new Date(
      scheduledAt.getTime() - rules.onTheWayLeadMins * 60_000
    );
    if (nowDate.getTime() < earliestAt.getTime()) {
      return {
        allowed: false,
        code: 'SCHEDULE_WINDOW_BLOCKED',
        reason: `Cannot mark On the Way more than ${rules.onTheWayLeadMins} minutes before the scheduled start. Earliest permitted window: ${formatLondonSlot(earliestAt)}.`,
        earliestAllowedAt: earliestAt.toISOString(),
        scheduledAt: scheduledAt.toISOString()
      };
    }
  } else if (nextStatus === 'in_progress') {
    const earliestAt = new Date(
      scheduledAt.getTime() - rules.inProgressLeadMins * 60_000
    );
    if (nowDate.getTime() < earliestAt.getTime()) {
      return {
        allowed: false,
        code: 'SCHEDULE_WINDOW_BLOCKED',
        reason: `Cannot start cleaning more than ${rules.inProgressLeadMins} minutes before the scheduled start. Earliest permitted window: ${formatLondonSlot(earliestAt)}.`,
        earliestAllowedAt: earliestAt.toISOString(),
        scheduledAt: scheduledAt.toISOString()
      };
    }
  } else if (nextStatus === 'completed') {
    if (nowDate.getTime() < scheduledAt.getTime()) {
      return {
        allowed: false,
        code: 'SCHEDULE_WINDOW_BLOCKED',
        reason: `Cannot mark this job Completed before its scheduled start time (${formatLondonSlot(scheduledAt)}).`,
        earliestAllowedAt: scheduledAt.toISOString(),
        scheduledAt: scheduledAt.toISOString()
      };
    }

    if (booking.started_at) {
      const startedAt = parseUtcTimestamp(booking.started_at);
      if (startedAt) {
        const minCompleteAt = new Date(
          startedAt.getTime() + rules.minCompleteElapsedMins * 60_000
        );
        if (
          nowDate.getTime() - startedAt.getTime() <
          rules.minCompleteElapsedMins * 60_000
        ) {
          return {
            allowed: false,
            code: 'SCHEDULE_WINDOW_BLOCKED',
            reason: `Cleaning must be in progress for at least ${rules.minCompleteElapsedMins} minutes before marking Completed. Earliest completion time: ${formatLondonSlot(minCompleteAt)}.`,
            earliestAllowedAt: minCompleteAt.toISOString(),
            scheduledAt: scheduledAt.toISOString()
          };
        }
      }
    }
  }

  return {
    allowed: true,
    scheduledAt: scheduledAt.toISOString(),
    rules
  };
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
  if (booking.status === 'on_the_way' || booking.status === 'in_progress') {
    return {
      allowed: false,
      reason:
        booking.status === 'on_the_way'
          ? 'Cannot self-cancel while your specialist is on the way. Please contact our support desk.'
          : 'Cannot self-cancel while cleaning is in progress. Please contact our support desk.'
    };
  }

  const nowDate = now instanceof Date ? now : new Date(now);
  const rules = getPolicyRules();
  const currentScheduledAt = combineScheduleDateTime(
    booking.scheduled_date,
    booking.scheduled_time
  );

  if (currentScheduledAt.getTime() <= nowDate.getTime()) {
    return {
      allowed: false,
      reason: 'Cannot self-cancel an appointment after its scheduled start time.'
    };
  }

  let originalScheduledAt = null;
  if (booking.original_scheduled_date && booking.original_scheduled_time) {
    try {
      originalScheduledAt = combineScheduleDateTime(
        booking.original_scheduled_date,
        booking.original_scheduled_time
      );
    } catch {
      originalScheduledAt = null;
    }
  }

  const refundAnchorAt =
    originalScheduledAt &&
    originalScheduledAt.getTime() < currentScheduledAt.getTime()
      ? originalScheduledAt
      : currentScheduledAt;

  const hoursRemaining =
    (refundAnchorAt.getTime() - nowDate.getTime()) / (1000 * 60 * 60);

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
  const roundedHoursRemaining = Number(hoursRemaining.toFixed(2));

  return {
    allowed: true,
    tier,
    hoursRemaining: roundedHoursRemaining,
    effectiveAnchorHoursRemaining: roundedHoursRemaining,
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
  if (
    ['cancelled', 'completed', 'on_the_way', 'in_progress'].includes(
      booking.status
    )
  ) {
    return {
      allowed: false,
      reason:
        booking.status === 'on_the_way'
          ? 'Cannot reschedule while your specialist is on the way. Please contact our support desk.'
          : `Cannot reschedule a booking with status "${booking.status}".`
    };
  }

  const nowDate = now instanceof Date ? now : new Date(now);
  const rules = getPolicyRules();
  const currentScheduledAt = combineScheduleDateTime(
    booking.scheduled_date,
    booking.scheduled_time
  );
  const hoursRemaining =
    (currentScheduledAt.getTime() - nowDate.getTime()) / (1000 * 60 * 60);

  if (hoursRemaining < rules.minRescheduleHours) {
    return {
      allowed: false,
      reason: `Rescheduling requires at least ${rules.minRescheduleHours} hours notice before your appointment.`,
      hoursRemaining: Number(hoursRemaining.toFixed(2)),
      ...rules
    };
  }

  if (newDate && newTime) {
    let newScheduledAt;
    try {
      newScheduledAt = parseLondonDateTime(
        String(newDate).trim(),
        String(newTime).trim()
      );
    } catch (err) {
      return {
        allowed: false,
        code: err?.code || 'INVALID_DATE',
        reason: err?.message || 'New scheduled date and time are invalid.',
        hoursRemaining: Number(hoursRemaining.toFixed(2)),
        ...rules
      };
    }
    if (Number.isNaN(newScheduledAt.getTime()) || newScheduledAt <= nowDate) {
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
