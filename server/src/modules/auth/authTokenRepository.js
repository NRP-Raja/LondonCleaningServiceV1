import crypto from 'node:crypto';
import { queryAll, queryGet, execute } from '../../config/db.js';

function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function formatTokenRow(row) {
  if (!row) return null;
  return {
    ...row,
    metadata: safeJsonParse(row.metadata_json, null)
  };
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function matchesReferenceCode(row, referenceCode) {
  if (!referenceCode) return true;
  const target = String(referenceCode).trim().toUpperCase();
  const meta = safeJsonParse(row.metadata_json, {});
  const rowRef =
    meta?.reference_code ?? meta?.referenceCode ?? null;
  return typeof rowRef === 'string' && rowRef.trim().toUpperCase() === target;
}

export function hashToken(rawToken) {
  return crypto
    .createHash('sha256')
    .update(String(rawToken ?? '').trim())
    .digest('hex');
}

export function getCooldownRemainingSeconds({
  email,
  purpose,
  referenceCode = null,
  cooldownSeconds = 60
}) {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail || !purpose || cooldownSeconds <= 0) return 0;

  const rows = queryAll(
    `SELECT * FROM auth_tokens
     WHERE lower(email) = ? AND purpose = ?
     ORDER BY created_at DESC, id DESC
     LIMIT 20`,
    [cleanEmail, String(purpose).trim()]
  );

  const latest = rows.find((row) => matchesReferenceCode(row, referenceCode));
  if (!latest) return 0;

  const createdMs = Date.parse(latest.created_at);
  if (Number.isNaN(createdMs)) return 0;

  const remainingMs = cooldownSeconds * 1000 - (Date.now() - createdMs);
  if (remainingMs <= 0) return 0;
  return Math.ceil(remainingMs / 1000);
}

export function invalidateOpenTokens({
  email,
  purpose,
  referenceCode = null
}) {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail || !purpose) return 0;

  const rows = queryAll(
    `SELECT id, metadata_json FROM auth_tokens
     WHERE lower(email) = ? AND purpose = ? AND used_at IS NULL`,
    [cleanEmail, String(purpose).trim()]
  );

  const matchingIds = rows
    .filter((row) => matchesReferenceCode(row, referenceCode))
    .map((row) => row.id);

  if (matchingIds.length === 0) return 0;

  const nowIso = new Date().toISOString();
  const placeholders = matchingIds.map(() => '?').join(', ');
  const res = execute(
    `UPDATE auth_tokens SET used_at = ? WHERE id IN (${placeholders}) AND used_at IS NULL`,
    [nowIso, ...matchingIds]
  );
  return res.changes;
}

export function createAuthToken({
  userId = null,
  email,
  purpose,
  rawToken,
  ttlSeconds = 900,
  maxAttempts = 5,
  metadata = null
}) {
  const cleanEmail = normalizeEmail(email);
  const nowMs = Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(
    nowMs + Math.max(1, Number(ttlSeconds) || 900) * 1000
  ).toISOString();
  const tokenHash = hashToken(rawToken);
  const metadataJson =
    metadata === null || metadata === undefined
      ? null
      : typeof metadata === 'string'
        ? metadata
        : JSON.stringify(metadata);

  // Clean up already-used or expired rows that share the same token hash so
  // 6-digit OTPs never collide with spent rows on the UNIQUE(token_hash) constraint.
  execute(
    'DELETE FROM auth_tokens WHERE token_hash = ? AND (used_at IS NOT NULL OR expires_at <= ?)',
    [tokenHash, createdAt]
  );

  const res = execute(
    `INSERT INTO auth_tokens (
      user_id, email, purpose, token_hash, metadata_json, attempts, max_attempts, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    [
      userId ?? null,
      cleanEmail,
      String(purpose).trim(),
      tokenHash,
      metadataJson,
      Math.max(1, Number(maxAttempts) || 5),
      expiresAt,
      createdAt
    ]
  );

  const row = queryGet('SELECT * FROM auth_tokens WHERE id = ?', [
    res.lastInsertRowid
  ]);
  return formatTokenRow(row);
}

export function findLatestActiveToken({
  email,
  purpose,
  referenceCode = null
}) {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail || !purpose) return null;

  const rows = queryAll(
    `SELECT * FROM auth_tokens
     WHERE lower(email) = ? AND purpose = ? AND used_at IS NULL
     ORDER BY created_at DESC, id DESC
     LIMIT 20`,
    [cleanEmail, String(purpose).trim()]
  );

  const nowMs = Date.now();
  for (const row of rows) {
    if (!matchesReferenceCode(row, referenceCode)) continue;
    const expiresMs = Date.parse(row.expires_at);
    if (Number.isNaN(expiresMs) || expiresMs <= nowMs) continue;
    if (Number(row.attempts) >= Number(row.max_attempts)) continue;
    return formatTokenRow(row);
  }

  return null;
}

export function findTokenByRawValue({ purpose = null, rawToken }) {
  if (!rawToken || !String(rawToken).trim()) return null;
  const tokenHash = hashToken(rawToken);

  const row = purpose
    ? queryGet(
        'SELECT * FROM auth_tokens WHERE token_hash = ? AND purpose = ? LIMIT 1',
        [tokenHash, String(purpose).trim()]
      )
    : queryGet('SELECT * FROM auth_tokens WHERE token_hash = ? LIMIT 1', [
        tokenHash
      ]);

  if (!row) return null;
  if (row.used_at !== null) return null;
  const expiresMs = Date.parse(row.expires_at);
  if (Number.isNaN(expiresMs) || expiresMs <= Date.now()) return null;
  if (Number(row.attempts) >= Number(row.max_attempts)) return null;

  return formatTokenRow(row);
}

export function incrementTokenAttempts(id) {
  execute('UPDATE auth_tokens SET attempts = attempts + 1 WHERE id = ?', [id]);
  const row = queryGet('SELECT * FROM auth_tokens WHERE id = ?', [id]);
  return formatTokenRow(row);
}

export function markTokenUsed(id) {
  const nowIso = new Date().toISOString();
  execute(
    'UPDATE auth_tokens SET used_at = COALESCE(used_at, ?) WHERE id = ?',
    [nowIso, id]
  );
  const row = queryGet('SELECT * FROM auth_tokens WHERE id = ?', [id]);
  return formatTokenRow(row);
}

export function deleteAuthTokenById(id) {
  if (!id) return 0;
  const res = execute('DELETE FROM auth_tokens WHERE id = ?', [id]);
  return res.changes;
}

export function pruneExpiredTokens() {
  const nowIso = new Date().toISOString();
  const res = execute('DELETE FROM auth_tokens WHERE expires_at <= ?', [
    nowIso
  ]);
  return res.changes;
}
