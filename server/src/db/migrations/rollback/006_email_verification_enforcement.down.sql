-- Manual rollback script for 006_email_verification_enforcement.sql
-- Stored outside server/src/db/migrations/ so migrate.js does not auto-execute it.
-- Execute inside a transaction with PRAGMA foreign_keys = ON after taking a backup.

ALTER TABLE users DROP COLUMN is_verified;

DELETE FROM schema_migrations WHERE filename = '006_email_verification_enforcement.sql';
