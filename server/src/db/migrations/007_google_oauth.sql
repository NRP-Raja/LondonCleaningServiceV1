-- Add optional Google OAuth subject identifier to users
-- Executed inside a transaction by migrate.js with PRAGMA foreign_keys = ON.

ALTER TABLE users ADD COLUMN google_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_id ON users(google_id) WHERE google_id IS NOT NULL;
