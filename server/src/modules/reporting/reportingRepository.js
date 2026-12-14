import { queryAll } from '../../config/db.js';

export function listFinancialPayments(filters = {}) {
  const conditions = [];
  const params = [];

  if (filters.status) {
    conditions.push('p.status = ?');
    params.push(String(filters.status).trim());
  }
  if (filters.dateFrom) {
    conditions.push('date(p.created_at) >= ?');
    params.push(filters.dateFrom);
  }
  if (filters.dateTo) {
    conditions.push('date(p.created_at) <= ?');
    params.push(filters.dateTo);
  }
  if (filters.search) {
    const q = `%${String(filters.search).trim()}%`;
    conditions.push(
      `(upper(b.reference_code) LIKE upper(?)
        OR lower(p.provider_payment_id) LIKE lower(?)
        OR lower(COALESCE(cu.full_name, b.guest_name, '')) LIKE lower(?)
        OR lower(COALESCE(cu.email, b.guest_email, '')) LIKE lower(?)
        OR lower(s.name) LIKE lower(?))`
    );
    params.push(q, q, q, q, q);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return queryAll(
    `SELECT
      p.*,
      b.reference_code,
      b.scheduled_date,
      b.scheduled_time,
      b.status AS booking_status,
      b.postcode,
      s.name AS service_name,
      COALESCE(cu.full_name, b.guest_name, 'Guest') AS customer_name,
      COALESCE(cu.email, b.guest_email) AS customer_email
     FROM payments p
     JOIN bookings b ON b.id = p.booking_id
     JOIN services s ON s.id = b.service_id
     LEFT JOIN users cu ON cu.id = b.customer_id
     ${where}
     ORDER BY p.created_at DESC, p.id DESC`,
    params
  );
}
