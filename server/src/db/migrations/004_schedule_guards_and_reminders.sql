-- Phase 3 Schedule Guards, Lifecycle Timestamps, and Per-Slot Reminder Deduplication
-- Executed inside a transaction by migrate.js with PRAGMA foreign_keys = ON.

ALTER TABLE bookings ADD COLUMN acknowledged_at TEXT;
ALTER TABLE bookings ADD COLUMN on_the_way_at TEXT;
ALTER TABLE bookings ADD COLUMN started_at TEXT;

ALTER TABLE notifications ADD COLUMN scheduled_slot TEXT;

UPDATE notifications
SET scheduled_slot = (
  SELECT b.scheduled_date || ' ' || b.scheduled_time
  FROM bookings b
  WHERE b.id = notifications.booking_id
)
WHERE type = 'appointment_reminder'
  AND booking_id IS NOT NULL
  AND scheduled_slot IS NULL;

CREATE INDEX IF NOT EXISTS idx_notifications_reminder_slot
  ON notifications(booking_id, type, scheduled_slot);
