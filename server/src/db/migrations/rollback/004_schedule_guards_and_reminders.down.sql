-- Manual rollback script for 004_schedule_guards_and_reminders.sql
-- Stored outside server/src/db/migrations/ so migrate.js does not auto-execute it.
-- Execute inside a transaction with PRAGMA foreign_keys = ON after taking a backup
-- (e.g. `npm run backup:db`). WARNING: drops lifecycle timestamp columns on bookings
-- and the scheduled_slot column on notifications.

DROP INDEX IF EXISTS idx_notifications_reminder_slot;

-- Drop columns added in 004 (SQLite >= 3.35)
ALTER TABLE notifications DROP COLUMN scheduled_slot;
ALTER TABLE bookings DROP COLUMN started_at;
ALTER TABLE bookings DROP COLUMN on_the_way_at;
ALTER TABLE bookings DROP COLUMN acknowledged_at;

-- Remove migration record so 004 can be re-applied cleanly
DELETE FROM schema_migrations WHERE filename = '004_schedule_guards_and_reminders.sql';
