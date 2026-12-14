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

function serializeOptionalJson(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') return val;
  return JSON.stringify(val);
}

function formatAuditRow(row) {
  if (!row) return null;
  return {
    ...row,
    before_state: safeJsonParse(row.before_json, null),
    after_state: safeJsonParse(row.after_json, null),
    metadata: safeJsonParse(row.metadata_json, {})
  };
}

export function recordAuditLog({
  actorUserId = null,
  actorRole = 'system',
  action,
  targetType,
  targetId = null,
  beforeState = null,
  afterState = null,
  reason = null,
  metadata = {}
}) {
  const cleanTargetId =
    targetId !== undefined && targetId !== null ? String(targetId) : null;
  const cleanReason =
    reason !== undefined && reason !== null && String(reason).trim() !== ''
      ? String(reason).trim()
      : null;
  const metadataJson =
    typeof metadata === 'string' ? metadata : JSON.stringify(metadata || {});

  const res = execute(
    `INSERT INTO audit_logs (
      actor_user_id,
      actor_role,
      action,
      target_type,
      target_id,
      before_json,
      after_json,
      reason,
      metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      actorUserId ?? null,
      String(actorRole || 'system'),
      String(action),
      String(targetType),
      cleanTargetId,
      serializeOptionalJson(beforeState),
      serializeOptionalJson(afterState),
      cleanReason,
      metadataJson
    ]
  );

  const row = queryGet(
    `SELECT al.*, u.full_name AS actor_name, u.email AS actor_email
     FROM audit_logs al
     LEFT JOIN users u ON u.id = al.actor_user_id
     WHERE al.id = ?`,
    [res.lastInsertRowid]
  );
  return formatAuditRow(row);
}

export function listAuditLogs(filters = {}) {
  const conditions = [];
  const params = [];

  if (filters.actorUserId !== undefined && filters.actorUserId !== null) {
    conditions.push('al.actor_user_id = ?');
    params.push(Number(filters.actorUserId));
  }
  if (filters.actorRole) {
    conditions.push('al.actor_role = ?');
    params.push(String(filters.actorRole).trim());
  }
  if (filters.action) {
    if (Array.isArray(filters.action)) {
      const placeholders = filters.action.map(() => '?').join(', ');
      conditions.push(`al.action IN (${placeholders})`);
      params.push(...filters.action.map((a) => String(a).trim()));
    } else {
      conditions.push('al.action = ?');
      params.push(String(filters.action).trim());
    }
  }
  if (filters.targetType) {
    conditions.push('al.target_type = ?');
    params.push(String(filters.targetType).trim());
  }
  if (filters.targetId !== undefined && filters.targetId !== null && filters.targetId !== '') {
    conditions.push('al.target_id = ?');
    params.push(String(filters.targetId));
  }
  if (filters.dateFrom) {
    conditions.push('al.created_at >= ?');
    params.push(String(filters.dateFrom).trim());
  }
  if (filters.dateTo) {
    const rawTo = String(filters.dateTo).trim();
    const normalizedTo = /^\d{4}-\d{2}-\d{2}$/.test(rawTo)
      ? `${rawTo} 23:59:59`
      : rawTo;
    conditions.push('al.created_at <= ?');
    params.push(normalizedTo);
  }

  const limit = Math.min(500, Math.max(1, Number(filters.limit ?? 100) || 100));
  const offset = Math.max(0, Number(filters.offset ?? 0) || 0);

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = queryAll(
    `SELECT al.*, u.full_name AS actor_name, u.email AS actor_email
     FROM audit_logs al
     LEFT JOIN users u ON u.id = al.actor_user_id
     ${where}
     ORDER BY al.created_at DESC, al.id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  return rows.map(formatAuditRow);
}
