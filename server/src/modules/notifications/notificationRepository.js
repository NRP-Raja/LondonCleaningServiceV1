import { queryAll, queryGet, execute } from '../../config/db.js';

export function createNotification({
  recipientUserId = null,
  recipientEmail = null,
  bookingId = null,
  type,
  title,
  message,
  channel = 'both',
  isRead = 0,
  scheduledSlot = null
}) {
  const res = execute(
    `INSERT INTO notifications (
      recipient_user_id, recipient_email, booking_id, type, title, message, channel, is_read, scheduled_slot
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      recipientUserId,
      recipientEmail,
      bookingId,
      type,
      title,
      message,
      channel,
      isRead ? 1 : 0,
      scheduledSlot
    ]
  );
  return queryGet('SELECT * FROM notifications WHERE id = ?', [
    res.lastInsertRowid
  ]);
}

export function findNotificationById(id) {
  return queryGet('SELECT * FROM notifications WHERE id = ?', [id]);
}

export function findNotificationWithBookingRef(id) {
  return queryGet(
    `SELECT n.*, b.reference_code
     FROM notifications n
     LEFT JOIN bookings b ON b.id = n.booking_id
     WHERE n.id = ?`,
    [id]
  );
}

export function listNotificationsForUser(
  userId,
  { unreadOnly = false, limit = 50 } = {}
) {
  const unreadClause = unreadOnly ? 'AND is_read = 0' : '';
  return queryAll(
    `SELECT n.*, b.reference_code
     FROM notifications n
     LEFT JOIN bookings b ON b.id = n.booking_id
     WHERE n.recipient_user_id = ? ${unreadClause}
     ORDER BY n.created_at DESC, n.id DESC
     LIMIT ?`,
    [userId, Number(limit)]
  );
}

export function countUnreadForUser(userId) {
  const row = queryGet(
    'SELECT COUNT(*) AS count FROM notifications WHERE recipient_user_id = ? AND is_read = 0',
    [userId]
  );
  return Number(row?.count || 0);
}

export function markAsRead(id, userId) {
  const res = execute(
    'UPDATE notifications SET is_read = 1 WHERE id = ? AND recipient_user_id = ?',
    [id, userId]
  );
  if (res.changes === 0) return null;
  return queryGet('SELECT * FROM notifications WHERE id = ?', [id]);
}

export function markAllAsRead(userId) {
  const res = execute(
    'UPDATE notifications SET is_read = 1 WHERE recipient_user_id = ? AND is_read = 0',
    [userId]
  );
  return res.changes;
}

export function reminderExists(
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
