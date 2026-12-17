import { queryAll, queryGet, execute } from '../../config/db.js';

export function toSafeUser(row) {
  if (!row) return null;
  const { password_hash: _ignored, ...safe } = row;
  return safe;
}

export function findAuthByEmail(email) {
  if (!email) return null;
  return queryGet('SELECT * FROM users WHERE lower(email) = lower(?)', [
    String(email).trim()
  ]);
}

export function findAuthById(id) {
  return queryGet('SELECT * FROM users WHERE id = ?', [id]);
}

export function findById(id) {
  const row = queryGet('SELECT * FROM users WHERE id = ?', [id]);
  return toSafeUser(row);
}

export function findByEmail(email) {
  const row = findAuthByEmail(email);
  return toSafeUser(row);
}

export function findAuthByGoogleId(googleId) {
  if (!googleId) return null;
  const clean = String(googleId).trim();
  if (!clean) return null;
  return queryGet('SELECT * FROM users WHERE google_id = ?', [clean]);
}

export function findByGoogleId(googleId) {
  const row = findAuthByGoogleId(googleId);
  return toSafeUser(row);
}

export function createUser({
  email,
  passwordHash,
  role = 'customer',
  fullName,
  phone = null,
  defaultAddress = null,
  defaultPostcode = null,
  googleId = null,
  emailVerifiedAt = null,
  isVerified = false,
  isActive = 1
}) {
  const normalizedEmail = String(email).trim().toLowerCase();
  const cleanGoogleId =
    googleId !== undefined && googleId !== null && String(googleId).trim() !== ''
      ? String(googleId).trim()
      : null;
  const resolvedVerifiedAt =
    emailVerifiedAt ?? (isVerified ? new Date().toISOString() : null);
  const resolvedIsVerified = isVerified || Boolean(resolvedVerifiedAt) ? 1 : 0;

  const res = execute(
    `INSERT INTO users (
      email, password_hash, role, full_name, phone, default_address, default_postcode, google_id, email_verified_at, is_verified, is_active
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      normalizedEmail,
      passwordHash,
      role,
      String(fullName).trim(),
      phone,
      defaultAddress,
      defaultPostcode,
      cleanGoogleId,
      resolvedVerifiedAt,
      resolvedIsVerified,
      isActive ? 1 : 0
    ]
  );
  return findById(res.lastInsertRowid);
}

export function updateUser(id, fields = {}) {
  const allowed = [
    'full_name',
    'phone',
    'default_address',
    'default_postcode',
    'google_id',
    'is_active',
    'password_hash',
    'email_verified_at',
    'is_verified'
  ];
  const sets = [];
  const params = [];

  for (const key of allowed) {
    if (fields[key] !== undefined) {
      sets.push(`${key} = ?`);
      params.push(
        key === 'is_active' || key === 'is_verified'
          ? fields[key]
            ? 1
            : 0
          : fields[key]
      );
    }
  }

  if (sets.length === 0) return findById(id);

  sets.push("updated_at = datetime('now')");
  params.push(id);
  execute(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, params);
  return findById(id);
}

export function updateUserEmail(id, nextEmail) {
  execute(
    "UPDATE users SET email = ?, updated_at = datetime('now') WHERE id = ?",
    [String(nextEmail).trim().toLowerCase(), id]
  );
  return findById(id);
}

export function bumpTokenVersion(userId) {
  execute(
    `UPDATE users
     SET token_version = COALESCE(token_version, 0) + 1,
         updated_at = datetime('now')
     WHERE id = ?`,
    [userId]
  );
  return findById(userId);
}

export function markEmailVerified(
  userId,
  verifiedAt = new Date().toISOString()
) {
  execute(
    `UPDATE users
     SET email_verified_at = COALESCE(email_verified_at, ?),
         is_verified = 1,
         updated_at = datetime('now')
     WHERE id = ?`,
    [verifiedAt, userId]
  );
  return findById(userId);
}

export function linkGoogleIdentity(
  userId,
  googleId,
  verifiedAt = new Date().toISOString()
) {
  execute(
    `UPDATE users
     SET google_id = ?,
         is_verified = 1,
         email_verified_at = COALESCE(email_verified_at, ?),
         updated_at = datetime('now')
     WHERE id = ?`,
    [String(googleId).trim(), verifiedAt, userId]
  );
  return findById(userId);
}

export function listUsers({ role, isActive } = {}) {
  const conditions = [];
  const params = [];

  if (role) {
    conditions.push('role = ?');
    params.push(role);
  }
  if (isActive !== undefined) {
    conditions.push('is_active = ?');
    params.push(isActive ? 1 : 0);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = queryAll(
    `SELECT * FROM users ${where} ORDER BY created_at DESC, id DESC`,
    params
  );
  return rows.map(toSafeUser);
}
