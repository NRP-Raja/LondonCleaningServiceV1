-- Manual rollback script for 003_auth_security.sql
-- Stored outside server/src/db/migrations/ so migrate.js does not auto-execute it.
-- Execute inside a transaction with PRAGMA foreign_keys = ON after taking a backup
-- (e.g. `npm run backup:db`). WARNING: drops revoked_tokens table and resets token_version.

DROP INDEX IF EXISTS idx_revoked_tokens_user_id;
DROP INDEX IF EXISTS idx_revoked_tokens_expires_at;
DROP TABLE IF EXISTS revoked_tokens;

-- Drop column added to users in 003 (SQLite >= 3.35)
ALTER TABLE users DROP COLUMN token_version;

-- Remove migration record so 003 can be re-applied cleanly
DELETE FROM schema_migrations WHERE filename = '003_auth_security.sql';
