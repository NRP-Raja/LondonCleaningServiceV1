-- Manual rollback script for 007_google_oauth.sql
-- Stored outside server/src/db/migrations/ so migrate.js does not auto-execute it.
-- Execute inside a transaction with PRAGMA foreign_keys = ON after taking a backup.

DROP INDEX IF EXISTS idx_users_google_id;
ALTER TABLE users DROP COLUMN google_id;

DELETE FROM schema_migrations WHERE filename = '007_google_oauth.sql';
