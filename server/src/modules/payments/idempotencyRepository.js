import crypto from 'node:crypto';
import { queryGet, execute } from '../../config/db.js';
import { AppError } from '../../middleware/validate.js';

const CONTROL_CHAR_REGEX = /[\x00-\x1F\x7F]/;
const PAN_KEYS = new Set(['cardnumber', 'card_number']);
const CVC_KEYS = new Set(['cvc', 'cvv', 'securitycode', 'security_code']);

function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function extractSafeCardLast4(rawCardNumber) {
  const digits = String(rawCardNumber ?? '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.slice(-4);
}

function sanitizeCardObject(cardObj) {
  if (!cardObj || typeof cardObj !== 'object' || Array.isArray(cardObj)) {
    return null;
  }
  const safe = {};
  const keys = Object.keys(cardObj).sort();
  for (const key of keys) {
    const val = cardObj[key];
    if (val === undefined) continue;
    const lower = key.toLowerCase();
    if (CVC_KEYS.has(lower)) {
      continue;
    }
    if (lower === 'number' || PAN_KEYS.has(lower)) {
      safe.last4 = extractSafeCardLast4(val);
      continue;
    }
    safe[key] = canonicalizeValue(val);
  }
  return safe;
}

function canonicalizeValue(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value).sort();
    for (const key of keys) {
      const val = value[key];
      if (val === undefined) continue;
      const lower = key.toLowerCase();
      if (CVC_KEYS.has(lower)) {
        continue;
      }
      if (PAN_KEYS.has(lower)) {
        out.__card_last4 = extractSafeCardLast4(val);
        continue;
      }
      if (lower === 'card' && val && typeof val === 'object') {
        out.card = sanitizeCardObject(val);
        continue;
      }
      out[key] = canonicalizeValue(val);
    }
    // Re-sort keys in case __card_last4 was added
    const sorted = {};
    for (const k of Object.keys(out).sort()) {
      sorted[k] = out[k];
    }
    return sorted;
  }
  return value;
}

export function normalizeIdempotencyKey(rawKey) {
  if (rawKey === undefined || rawKey === null) {
    return null;
  }
  if (typeof rawKey !== 'string') {
    throw new AppError(
      400,
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key must be a non-empty string up to 128 characters.'
    );
  }
  if (CONTROL_CHAR_REGEX.test(rawKey)) {
    throw new AppError(
      400,
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key must not contain control characters.'
    );
  }
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new AppError(
      400,
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key cannot be blank.'
    );
  }
  if (trimmed.length > 128) {
    throw new AppError(
      400,
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key must be at most 128 characters.'
    );
  }
  return trimmed;
}

export function computeRequestHash(payload) {
  const canonical = canonicalizeValue(payload ?? {});
  const serialized = JSON.stringify(canonical);
  return crypto.createHash('sha256').update(serialized).digest('hex');
}

function formatRecord(row) {
  if (!row) return null;
  return {
    ...row,
    response_body: safeJsonParse(row.response_json, null)
  };
}

export function findValidIdempotencyRecord(scope, key) {
  if (!scope || !key) return null;
  const row = queryGet(
    `SELECT *
     FROM idempotency_keys
     WHERE scope = ?
       AND idempotency_key = ?
       AND expires_at > datetime('now')`,
    [String(scope), String(key)]
  );
  return formatRecord(row);
}

export function saveIdempotencyRecord({
  scope,
  key,
  requestHash,
  statusCode,
  responseBody,
  ttlHours = 24
}) {
  const cleanScope = String(scope);
  const cleanKey = String(key);
  const ttlSeconds = Math.round(Number(ttlHours) * 3600);
  const modifier = `${ttlSeconds >= 0 ? '+' : ''}${ttlSeconds} seconds`;
  const responseJson =
    typeof responseBody === 'string'
      ? responseBody
      : JSON.stringify(responseBody ?? null);

  // Clear any expired entry for this (scope, key) before inserting
  execute(
    `DELETE FROM idempotency_keys
     WHERE scope = ?
       AND idempotency_key = ?
       AND expires_at <= datetime('now')`,
    [cleanScope, cleanKey]
  );

  const res = execute(
    `INSERT INTO idempotency_keys (
      scope, idempotency_key, request_hash, status_code, response_json, expires_at
    ) VALUES (?, ?, ?, ?, ?, datetime('now', ?))`,
    [
      cleanScope,
      cleanKey,
      String(requestHash),
      Number(statusCode),
      responseJson,
      modifier
    ]
  );

  const saved = queryGet('SELECT * FROM idempotency_keys WHERE id = ?', [
    res.lastInsertRowid
  ]);
  return formatRecord(saved);
}

export function pruneExpiredIdempotencyKeys() {
  const res = execute(
    "DELETE FROM idempotency_keys WHERE expires_at <= datetime('now')"
  );
  return res.changes;
}
