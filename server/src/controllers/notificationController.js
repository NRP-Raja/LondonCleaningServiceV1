import { queryGet } from '../config/db.js';
import { env } from '../config/env.js';
import * as notificationModel from '../models/notificationModel.js';
import * as auditModel from '../models/auditModel.js';
import * as notificationService from '../services/notificationService.js';
import { AppError, asyncHandler } from '../middleware/validate.js';

export const listNotifications = asyncHandler(async (req, res) => {
  const unreadOnly =
    req.query?.unreadOnly === 'true' || req.query?.unread_only === 'true';
  const rawLimit = Number(req.query?.limit ?? 50);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(100, Math.floor(rawLimit)))
    : 50;

  const notifications = notificationModel.listNotificationsForUser(
    req.user.id,
    { unreadOnly, limit }
  );
  const unreadCount = notificationModel.countUnreadForUser(req.user.id);

  res.json({
    notifications,
    unreadCount
  });
});

export const markNotificationRead = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Invalid notification ID.'
    );
  }

  const existing = queryGet(
    'SELECT * FROM notifications WHERE id = ?',
    [id]
  );
  if (!existing) {
    throw new AppError(
      404,
      'NOTIFICATION_NOT_FOUND',
      'Notification not found.'
    );
  }

  if (Number(existing.recipient_user_id) !== Number(req.user.id)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'You do not have permission to update this notification.'
    );
  }

  if (!existing.is_read) {
    notificationModel.markAsRead(id, req.user.id);
  }

  const notification = queryGet(
    `SELECT n.*, b.reference_code
     FROM notifications n
     LEFT JOIN bookings b ON b.id = n.booking_id
     WHERE n.id = ?`,
    [id]
  );
  const unreadCount = notificationModel.countUnreadForUser(req.user.id);

  res.json({
    notification,
    unreadCount
  });
});

export const markAllNotificationsRead = asyncHandler(async (req, res) => {
  const updatedCount = notificationModel.markAllAsRead(req.user.id);

  res.json({
    updatedCount,
    unreadCount: 0
  });
});

export const runReminders = asyncHandler(async (req, res) => {
  let targetNow = new Date();
  const hasCustomNow =
    req.body?.now !== undefined &&
    req.body?.now !== null &&
    req.body?.now !== '';
  if (hasCustomNow) {
    const isTestEnv =
      env.nodeEnv === 'test' &&
      (process.env.NODE_ENV || env.nodeEnv) === 'test';
    if (!isTestEnv) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Custom "now" timestamp is only permitted in test environments.'
      );
    }
    const parsed = new Date(req.body.now);
    if (Number.isNaN(parsed.getTime())) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Invalid "now" timestamp supplied.'
      );
    }
    targetNow = parsed;
  }

  const result = notificationService.dispatchUpcomingReminders(targetNow);

  auditModel.recordAuditLog({
    actorUserId: req.user?.id ?? null,
    actorRole: req.user?.role ?? 'manager',
    action: 'notifications.reminders_run',
    targetType: 'notification',
    targetId: 'reminders',
    metadata: {
      sent_count: Number(result.sentCount ?? 0),
      skipped_count: Number(result.skippedCount ?? 0),
      target_now: targetNow.toISOString()
    }
  });

  res.json({
    sentCount: result.sentCount,
    reminders: result.reminders
  });
});
