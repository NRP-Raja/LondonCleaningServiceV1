import { queryGet, execute } from '../../config/db.js';

const SQLITE_UTC_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

function formatSqliteUtc(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function normalizeExpiresAt(expiresAt) {
  if (expiresAt instanceof Date && !Number.isNaN(expiresAt.getTime())) {
    return formatSqliteUtc(expiresAt);
  }
  if (typeof expiresAt === 'number' && Number.isFinite(expiresAt)) {
    const ms = expiresAt < 1e12 ? expiresAt * 1000 : expiresAt;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return formatSqliteUtc(d);
    }
  }
  if (typeof expiresAt === 'string') {
    const trimmed = expiresAt.trim();
    if (SQLITE_UTC_RE.test(trimmed)) {
      return trimmed;
    }
    if (trimmed) {
      const parsed = new Date(trimmed);
      if (!Number.isNaN(parsed.getTime())) {
        return formatSqliteUtc(parsed);
      }
    }
  }
  return formatSqliteUtc(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));
}

export function revokeToken({ jti, userId = null, expiresAt } = {}) {
  const cleanJti = typeof jti === 'string' ? jti.trim() : '';
  if (!cleanJti) return null;

  const cleanExpiresAt = normalizeExpiresAt(expiresAt);
  const cleanUserId =
    userId !== undefined && userId !== null && Number.isFinite(Number(userId))
      ? Number(userId)
      : null;

  execute(
    `INSERT INTO revoked_tokens (jti, user_id, expires_at)
     VALUES (?, ?, ?)
     ON CONFLICT(jti) DO UPDATE SET
       user_id = COALESCE(excluded.user_id, revoked_tokens.user_id),
       expires_at = excluded.expires_at,
       revoked_at = datetime('now')`,
    [cleanJti, cleanUserId, cleanExpiresAt]
  );

  return queryGet('SELECT * FROM revoked_tokens WHERE jti = ?', [cleanJti]);
}

export function isTokenRevoked(jti) {
  const cleanJti = typeof jti === 'string' ? jti.trim() : '';
  if (!cleanJti) return false;
  const row = queryGet(
    'SELECT 1 AS revoked FROM revoked_tokens WHERE jti = ? LIMIT 1',
    [cleanJti]
  );
  return Boolean(row?.revoked);
}

export function pruneExpiredRevokedTokens() {
  const res = execute(
    "DELETE FROM revoked_tokens WHERE expires_at <= datetime('now')"
  );
  return res.changes;
}
