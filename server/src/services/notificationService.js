import { queryGet } from '../config/db.js';
import { isDeployedEnv } from '../config/env.js';
import * as bookingModel from '../models/bookingModel.js';
import * as notificationModel from '../models/notificationModel.js';
import * as userModel from '../models/userModel.js';
import { combineScheduleDateTime } from './policyService.js';

const VALID_CHANNELS = new Set(['in_app', 'email', 'both']);

function formatGBP(pence) {
  const amount = Number(pence || 0) / 100;
  return `£${amount.toFixed(2)}`;
}

function getCustomerRecipient(booking) {
  return {
    recipientUserId: booking?.customer_id ?? null,
    recipientEmail:
      booking?.registered_customer_email || booking?.guest_email || null,
    customerName:
      booking?.registered_customer_name || booking?.guest_name || 'Valued Client'
  };
}

function getCleanerRecipient(booking, cleanerUser = null) {
  if (cleanerUser) {
    return {
      recipientUserId: cleanerUser.id ?? null,
      recipientEmail: cleanerUser.email ?? null,
      cleanerName: cleanerUser.full_name || 'Your Specialist'
    };
  }
  if (!booking?.cleaner_id) {
    return { recipientUserId: null, recipientEmail: null, cleanerName: null };
  }
  let email = booking.cleaner_email || null;
  let name = booking.cleaner_name || null;
  if (!email || !name) {
    const lookedUp = userModel.findById(booking.cleaner_id);
    if (lookedUp) {
      email = email || lookedUp.email || null;
      name = name || lookedUp.full_name || null;
    }
  }
  return {
    recipientUserId: booking.cleaner_id,
    recipientEmail: email,
    cleanerName: name || 'Your Specialist'
  };
}

function getActiveManagers() {
  return userModel.listUsers({ role: 'manager', isActive: true });
}

function formatStatusLabel(status) {
  const labels = {
    pending: 'Pending',
    confirmed: 'Confirmed',
    assigned: 'Assigned',
    on_the_way: 'On the Way',
    in_progress: 'In Progress',
    completed: 'Completed',
    cancelled: 'Cancelled',
    rescheduled: 'Rescheduled'
  };
  return (
    labels[status] ||
    String(status || '')
      .replace(/_/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase())
  );
}

function maskEmailForLogs(email) {
  if (!email || typeof email !== 'string') return null;
  if (!isDeployedEnv(process.env.NODE_ENV || 'development')) return email;
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  const visible = local.slice(0, 1);
  return `${visible}***@${domain}`;
}

function emitEmailMock({
  recipientEmail,
  recipientUserId,
  type,
  title,
  bookingId
}) {
  try {
    const payload = {
      timestamp: new Date().toISOString(),
      recipientEmail: maskEmailForLogs(recipientEmail),
      recipientUserId: recipientUserId ?? null,
      type,
      title,
      bookingId: bookingId ?? null
    };
    console.log(`[EMAIL-MOCK] ${JSON.stringify(payload)}`);
  } catch {
    // Never let mock logging throw
  }
}

export function sendNotification({
  recipientUserId = null,
  recipientEmail = null,
  bookingId = null,
  type,
  title,
  message,
  channel = 'both',
  scheduledSlot = null
}) {
  if (!recipientUserId && !recipientEmail) {
    return null;
  }

  const normalizedChannel = VALID_CHANNELS.has(channel) ? channel : 'both';

  const notification = notificationModel.createNotification({
    recipientUserId: recipientUserId ?? null,
    recipientEmail: recipientEmail ?? null,
    bookingId: bookingId ?? null,
    type,
    title,
    message,
    channel: normalizedChannel,
    scheduledSlot: scheduledSlot ?? null
  });

  if (normalizedChannel === 'email' || normalizedChannel === 'both') {
    emitEmailMock({
      recipientEmail,
      recipientUserId,
      type,
      title,
      bookingId
    });
  }

  return notification;
}

export function notifyBookingConfirmed(booking, payment) {
  if (!booking) return null;
  const { recipientUserId, recipientEmail, customerName } =
    getCustomerRecipient(booking);
  const amountPence =
    payment?.amount_pence ?? booking.total_price_pence ?? 0;

  return sendNotification({
    recipientUserId,
    recipientEmail,
    bookingId: booking.id,
    type: 'booking_confirmed',
    title: `Booking Confirmed (${booking.reference_code})`,
    message: `Thank you ${customerName}. Your ${booking.service_name || 'cleaning'} appointment (${booking.reference_code}) is confirmed for ${booking.scheduled_date} at ${booking.scheduled_time}. Total paid: ${formatGBP(amountPence)}.`,
    channel: 'both'
  });
}

export function notifyManagersNewBooking(booking) {
  if (!booking) return [];
  const managers = getActiveManagers();
  const { customerName } = getCustomerRecipient(booking);
  const totalText = formatGBP(booking.total_price_pence ?? 0);

  return managers
    .map((mgr) =>
      sendNotification({
        recipientUserId: mgr.id,
        recipientEmail: mgr.email,
        bookingId: booking.id,
        type: 'new_booking_alert',
        title: `New Booking Received (${booking.reference_code})`,
        message: `${customerName} booked ${booking.service_name || 'a clean'} in ${booking.postcode} for ${booking.scheduled_date} at ${booking.scheduled_time} (${totalText}). Ready for cleaner assignment.`,
        channel: 'both'
      })
    )
    .filter(Boolean);
}

export function notifyCleanerAssigned(
  booking,
  cleanerUser,
  previousCleanerId = null
) {
  if (!booking || !cleanerUser) {
    return { assignedNotification: null, previousCleanerNotification: null };
  }

  const assignedNotification = sendNotification({
    recipientUserId: cleanerUser.id,
    recipientEmail: cleanerUser.email,
    bookingId: booking.id,
    type: 'job_assigned',
    title: `New Job Assigned (${booking.reference_code})`,
    message: `You have been assigned to ${booking.service_name || 'a cleaning job'} (${booking.reference_code}) on ${booking.scheduled_date} at ${booking.scheduled_time} in ${booking.postcode} (${booking.address_line1}). Please review and acknowledge.`,
    channel: 'both'
  });

  let previousCleanerNotification = null;
  if (
    previousCleanerId &&
    Number(previousCleanerId) !== Number(cleanerUser.id)
  ) {
    const prevCleaner = userModel.findById(previousCleanerId);
    if (prevCleaner) {
      previousCleanerNotification = sendNotification({
        recipientUserId: prevCleaner.id,
        recipientEmail: prevCleaner.email,
        bookingId: booking.id,
        type: 'job_reassigned_away',
        title: `Job Reassigned (${booking.reference_code})`,
        message: `Booking ${booking.reference_code} on ${booking.scheduled_date} at ${booking.scheduled_time} (${booking.postcode}) has been reassigned to another specialist.`,
        channel: 'both'
      });
    }
  }

  return { assignedNotification, previousCleanerNotification };
}

export function notifyCustomerCleanerAssigned(booking, cleanerUser) {
  if (!booking || !cleanerUser) return null;
  const { recipientUserId, recipientEmail } = getCustomerRecipient(booking);

  // Strictly expose ONLY cleanerUser.full_name — never cleaner phone, email, or employee code.
  return sendNotification({
    recipientUserId,
    recipientEmail,
    bookingId: booking.id,
    type: 'cleaner_assigned',
    title: `Specialist Assigned (${booking.reference_code})`,
    message: `${cleanerUser.full_name} has been assigned to your cleaning appointment (${booking.reference_code}) on ${booking.scheduled_date} at ${booking.scheduled_time}.`,
    channel: 'both'
  });
}

export function notifyManagersCleanerAcknowledged(booking, cleanerUser) {
  if (!booking || !cleanerUser) return [];
  const managers = getActiveManagers();

  return managers
    .map((mgr) =>
      sendNotification({
        recipientUserId: mgr.id,
        recipientEmail: mgr.email,
        bookingId: booking.id,
        type: 'job_acknowledged',
        title: `Job Acknowledged (${booking.reference_code})`,
        message: `${cleanerUser.full_name} acknowledged booking ${booking.reference_code} scheduled for ${booking.scheduled_date} at ${booking.scheduled_time}.`,
        channel: 'in_app'
      })
    )
    .filter(Boolean);
}

export function notifyJobStatusUpdate(booking, cleanerUser, nextStatus) {
  if (!booking) {
    return { customerNotification: null, managerNotifications: [] };
  }

  const statusLabel = formatStatusLabel(nextStatus);
  const cleanerName = cleanerUser?.full_name || 'Your cleaning specialist';
  const { recipientUserId, recipientEmail } = getCustomerRecipient(booking);

  const customerMessage =
    nextStatus === 'on_the_way'
      ? `${cleanerName} is on the way to ${booking.address_line1} (${booking.postcode}) for booking ${booking.reference_code}.`
      : nextStatus === 'in_progress'
        ? `${cleanerName} has arrived and started your clean for booking ${booking.reference_code}.`
        : `Your booking ${booking.reference_code} status has been updated to ${statusLabel}.`;

  // Customer notification contains only cleanerName (never cleaner phone/email)
  const customerNotification = sendNotification({
    recipientUserId,
    recipientEmail,
    bookingId: booking.id,
    type: 'job_status_update',
    title: `Appointment ${statusLabel} (${booking.reference_code})`,
    message: customerMessage,
    channel: 'both'
  });

  const managers = getActiveManagers();
  const managerNotifications = managers
    .map((mgr) =>
      sendNotification({
        recipientUserId: mgr.id,
        recipientEmail: mgr.email,
        bookingId: booking.id,
        type: 'job_status_update',
        title: `Job ${statusLabel} (${booking.reference_code})`,
        message: `${cleanerName} marked booking ${booking.reference_code} (${booking.postcode}) as ${statusLabel}.`,
        channel: 'in_app'
      })
    )
    .filter(Boolean);

  return { customerNotification, managerNotifications };
}

export function notifyJobCompleted(booking, cleanerUser) {
  if (!booking) {
    return { customerNotification: null, managerNotifications: [] };
  }

  const cleanerName = cleanerUser?.full_name || 'Your cleaning specialist';
  const { recipientUserId, recipientEmail } = getCustomerRecipient(booking);

  // Customer notification contains only cleanerName (never cleaner phone/email)
  const customerNotification = sendNotification({
    recipientUserId,
    recipientEmail,
    bookingId: booking.id,
    type: 'job_completed',
    title: `Cleaning Completed (${booking.reference_code})`,
    message: `Your cleaning appointment (${booking.reference_code}) at ${booking.address_line1} has been completed by ${cleanerName}. Thank you for choosing Thames & Mayfair Cleaning.`,
    channel: 'both'
  });

  const managers = getActiveManagers();
  const managerNotifications = managers
    .map((mgr) =>
      sendNotification({
        recipientUserId: mgr.id,
        recipientEmail: mgr.email,
        bookingId: booking.id,
        type: 'job_completed',
        title: `Job Completed (${booking.reference_code})`,
        message: `${cleanerName} completed booking ${booking.reference_code} in ${booking.postcode}.`,
        channel: 'in_app'
      })
    )
    .filter(Boolean);

  return { customerNotification, managerNotifications };
}

export function notifyBookingCancelled(booking, refund, actorRole) {
  if (!booking) {
    return {
      customerNotification: null,
      cleanerNotification: null,
      managerNotifications: []
    };
  }

  const refundPence = Number(
    refund?.refundIncrementPence ?? refund?.refundAmountPence ?? 0
  );
  const refundNote =
    refundPence > 0
      ? ` A refund of ${formatGBP(refundPence)} has been processed.`
      : '';

  const { recipientUserId, recipientEmail } = getCustomerRecipient(booking);
  const customerNotification = sendNotification({
    recipientUserId,
    recipientEmail,
    bookingId: booking.id,
    type: 'booking_cancelled',
    title: `Booking Cancelled (${booking.reference_code})`,
    message: `Booking ${booking.reference_code} scheduled for ${booking.scheduled_date} at ${booking.scheduled_time} has been cancelled.${refundNote}`,
    channel: 'both'
  });

  let cleanerNotification = null;
  if (booking.cleaner_id) {
    const cleaner = getCleanerRecipient(booking);
    cleanerNotification = sendNotification({
      recipientUserId: cleaner.recipientUserId,
      recipientEmail: cleaner.recipientEmail,
      bookingId: booking.id,
      type: 'booking_cancelled',
      title: `Assigned Job Cancelled (${booking.reference_code})`,
      message: `Booking ${booking.reference_code} on ${booking.scheduled_date} at ${booking.scheduled_time} (${booking.postcode}) was cancelled by ${actorRole || 'customer'}.`,
      channel: 'both'
    });
  }

  const managers = getActiveManagers();
  const managerNotifications = managers
    .map((mgr) =>
      sendNotification({
        recipientUserId: mgr.id,
        recipientEmail: mgr.email,
        bookingId: booking.id,
        type: 'booking_cancelled',
        title: `Booking Cancelled (${booking.reference_code})`,
        message: `Booking ${booking.reference_code} (${booking.postcode}) was cancelled by ${actorRole || 'customer'}.${refundNote}`,
        channel: 'both'
      })
    )
    .filter(Boolean);

  return {
    customerNotification,
    cleanerNotification,
    managerNotifications
  };
}

export function notifyBookingRescheduled(booking, actorRole) {
  if (!booking) {
    return {
      customerNotification: null,
      cleanerNotification: null,
      managerNotifications: []
    };
  }

  const { recipientUserId, recipientEmail } = getCustomerRecipient(booking);
  const customerNotification = sendNotification({
    recipientUserId,
    recipientEmail,
    bookingId: booking.id,
    type: 'booking_rescheduled',
    title: `Booking Rescheduled (${booking.reference_code})`,
    message: `Your booking ${booking.reference_code} has been rescheduled to ${booking.scheduled_date} at ${booking.scheduled_time}.`,
    channel: 'both'
  });

  let cleanerNotification = null;
  if (booking.cleaner_id) {
    const cleaner = getCleanerRecipient(booking);
    cleanerNotification = sendNotification({
      recipientUserId: cleaner.recipientUserId,
      recipientEmail: cleaner.recipientEmail,
      bookingId: booking.id,
      type: 'booking_rescheduled',
      title: `Job Rescheduled (${booking.reference_code})`,
      message: `Booking ${booking.reference_code} (${booking.postcode}) has been rescheduled to ${booking.scheduled_date} at ${booking.scheduled_time}. Please review and acknowledge the updated time.`,
      channel: 'both'
    });
  }

  const managers = getActiveManagers();
  const managerNotifications = managers
    .map((mgr) =>
      sendNotification({
        recipientUserId: mgr.id,
        recipientEmail: mgr.email,
        bookingId: booking.id,
        type: 'booking_rescheduled',
        title: `Booking Rescheduled (${booking.reference_code})`,
        message: `Booking ${booking.reference_code} (${booking.postcode}) was rescheduled by ${actorRole || 'customer'} to ${booking.scheduled_date} at ${booking.scheduled_time}.`,
        channel: 'both'
      })
    )
    .filter(Boolean);

  return {
    customerNotification,
    cleanerNotification,
    managerNotifications
  };
}

export function notifyManagersJobReport(booking, cleanerUser, report) {
  if (!booking || !report) return [];
  const managers = getActiveManagers();
  const cleanerName = cleanerUser?.full_name || 'Cleaner';
  const isIssue = report.report_type === 'issue';

  const title = isIssue
    ? `HIGH PRIORITY Issue Report (${booking.reference_code})`
    : `Completion Report Submitted (${booking.reference_code})`;

  const message = isIssue
    ? `High priority ${report.severity || 'medium'}-severity property issue reported by ${cleanerName} on ${booking.reference_code} (${booking.postcode}): "${report.title}".`
    : `${cleanerName} submitted a completion report for ${booking.reference_code} (${booking.postcode}): "${report.title}".`;

  return managers
    .map((mgr) =>
      sendNotification({
        recipientUserId: mgr.id,
        recipientEmail: mgr.email,
        bookingId: booking.id,
        type: 'job_report',
        title,
        message,
        channel: isIssue ? 'both' : 'in_app'
      })
    )
    .filter(Boolean);
}

export function notifyRefundProcessed(booking, payment, refundAmountPence) {
  if (!booking) return null;
  const { recipientUserId, recipientEmail } = getCustomerRecipient(booking);
  const cardNote = payment?.card_last4
    ? ` to card ending in ${payment.card_last4}`
    : '';

  return sendNotification({
    recipientUserId,
    recipientEmail,
    bookingId: booking.id,
    type: 'refund_processed',
    title: `Refund Processed (${booking.reference_code})`,
    message: `A refund of ${formatGBP(refundAmountPence)} has been issued${cardNote} for booking ${booking.reference_code}.`,
    channel: 'both'
  });
}

function reminderExists(
  bookingId,
  recipientUserId,
  recipientEmail,
  scheduledSlot = ''
) {
  const row = queryGet(
    `SELECT id
     FROM notifications
     WHERE booking_id = ?
       AND type = 'appointment_reminder'
       AND COALESCE(recipient_user_id, 0) = COALESCE(?, 0)
       AND COALESCE(recipient_email, '') = COALESCE(?, '')
       AND COALESCE(scheduled_slot, '') = ?`,
    [
      bookingId,
      recipientUserId ?? null,
      recipientEmail ?? null,
      scheduledSlot ?? ''
    ]
  );
  return Boolean(row);
}

export function dispatchUpcomingReminders(now = new Date()) {
  const nowDate = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(nowDate.getTime())) {
    return { sentCount: 0, reminders: [] };
  }
  const windowEnd = new Date(nowDate.getTime() + 24 * 60 * 60 * 1000);

  const candidates = bookingModel.listBookings({
    status: ['confirmed', 'assigned', 'rescheduled']
  });

  const reminders = [];

  for (const b of candidates) {
    let startAt;
    try {
      startAt = combineScheduleDateTime(b.scheduled_date, b.scheduled_time);
    } catch {
      continue;
    }
    if (
      Number.isNaN(startAt.getTime()) ||
      startAt < nowDate ||
      startAt > windowEnd
    ) {
      continue;
    }

    const scheduledSlot = `${b.scheduled_date} ${b.scheduled_time}`;

    const { recipientUserId, recipientEmail, customerName } =
      getCustomerRecipient(b);
    if (recipientUserId || recipientEmail) {
      if (
        !reminderExists(b.id, recipientUserId, recipientEmail, scheduledSlot)
      ) {
        const cleanerNote = b.cleaner_name
          ? ` Your assigned specialist is ${b.cleaner_name}.`
          : '';
        const notif = sendNotification({
          recipientUserId,
          recipientEmail,
          bookingId: b.id,
          type: 'appointment_reminder',
          title: `Appointment Reminder (${b.reference_code})`,
          message: `Hello ${customerName}, this is a reminder for your ${b.service_name || 'cleaning'} appointment (${b.reference_code}) at ${b.address_line1} (${b.postcode}) on ${b.scheduled_date} at ${b.scheduled_time}.${cleanerNote}`,
          channel: 'both',
          scheduledSlot
        });
        if (notif) {
          reminders.push({
            bookingId: b.id,
            referenceCode: b.reference_code,
            recipientRole: b.customer_id ? 'customer' : 'guest',
            recipientUserId,
            recipientEmail,
            scheduledSlot,
            notification: notif
          });
        }
      }
    }

    if (b.cleaner_id) {
      const cleaner = getCleanerRecipient(b);
      if (
        (cleaner.recipientUserId || cleaner.recipientEmail) &&
        !reminderExists(
          b.id,
          cleaner.recipientUserId,
          cleaner.recipientEmail,
          scheduledSlot
        )
      ) {
        const notif = sendNotification({
          recipientUserId: cleaner.recipientUserId,
          recipientEmail: cleaner.recipientEmail,
          bookingId: b.id,
          type: 'appointment_reminder',
          title: `Upcoming Job Reminder (${b.reference_code})`,
          message: `Reminder: You are scheduled for ${b.service_name || 'a clean'} (${b.reference_code}) at ${b.address_line1} (${b.postcode}) on ${b.scheduled_date} at ${b.scheduled_time}.`,
          channel: 'both',
          scheduledSlot
        });
        if (notif) {
          reminders.push({
            bookingId: b.id,
            referenceCode: b.reference_code,
            recipientRole: 'cleaner',
            recipientUserId: cleaner.recipientUserId,
            recipientEmail: cleaner.recipientEmail,
            scheduledSlot,
            notification: notif
          });
        }
      }
    }
  }

  return {
    sentCount: reminders.length,
    reminders
  };
}
