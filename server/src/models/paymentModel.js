import { queryAll, queryGet, execute } from '../config/db.js';

export function createPayment({
  bookingId,
  provider = 'simulated_stripe',
  providerPaymentId,
  amountPence,
  currency = 'GBP',
  status = 'succeeded',
  cardBrand = null,
  cardLast4 = null,
  refundedAmountPence = 0,
  refundReason = null,
  refundedAt = null
}) {
  const res = execute(
    `INSERT INTO payments (
      booking_id, provider, provider_payment_id, amount_pence, currency,
      status, card_brand, card_last4, refunded_amount_pence, refund_reason, refunded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      bookingId,
      provider,
      providerPaymentId,
      amountPence,
      currency,
      status,
      cardBrand,
      cardLast4,
      refundedAmountPence,
      refundReason,
      refundedAt
    ]
  );
  return findPaymentById(res.lastInsertRowid);
}

export function findPaymentById(id) {
  return queryGet('SELECT * FROM payments WHERE id = ?', [id]);
}

export function findPaymentByBookingId(bookingId) {
  return queryGet(
    'SELECT * FROM payments WHERE booking_id = ? ORDER BY id DESC LIMIT 1',
    [bookingId]
  );
}

export function findPaymentByProviderId(providerPaymentId) {
  return queryGet('SELECT * FROM payments WHERE provider_payment_id = ?', [
    providerPaymentId
  ]);
}

export function updatePayment(id, fields = {}) {
  const allowed = [
    'status',
    'refunded_amount_pence',
    'refund_reason',
    'refunded_at'
  ];
  const sets = [];
  const params = [];

  for (const key of allowed) {
    if (fields[key] !== undefined) {
      sets.push(`${key} = ?`);
      params.push(fields[key]);
    }
  }
  if (sets.length === 0) return findPaymentById(id);

  params.push(id);
  execute(`UPDATE payments SET ${sets.join(', ')} WHERE id = ?`, params);
  return findPaymentById(id);
}

export function listPayments({ status, bookingId } = {}) {
  const conditions = [];
  const params = [];

  if (status) {
    conditions.push('p.status = ?');
    params.push(status);
  }
  if (bookingId !== undefined) {
    conditions.push('p.booking_id = ?');
    params.push(bookingId);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return queryAll(
    `SELECT p.*, b.reference_code
     FROM payments p
     JOIN bookings b ON b.id = p.booking_id
     ${where}
     ORDER BY p.created_at DESC, p.id DESC`,
    params
  );
}
