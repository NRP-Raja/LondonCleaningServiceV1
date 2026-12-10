-- Manual rollback script for 002_data_integrity_and_audit.sql
-- Stored outside server/src/db/migrations/ so migrate.js does not auto-execute it.
-- Execute inside a transaction with PRAGMA foreign_keys = ON after taking a backup
-- (e.g. `npm run backup:db`). WARNING: drops refunds, booking_assignments,
-- idempotency_keys, and audit_logs tables along with their records.

-- 1. Drop triggers added in 002
DROP TRIGGER IF EXISTS trg_cleaner_availability_validate_insert;
DROP TRIGGER IF EXISTS trg_cleaner_availability_validate_update;
DROP TRIGGER IF EXISTS trg_audit_logs_no_update;
DROP TRIGGER IF EXISTS trg_audit_logs_no_delete;
DROP TRIGGER IF EXISTS trg_refunds_prevent_over_refund;

-- 2. Drop indexes added in 002
DROP INDEX IF EXISTS idx_bookings_cleaner_date_status;
DROP INDEX IF EXISTS idx_notifications_booking_type;
DROP INDEX IF EXISTS idx_users_email_nocase;
DROP INDEX IF EXISTS idx_bookings_ref_upper;
DROP INDEX IF EXISTS idx_payments_one_active_per_booking;

-- 3. Drop new tables added in 002 (refunds first so payments can be rebuilt)
DROP TABLE IF EXISTS refunds;
DROP TABLE IF EXISTS booking_assignments;
DROP TABLE IF EXISTS idempotency_keys;
DROP TABLE IF EXISTS audit_logs;

-- 4. Restore payments to 001 schema (ON DELETE CASCADE, no version/updated_at)
CREATE TABLE payments_old (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'simulated_stripe',
  provider_payment_id TEXT NOT NULL UNIQUE,
  amount_pence INTEGER NOT NULL CHECK (amount_pence >= 0),
  currency TEXT NOT NULL DEFAULT 'GBP',
  status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'partially_refunded', 'refunded')),
  card_brand TEXT,
  card_last4 TEXT,
  refunded_amount_pence INTEGER NOT NULL DEFAULT 0 CHECK (refunded_amount_pence >= 0),
  refund_reason TEXT,
  refunded_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO payments_old (
  id, booking_id, provider, provider_payment_id, amount_pence, currency,
  status, card_brand, card_last4, refunded_amount_pence, refund_reason,
  refunded_at, created_at
)
SELECT
  id, booking_id, provider, provider_payment_id, amount_pence, currency,
  status, card_brand, card_last4, refunded_amount_pence, refund_reason,
  refunded_at, created_at
FROM payments;

DROP TABLE payments;
ALTER TABLE payments_old RENAME TO payments;
CREATE INDEX IF NOT EXISTS idx_payments_booking_id ON payments(booking_id);

-- 5. Restore booking_events to 001 schema (ON DELETE CASCADE)
CREATE TABLE booking_events_old (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_role TEXT,
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO booking_events_old (
  id, booking_id, actor_user_id, actor_role, event_type,
  from_status, to_status, metadata_json, created_at
)
SELECT
  id, booking_id, actor_user_id, actor_role, event_type,
  from_status, to_status, metadata_json, created_at
FROM booking_events;

DROP TABLE booking_events;
ALTER TABLE booking_events_old RENAME TO booking_events;
CREATE INDEX IF NOT EXISTS idx_booking_events_booking_id ON booking_events(booking_id);

-- 6. Restore job_reports to 001 schema (ON DELETE CASCADE)
CREATE TABLE job_reports_old (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  cleaner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  report_type TEXT NOT NULL CHECK (report_type IN ('completion', 'issue')),
  severity TEXT NOT NULL DEFAULT 'low' CHECK (severity IN ('low', 'medium', 'high')),
  title TEXT NOT NULL,
  notes TEXT DEFAULT '',
  photo_url TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewed', 'resolved')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO job_reports_old (
  id, booking_id, cleaner_id, report_type, severity,
  title, notes, photo_url, status, created_at
)
SELECT
  id, booking_id, cleaner_id, report_type, severity,
  title, notes, photo_url, status, created_at
FROM job_reports;

DROP TABLE job_reports;
ALTER TABLE job_reports_old RENAME TO job_reports;
CREATE INDEX IF NOT EXISTS idx_job_reports_booking_id ON job_reports(booking_id);
CREATE INDEX IF NOT EXISTS idx_job_reports_status ON job_reports(status);

-- 7. Drop columns added to bookings in 002 (SQLite >= 3.35)
ALTER TABLE bookings DROP COLUMN version;
ALTER TABLE bookings DROP COLUMN original_scheduled_date;
ALTER TABLE bookings DROP COLUMN original_scheduled_time;
ALTER TABLE bookings DROP COLUMN reschedule_count;

-- 8. Remove migration record so 002 can be re-applied cleanly
DELETE FROM schema_migrations WHERE filename = '002_data_integrity_and_audit.sql';
