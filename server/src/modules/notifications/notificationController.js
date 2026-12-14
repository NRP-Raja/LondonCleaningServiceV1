import * as notificationService from './notificationService.js';
import { asyncHandler } from '../../middleware/validate.js';

export const listNotifications = asyncHandler(async (req, res) => {
  const unreadOnly =
    req.query?.unreadOnly === 'true' || req.query?.unread_only === 'true';
  const rawLimit = Number(req.query?.limit ?? 50);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(100, Math.floor(rawLimit)))
    : 50;

  const result = notificationService.listUserNotifications(req.user.id, {
    unreadOnly,
    limit
  });

  res.json(result);
});

export const markNotificationRead = asyncHandler(async (req, res) => {
  const result = notificationService.markUserNotificationRead(
    req.params.id,
    req.user.id
  );
  res.json(result);
});

export const markAllNotificationsRead = asyncHandler(async (req, res) => {
  const result = notificationService.markAllUserNotificationsRead(req.user.id);
  res.json(result);
});

export const runReminders = asyncHandler(async (req, res) => {
  const result = notificationService.runManualReminders({
    actorUser: req.user,
    customNow: req.body?.now
  });
  res.json(result);
});
