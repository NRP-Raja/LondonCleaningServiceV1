-- Phase 1 Data Integrity, Concurrency, Idempotency, and Audit Migration
-- Executed inside a transaction by migrate.js with PRAGMA foreign_keys = ON.

-- ============================================================================
-- (a) bookings: additive columns for optimistic locking & reschedule history
-- ============================================================================
ALTER TABLE bookings ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);
ALTER TABLE bookings ADD COLUMN original_scheduled_date TEXT;
ALTER TABLE bookings ADD COLUMN original_scheduled_time TEXT;
ALTER TABLE bookings ADD COLUMN reschedule_count INTEGER NOT NULL DEFAULT 0 CHECK (reschedule_count >= 0);

UPDATE bookings
SET original_scheduled_date = COALESCE(original_scheduled_date, scheduled_date),
    original_scheduled_time = COALESCE(original_scheduled_time, scheduled_time);

-- ============================================================================
-- (b) payments: safe table rebuild (RESTRICT FK, version, updated_at, refund cap)
-- ============================================================================
CREATE TABLE payments_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE RESTRICT,
  provider TEXT NOT NULL DEFAULT 'simulated_stripe',
  provider_payment_id TEXT NOT NULL UNIQUE,
  amount_pence INTEGER NOT NULL CHECK (amount_pence >= 0),
  currency TEXT NOT NULL DEFAULT 'GBP',
  status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'partially_refunded', 'refunded')),
  card_brand TEXT,
  card_last4 TEXT,
  refunded_amount_pence INTEGER NOT NULL DEFAULT 0 CHECK (refunded_amount_pence >= 0 AND refunded_amount_pence <= amount_pence),
  refund_reason TEXT,
  refunded_at TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO payments_new (
  id, booking_id, provider, provider_payment_id, amount_pence, currency,
  status, card_brand, card_last4, refunded_amount_pence, refund_reason,
  refunded_at, version, created_at, updated_at
)
SELECT
  id, booking_id, provider, provider_payment_id, amount_pence, currency,
  status, card_brand, card_last4, refunded_amount_pence, refund_reason,
  refunded_at, 1, created_at, COALESCE(refunded_at, created_at, datetime('now'))
FROM payments;

DROP TABLE payments;
ALTER TABLE payments_new RENAME TO payments;

CREATE INDEX IF NOT EXISTS idx_payments_booking_id ON payments(booking_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_one_active_per_booking
  ON payments(booking_id)
  WHERE status IN ('succeeded', 'partially_refunded', 'refunded');

-- ============================================================================
-- (c) booking_events: safe table rebuild (ON DELETE RESTRICT on booking_id)
-- ============================================================================
CREATE TABLE booking_events_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE RESTRICT,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_role TEXT,
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO booking_events_new (
  id, booking_id, actor_user_id, actor_role, event_type,
  from_status, to_status, metadata_json, created_at
)
SELECT
  id, booking_id, actor_user_id, actor_role, event_type,
  from_status, to_status, metadata_json, created_at
FROM booking_events;

DROP TABLE booking_events;
ALTER TABLE booking_events_new RENAME TO booking_events;

CREATE INDEX IF NOT EXISTS idx_booking_events_booking_id ON booking_events(booking_id);

-- ============================================================================
-- (d) job_reports: safe table rebuild (ON DELETE RESTRICT on booking_id & cleaner_id)
-- ============================================================================
CREATE TABLE job_reports_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE RESTRICT,
  cleaner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  report_type TEXT NOT NULL CHECK (report_type IN ('completion', 'issue')),
  severity TEXT NOT NULL DEFAULT 'low' CHECK (severity IN ('low', 'medium', 'high')),
  title TEXT NOT NULL,
  notes TEXT DEFAULT '',
  photo_url TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewed', 'resolved')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO job_reports_new (
  id, booking_id, cleaner_id, report_type, severity,
  title, notes, photo_url, status, created_at
)
SELECT
  id, booking_id, cleaner_id, report_type, severity,
  title, notes, photo_url, status, created_at
FROM job_reports;

DROP TABLE job_reports;
ALTER TABLE job_reports_new RENAME TO job_reports;

CREATE INDEX IF NOT EXISTS idx_job_reports_booking_id ON job_reports(booking_id);
CREATE INDEX IF NOT EXISTS idx_job_reports_status ON job_reports(status);

-- ============================================================================
-- (e) booking_assignments: structured assignment history & single active guard
-- ============================================================================
CREATE TABLE IF NOT EXISTS booking_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE RESTRICT,
  cleaner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  assigned_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  override_forced INTEGER NOT NULL DEFAULT 0 CHECK (override_forced IN (0, 1)),
  override_reason TEXT,
  unassigned_reason TEXT,
  assigned_at TEXT NOT NULL DEFAULT (datetime('now')),
  unassigned_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_booking_assignments_one_active
  ON booking_assignments(booking_id)
  WHERE is_active = 1;

CREATE INDEX IF NOT EXISTS idx_booking_assignments_cleaner_active
  ON booking_assignments(cleaner_id, is_active);

CREATE INDEX IF NOT EXISTS idx_booking_assignments_booking_id
  ON booking_assignments(booking_id);

INSERT INTO booking_assignments (
  booking_id,
  cleaner_id,
  assigned_by_user_id,
  is_active,
  override_forced,
  override_reason,
  unassigned_reason,
  assigned_at,
  unassigned_at
)
SELECT
  b.id,
  b.cleaner_id,
  NULL,
  CASE WHEN b.status IN ('cancelled', 'completed') THEN 0 ELSE 1 END,
  0,
  NULL,
  CASE
    WHEN b.status = 'cancelled' THEN 'booking_cancelled'
    WHEN b.status = 'completed' THEN 'booking_completed'
    ELSE NULL
  END,
  COALESCE(b.updated_at, b.created_at, datetime('now')),
  CASE
    WHEN b.status = 'cancelled' THEN COALESCE(b.cancelled_at, b.updated_at, datetime('now'))
    WHEN b.status = 'completed' THEN COALESCE(b.completed_at, b.updated_at, datetime('now'))
    ELSE NULL
  END
FROM bookings b
WHERE b.cleaner_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM booking_assignments ba WHERE ba.booking_id = b.id
  );

-- ============================================================================
-- (f) refunds: immutable refund ledger + over-refund guard trigger + backfill
-- ============================================================================
CREATE TABLE IF NOT EXISTS refunds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id INTEGER NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE RESTRICT,
  provider_refund_id TEXT NOT NULL UNIQUE,
  amount_pence INTEGER NOT NULL CHECK (amount_pence > 0),
  currency TEXT NOT NULL DEFAULT 'GBP',
  reason TEXT NOT NULL DEFAULT '',
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_role TEXT,
  idempotency_key TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_refunds_payment_id ON refunds(payment_id);
CREATE INDEX IF NOT EXISTS idx_refunds_booking_id ON refunds(booking_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_refunds_idempotency
  ON refunds(payment_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS trg_refunds_prevent_over_refund
BEFORE INSERT ON refunds
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'Refund exceeds payment amount')
  WHERE (
    SELECT COALESCE(SUM(amount_pence), 0)
    FROM refunds
    WHERE payment_id = NEW.payment_id
  ) + NEW.amount_pence > (
    SELECT amount_pence
    FROM payments
    WHERE id = NEW.payment_id
  );
END;

INSERT INTO refunds (
  payment_id,
  booking_id,
  provider_refund_id,
  amount_pence,
  currency,
  reason,
  actor_user_id,
  actor_role,
  idempotency_key,
  created_at
)
SELECT
  p.id,
  p.booking_id,
  'legacy_re_' || p.id,
  p.refunded_amount_pence,
  p.currency,
  COALESCE(p.refund_reason, ''),
  NULL,
  'system',
  NULL,
  COALESCE(p.refunded_at, p.updated_at, p.created_at, datetime('now'))
FROM payments p
WHERE p.refunded_amount_pence > 0
  AND NOT EXISTS (
    SELECT 1 FROM refunds r WHERE r.payment_id = p.id
  );

-- ============================================================================
-- (g) idempotency_keys: request deduplication store
-- ============================================================================
CREATE TABLE IF NOT EXISTS idempotency_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  UNIQUE(scope, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_idempotency_keys_expires_at
  ON idempotency_keys(expires_at);

-- ============================================================================
-- (h) audit_logs: append-only administrative & security audit trail
-- ============================================================================
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  before_json TEXT,
  after_json TEXT,
  reason TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_target ON audit_logs(target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actor_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action, created_at);

CREATE TRIGGER IF NOT EXISTS trg_audit_logs_no_update
BEFORE UPDATE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'audit_logs is append-only and cannot be updated');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_logs_no_delete
BEFORE DELETE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'audit_logs is append-only and cannot be deleted');
END;

-- ============================================================================
-- (i) Missing performance indexes & schedule invariants (DI-7)
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_bookings_cleaner_date_status
  ON bookings(cleaner_id, scheduled_date, status);

CREATE INDEX IF NOT EXISTS idx_notifications_booking_type
  ON notifications(booking_id, type);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_nocase
  ON users(lower(email));

CREATE INDEX IF NOT EXISTS idx_bookings_ref_upper
  ON bookings(upper(reference_code));

CREATE TRIGGER IF NOT EXISTS trg_cleaner_availability_validate_insert
BEFORE INSERT ON cleaner_availability
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'cleaner_availability requires start_time < end_time')
  WHERE NEW.start_time >= NEW.end_time;

  SELECT RAISE(ABORT, 'cleaner_availability requires exactly one of day_of_week or specific_date')
  WHERE (NEW.day_of_week IS NOT NULL) = (NEW.specific_date IS NOT NULL);
END;

CREATE TRIGGER IF NOT EXISTS trg_cleaner_availability_validate_update
BEFORE UPDATE ON cleaner_availability
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'cleaner_availability requires start_time < end_time')
  WHERE NEW.start_time >= NEW.end_time;

  SELECT RAISE(ABORT, 'cleaner_availability requires exactly one of day_of_week or specific_date')
  WHERE (NEW.day_of_week IS NOT NULL) = (NEW.specific_date IS NOT NULL);
END;
