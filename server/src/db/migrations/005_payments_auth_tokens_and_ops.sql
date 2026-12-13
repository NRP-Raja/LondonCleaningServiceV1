-- Phase 4 Stripe Payments, Webhook Idempotency, Auth Tokens, and Operational Email Delivery
-- Executed inside a transaction by migrate.js with PRAGMA foreign_keys = ON.

-- ============================================================================
-- (a) users: email verification timestamp
-- ============================================================================
ALTER TABLE users ADD COLUMN email_verified_at TEXT;

-- ============================================================================
-- (b) payments: Stripe Checkout session, intent status, and reconciliation timestamps
-- ============================================================================
ALTER TABLE payments ADD COLUMN provider_checkout_session_id TEXT;
ALTER TABLE payments ADD COLUMN payment_intent_status TEXT;
ALTER TABLE payments ADD COLUMN settled_at TEXT;
ALTER TABLE payments ADD COLUMN reconciled_at TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_checkout_session
  ON payments(provider_checkout_session_id)
  WHERE provider_checkout_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payments_provider_status_created
  ON payments(provider, status, created_at);

-- ============================================================================
-- (c) payment_webhook_events: Stripe webhook replay protection & audit trail
-- ============================================================================
CREATE TABLE IF NOT EXISTS payment_webhook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL DEFAULT 'stripe',
  provider_event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'processed', 'ignored', 'failed')),
  booking_id INTEGER REFERENCES bookings(id) ON DELETE SET NULL,
  payment_id INTEGER REFERENCES payments(id) ON DELETE SET NULL,
  error_message TEXT,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  processed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_status
  ON payment_webhook_events(status, received_at);
CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_booking_id
  ON payment_webhook_events(booking_id);
CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_payment_id
  ON payment_webhook_events(payment_id);

-- ============================================================================
-- (d) auth_tokens: password reset, email verification, and guest claim OTPs
-- ============================================================================
CREATE TABLE IF NOT EXISTS auth_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('password_reset', 'email_verify', 'guest_claim_otp')),
  token_hash TEXT NOT NULL UNIQUE,
  metadata_json TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_auth_tokens_email_purpose
  ON auth_tokens(lower(email), purpose, created_at);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user_purpose
  ON auth_tokens(user_id, purpose);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_expires_at
  ON auth_tokens(expires_at);

-- ============================================================================
-- (e) email_deliveries: outbound transactional email ledger
-- ============================================================================
CREATE TABLE IF NOT EXISTS email_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  provider_message_id TEXT,
  recipient_email TEXT NOT NULL,
  type TEXT NOT NULL,
  subject TEXT NOT NULL,
  booking_id INTEGER REFERENCES bookings(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('sent', 'failed', 'mocked')),
  attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_email_deliveries_recipient
  ON email_deliveries(lower(recipient_email), created_at);
CREATE INDEX IF NOT EXISTS idx_email_deliveries_booking_id
  ON email_deliveries(booking_id);
CREATE INDEX IF NOT EXISTS idx_email_deliveries_status
  ON email_deliveries(status, created_at);
