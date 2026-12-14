import { queryAll, queryGet } from '../../config/db.js';

const CUSTOMER_STATS_SUBQUERY = `
  SELECT
    b.customer_id,
    COUNT(DISTINCT b.id) AS booking_count,
    SUM(CASE WHEN b.status = 'completed' THEN 1 ELSE 0 END) AS completed_count,
    COALESCE(
      SUM(
        CASE
          WHEN p.status IN ('succeeded', 'partially_refunded', 'refunded')
          THEN COALESCE(p.amount_pence, 0) - COALESCE(p.refunded_amount_pence, 0)
          ELSE 0
        END
      ),
      0
    ) AS lifetime_spend_pence,
    MAX(b.scheduled_date) AS last_booking_date
  FROM bookings b
  LEFT JOIN payments p ON p.id = (
    SELECT p2.id FROM payments p2 WHERE p2.booking_id = b.id ORDER BY p2.id DESC LIMIT 1
  )
  WHERE b.customer_id IS NOT NULL
  GROUP BY b.customer_id
`;

export function findCustomerWithStatsById(id) {
  const row = queryGet(
    `SELECT
      u.id, u.email, u.role, u.full_name, u.phone, u.default_address, u.default_postcode,
      u.is_active, u.created_at, u.updated_at,
      COALESCE(bs.booking_count, 0) AS booking_count,
      COALESCE(bs.completed_count, 0) AS completed_count,
      COALESCE(bs.lifetime_spend_pence, 0) AS lifetime_spend_pence,
      bs.last_booking_date
     FROM users u
     LEFT JOIN (${CUSTOMER_STATS_SUBQUERY}) bs ON bs.customer_id = u.id
     WHERE u.id = ? AND u.role = 'customer'`,
    [id]
  );
  return row ? { ...row, is_active: Boolean(row.is_active) } : null;
}

export function listCustomersWithStats({ search = '', activeOnly } = {}) {
  const conditions = ["u.role = 'customer'"];
  const params = [];

  if (activeOnly === 'true' || activeOnly === true) {
    conditions.push('u.is_active = 1');
  } else if (activeOnly === 'false' || activeOnly === false) {
    conditions.push('u.is_active = 0');
  }

  if (search && String(search).trim()) {
    const q = `%${String(search).trim()}%`;
    conditions.push(
      `(lower(u.full_name) LIKE lower(?)
        OR lower(u.email) LIKE lower(?)
        OR lower(COALESCE(u.phone, '')) LIKE lower(?)
        OR upper(COALESCE(u.default_postcode, '')) LIKE upper(?)
        OR lower(COALESCE(u.default_address, '')) LIKE lower(?))`
    );
    params.push(q, q, q, q, q);
  }

  const rows = queryAll(
    `SELECT
      u.id, u.email, u.role, u.full_name, u.phone, u.default_address, u.default_postcode,
      u.is_active, u.created_at, u.updated_at,
      COALESCE(bs.booking_count, 0) AS booking_count,
      COALESCE(bs.completed_count, 0) AS completed_count,
      COALESCE(bs.lifetime_spend_pence, 0) AS lifetime_spend_pence,
      bs.last_booking_date
     FROM users u
     LEFT JOIN (${CUSTOMER_STATS_SUBQUERY}) bs ON bs.customer_id = u.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY u.created_at DESC, u.id DESC`,
    params
  );

  return rows.map((r) => ({ ...r, is_active: Boolean(r.is_active) }));
}
