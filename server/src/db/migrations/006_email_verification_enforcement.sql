-- Enforce email verification via is_verified flag on users
-- Executed inside a transaction by migrate.js with PRAGMA foreign_keys = ON.

ALTER TABLE users ADD COLUMN is_verified INTEGER NOT NULL DEFAULT 0 CHECK (is_verified IN (0, 1));

UPDATE users
SET is_verified = 1,
    email_verified_at = COALESCE(email_verified_at, datetime('now'))
WHERE email_verified_at IS NOT NULL
   OR role IN ('manager', 'cleaner');
