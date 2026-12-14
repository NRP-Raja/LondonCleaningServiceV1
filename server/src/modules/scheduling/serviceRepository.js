import { queryAll, queryGet, execute } from '../../config/db.js';

export function listServices({ activeOnly = true } = {}) {
  const where = activeOnly ? 'WHERE is_active = 1' : '';
  return queryAll(`SELECT * FROM services ${where} ORDER BY id ASC`);
}

export function findServiceById(id) {
  return queryGet('SELECT * FROM services WHERE id = ?', [id]);
}

export function findServiceBySlug(slug) {
  return queryGet('SELECT * FROM services WHERE slug = ?', [slug]);
}

export function updateService(id, fields = {}) {
  const allowed = [
    'name',
    'description',
    'base_price_pence',
    'per_bedroom_pence',
    'per_bathroom_pence',
    'per_100sqft_pence',
    'base_duration_mins',
    'mins_per_bedroom',
    'mins_per_bathroom',
    'is_active'
  ];
  const sets = [];
  const params = [];

  for (const key of allowed) {
    if (fields[key] !== undefined) {
      sets.push(`${key} = ?`);
      params.push(key === 'is_active' ? (fields[key] ? 1 : 0) : fields[key]);
    }
  }
  if (sets.length === 0) return findServiceById(id);

  sets.push("updated_at = datetime('now')");
  params.push(id);
  execute(`UPDATE services SET ${sets.join(', ')} WHERE id = ?`, params);
  return findServiceById(id);
}

export function listAddons({ activeOnly = true } = {}) {
  const where = activeOnly ? 'WHERE is_active = 1' : '';
  return queryAll(`SELECT * FROM service_addons ${where} ORDER BY id ASC`);
}

export function findAddonById(id) {
  return queryGet('SELECT * FROM service_addons WHERE id = ?', [id]);
}

export function findAddonBySlug(slug) {
  return queryGet('SELECT * FROM service_addons WHERE slug = ?', [slug]);
}

export function findAddonsByIds(ids = []) {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const cleanIds = ids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (cleanIds.length === 0) return [];
  const placeholders = cleanIds.map(() => '?').join(', ');
  return queryAll(
    `SELECT * FROM service_addons WHERE id IN (${placeholders}) AND is_active = 1 ORDER BY id ASC`,
    cleanIds
  );
}

export function findAddonsBySlugs(slugs = []) {
  if (!Array.isArray(slugs) || slugs.length === 0) return [];
  const cleanSlugs = slugs.map((s) => String(s).trim()).filter(Boolean);
  if (cleanSlugs.length === 0) return [];
  const placeholders = cleanSlugs.map(() => '?').join(', ');
  return queryAll(
    `SELECT * FROM service_addons WHERE slug IN (${placeholders}) AND is_active = 1 ORDER BY id ASC`,
    cleanSlugs
  );
}

export function updateAddon(id, fields = {}) {
  const allowed = [
    'name',
    'description',
    'price_pence',
    'extra_duration_mins',
    'is_active'
  ];
  const sets = [];
  const params = [];

  for (const key of allowed) {
    if (fields[key] !== undefined) {
      sets.push(`${key} = ?`);
      params.push(key === 'is_active' ? (fields[key] ? 1 : 0) : fields[key]);
    }
  }
  if (sets.length === 0) return findAddonById(id);

  params.push(id);
  execute(`UPDATE service_addons SET ${sets.join(', ')} WHERE id = ?`, params);
  return findAddonById(id);
}

export function getSettings() {
  const rows = queryAll('SELECT key, value FROM business_settings ORDER BY key ASC');
  const map = {};
  for (const row of rows) {
    map[row.key] = row.value;
  }
  return map;
}

export function getSetting(key, defaultValue = null) {
  const row = queryGet('SELECT value FROM business_settings WHERE key = ?', [key]);
  return row ? row.value : defaultValue;
}

export function upsertSetting(key, value) {
  execute(
    `INSERT INTO business_settings (key, value, updated_at)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [String(key), String(value)]
  );
  return getSetting(key);
}
