-- Manual rollback script for 005_payments_auth_tokens_and_ops.sql
-- Stored outside server/src/db/migrations/ so migrate.js does not auto-execute it.
-- Execute inside a transaction with PRAGMA foreign_keys = ON after taking a backup
-- (e.g. `npm run backup:db`). WARNING: drops email_deliveries, auth_tokens,
-- payment_webhook_events, payment Stripe checkout/reconciliation columns, and users.email_verified_at.

DROP INDEX IF EXISTS idx_email_deliveries_status;
DROP INDEX IF EXISTS idx_email_deliveries_booking_id;
DROP INDEX IF EXISTS idx_email_deliveries_recipient;
DROP TABLE IF EXISTS email_deliveries;

DROP INDEX IF EXISTS idx_auth_tokens_expires_at;
DROP INDEX IF EXISTS idx_auth_tokens_user_purpose;
DROP INDEX IF EXISTS idx_auth_tokens_email_purpose;
DROP TABLE IF EXISTS auth_tokens;

DROP INDEX IF EXISTS idx_payment_webhook_events_payment_id;
DROP INDEX IF EXISTS idx_payment_webhook_events_booking_id;
DROP INDEX IF EXISTS idx_payment_webhook_events_status;
DROP TABLE IF EXISTS payment_webhook_events;

DROP INDEX IF EXISTS idx_payments_provider_status_created;
DROP INDEX IF EXISTS idx_payments_checkout_session;

-- Drop columns added in 005 (SQLite >= 3.35)
ALTER TABLE payments DROP COLUMN reconciled_at;
ALTER TABLE payments DROP COLUMN settled_at;
ALTER TABLE payments DROP COLUMN payment_intent_status;
ALTER TABLE payments DROP COLUMN provider_checkout_session_id;

ALTER TABLE users DROP COLUMN email_verified_at;

-- Remove migration record so 005 can be re-applied cleanly
DELETE FROM schema_migrations WHERE filename = '005_payments_auth_tokens_and_ops.sql';
