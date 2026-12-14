import { queryAll, queryGet, execute, withTransaction } from '../../config/db.js';

export function findActiveAssignment(bookingId) {
  return queryGet(
    `SELECT ba.*,
            cl.full_name AS cleaner_name,
            ab.full_name AS assigned_by_name
     FROM booking_assignments ba
     LEFT JOIN users cl ON cl.id = ba.cleaner_id
     LEFT JOIN users ab ON ab.id = ba.assigned_by_user_id
     WHERE ba.booking_id = ?
       AND ba.is_active = 1
     LIMIT 1`,
    [bookingId]
  );
}

export function recordAssignment({
  bookingId,
  cleanerId,
  assignedByUserId = null,
  overrideForced = false,
  overrideReason = null
}) {
  return withTransaction(() => {
    execute(
      `UPDATE booking_assignments
       SET is_active = 0,
           unassigned_reason = COALESCE(unassigned_reason, 'reassigned'),
           unassigned_at = COALESCE(unassigned_at, datetime('now'))
       WHERE booking_id = ?
         AND is_active = 1`,
      [bookingId]
    );

    const cleanOverrideReason =
      overrideReason !== undefined &&
      overrideReason !== null &&
      String(overrideReason).trim() !== ''
        ? String(overrideReason).trim()
        : null;

    const res = execute(
      `INSERT INTO booking_assignments (
        booking_id,
        cleaner_id,
        assigned_by_user_id,
        is_active,
        override_forced,
        override_reason
      ) VALUES (?, ?, ?, 1, ?, ?)`,
      [
        bookingId,
        cleanerId,
        assignedByUserId ?? null,
        overrideForced ? 1 : 0,
        cleanOverrideReason
      ]
    );

    return queryGet(
      `SELECT ba.*,
              cl.full_name AS cleaner_name,
              ab.full_name AS assigned_by_name
       FROM booking_assignments ba
       LEFT JOIN users cl ON cl.id = ba.cleaner_id
       LEFT JOIN users ab ON ab.id = ba.assigned_by_user_id
       WHERE ba.id = ?`,
      [res.lastInsertRowid]
    );
  });
}

export function deactivateActiveAssignment(bookingId, reason = null) {
  const cleanReason =
    reason !== undefined && reason !== null && String(reason).trim() !== ''
      ? String(reason).trim()
      : null;

  const res = execute(
    `UPDATE booking_assignments
     SET is_active = 0,
         unassigned_reason = COALESCE(?, unassigned_reason),
         unassigned_at = datetime('now')
     WHERE booking_id = ?
       AND is_active = 1`,
    [cleanReason, bookingId]
  );

  return res.changes;
}

export function listAssignmentsForBooking(bookingId) {
  return queryAll(
    `SELECT ba.*,
            cl.full_name AS cleaner_name,
            ab.full_name AS assigned_by_name
     FROM booking_assignments ba
     LEFT JOIN users cl ON cl.id = ba.cleaner_id
     LEFT JOIN users ab ON ab.id = ba.assigned_by_user_id
     WHERE ba.booking_id = ?
     ORDER BY ba.assigned_at ASC, ba.id ASC`,
    [bookingId]
  );
}
