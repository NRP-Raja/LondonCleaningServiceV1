import { queryAll, queryGet, execute, withTransaction } from '../../config/db.js';
import { createUser } from '../auth/userRepository.js';

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function toCleanerProfileView(row) {
  if (!row) return null;
  return {
    ...row,
    skills: safeJsonParse(row.skills_json, []),
    coverage_postcodes: safeJsonParse(row.coverage_postcodes_json, [])
  };
}

export function findCleanerProfileByUserId(userId) {
  const row = queryGet(
    'SELECT * FROM cleaner_profiles WHERE user_id = ?',
    [userId]
  );
  return toCleanerProfileView(row);
}

export function findCleanerWithProfile(userId) {
  const row = queryGet(
    `SELECT
      u.id, u.email, u.role, u.full_name, u.phone, u.default_address, u.default_postcode,
      u.is_active, u.created_at, u.updated_at,
      cp.id AS profile_id, cp.employee_code, cp.bio, cp.skills_json,
      cp.coverage_postcodes_json, cp.hourly_rate_pence, cp.employment_status,
      cp.rating_avg, cp.completed_jobs_count
     FROM users u
     JOIN cleaner_profiles cp ON cp.user_id = u.id
     WHERE u.id = ? AND u.role = 'cleaner'`,
    [userId]
  );
  return toCleanerProfileView(row);
}

export function listCleanersWithProfiles({ employmentStatus, activeOnly = false } = {}) {
  const conditions = ["u.role = 'cleaner'"];
  const params = [];

  if (employmentStatus) {
    conditions.push('cp.employment_status = ?');
    params.push(employmentStatus);
  }
  if (activeOnly) {
    conditions.push('u.is_active = 1');
    conditions.push("cp.employment_status != 'inactive'");
  }

  const rows = queryAll(
    `SELECT
      u.id, u.email, u.role, u.full_name, u.phone, u.default_address, u.default_postcode,
      u.is_active, u.created_at, u.updated_at,
      cp.id AS profile_id, cp.employee_code, cp.bio, cp.skills_json,
      cp.coverage_postcodes_json, cp.hourly_rate_pence, cp.employment_status,
      cp.rating_avg, cp.completed_jobs_count
     FROM users u
     JOIN cleaner_profiles cp ON cp.user_id = u.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY u.full_name ASC`,
    params
  );
  return rows.map(toCleanerProfileView);
}

export function countCleanerProfiles() {
  const row = queryGet('SELECT COUNT(*) AS count FROM cleaner_profiles');
  return Number(row?.count || 0);
}

export function findCleanerProfileByEmployeeCode(employeeCode) {
  if (!employeeCode) return null;
  return queryGet(
    'SELECT id, user_id, employee_code FROM cleaner_profiles WHERE upper(employee_code) = upper(?)',
    [String(employeeCode).trim()]
  );
}

export function updateCleanerEmployeeCode(userId, employeeCode) {
  execute(
    "UPDATE cleaner_profiles SET employee_code = ?, updated_at = datetime('now') WHERE user_id = ?",
    [String(employeeCode).trim().toUpperCase(), userId]
  );
  return findCleanerProfileByUserId(userId);
}

export function createCleanerProfile({
  userId,
  employeeCode,
  bio = '',
  skills = [],
  coveragePostcodes = [],
  hourlyRatePence = 1800,
  employmentStatus = 'available',
  ratingAvg = 4.9,
  completedJobsCount = 0
}) {
  execute(
    `INSERT INTO cleaner_profiles (
      user_id, employee_code, bio, skills_json, coverage_postcodes_json,
      hourly_rate_pence, employment_status, rating_avg, completed_jobs_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      userId,
      employeeCode,
      bio,
      JSON.stringify(skills),
      JSON.stringify(coveragePostcodes),
      hourlyRatePence,
      employmentStatus,
      ratingAvg,
      completedJobsCount
    ]
  );
  return findCleanerProfileByUserId(userId);
}

export function updateCleanerProfile(userId, fields = {}) {
  const sets = [];
  const params = [];

  if (fields.bio !== undefined) {
    sets.push('bio = ?');
    params.push(fields.bio);
  }
  if (fields.skills !== undefined) {
    sets.push('skills_json = ?');
    params.push(JSON.stringify(fields.skills));
  }
  if (fields.coverage_postcodes !== undefined) {
    sets.push('coverage_postcodes_json = ?');
    params.push(JSON.stringify(fields.coverage_postcodes));
  }
  if (fields.hourly_rate_pence !== undefined) {
    sets.push('hourly_rate_pence = ?');
    params.push(Number(fields.hourly_rate_pence));
  }
  if (fields.employment_status !== undefined) {
    sets.push('employment_status = ?');
    params.push(fields.employment_status);
  }
  if (fields.rating_avg !== undefined) {
    sets.push('rating_avg = ?');
    params.push(Number(fields.rating_avg));
  }
  if (fields.completed_jobs_count !== undefined) {
    sets.push('completed_jobs_count = ?');
    params.push(Number(fields.completed_jobs_count));
  }

  if (sets.length === 0) return findCleanerProfileByUserId(userId);

  sets.push("updated_at = datetime('now')");
  params.push(userId);
  execute(`UPDATE cleaner_profiles SET ${sets.join(', ')} WHERE user_id = ?`, params);
  return findCleanerProfileByUserId(userId);
}

export function createCleanerWithProfile({ user, profile }) {
  return withTransaction(() => {
    const createdUser = createUser({
      emailVerifiedAt: new Date().toISOString(),
      isVerified: true,
      ...user,
      role: 'cleaner'
    });
    const createdProfile = createCleanerProfile({
      ...profile,
      userId: createdUser.id
    });
    return { ...createdUser, profile: createdProfile };
  });
}
