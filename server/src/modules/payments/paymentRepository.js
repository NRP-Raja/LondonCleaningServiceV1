import { queryAll, queryGet, execute } from '../../config/db.js';
import { AppError } from '../../middleware/validate.js';

export function createPayment({
  bookingId,
  provider = 'simulated_stripe',
  providerPaymentId,
  providerCheckoutSessionId = null,
  paymentIntentStatus = null,
  amountPence,
  currency = 'GBP',
  status = 'succeeded',
  cardBrand = null,
  cardLast4 = null,
  settledAt = null,
  reconciledAt = null,
  refundedAmountPence = 0,
  refundReason = null,
  refundedAt = null
}) {
  const res = execute(
    `INSERT INTO payments (
      booking_id, provider, provider_payment_id, provider_checkout_session_id,
      payment_intent_status, amount_pence, currency, status, card_brand, card_last4,
      settled_at, reconciled_at, refunded_amount_pence, refund_reason, refunded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      bookingId,
      provider,
      providerPaymentId,
      providerCheckoutSessionId,
      paymentIntentStatus,
      amountPence,
      currency,
      status,
      cardBrand,
      cardLast4,
      settledAt,
      reconciledAt,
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

export function findPaymentByCheckoutSessionId(sessionId) {
  if (!sessionId) return null;
  return queryGet(
    'SELECT * FROM payments WHERE provider_checkout_session_id = ?',
    [String(sessionId).trim()]
  );
}

export function updatePayment(id, fields = {}, options = {}) {
  const camelAliases = {
    providerPaymentId: 'provider_payment_id',
    providerCheckoutSessionId: 'provider_checkout_session_id',
    paymentIntentStatus: 'payment_intent_status',
    cardBrand: 'card_brand',
    cardLast4: 'card_last4',
    settledAt: 'settled_at',
    reconciledAt: 'reconciled_at',
    refundedAmountPence: 'refunded_amount_pence',
    refundReason: 'refund_reason',
    refundedAt: 'refunded_at'
  };

  const normalizedFields = { ...fields };
  for (const [camel, snake] of Object.entries(camelAliases)) {
    if (normalizedFields[snake] === undefined && normalizedFields[camel] !== undefined) {
      normalizedFields[snake] = normalizedFields[camel];
    }
  }

  const allowed = [
    'status',
    'provider_payment_id',
    'provider_checkout_session_id',
    'payment_intent_status',
    'card_brand',
    'card_last4',
    'settled_at',
    'reconciled_at',
    'refunded_amount_pence',
    'refund_reason',
    'refunded_at'
  ];
  const sets = [];
  const params = [];

  for (const key of allowed) {
    if (normalizedFields[key] !== undefined) {
      sets.push(`${key} = ?`);
      params.push(normalizedFields[key]);
    }
  }
  if (sets.length === 0) return findPaymentById(id);

  sets.push('version = version + 1');
  sets.push("updated_at = datetime('now')");

  const whereParts = ['id = ?'];
  const whereParams = [id];
  let hasGuard = false;

  if (
    options &&
    options.expectedVersion !== undefined &&
    options.expectedVersion !== null
  ) {
    const expectedVersion = Number(options.expectedVersion);
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      throw new AppError(
        400,
        'INVALID_VERSION',
        'expectedVersion must be a positive integer.'
      );
    }
    whereParts.push('version = ?');
    whereParams.push(expectedVersion);
    hasGuard = true;
  }

  if (
    options &&
    options.expectedRefundedAmountPence !== undefined &&
    options.expectedRefundedAmountPence !== null
  ) {
    const expectedRefunded = Number(options.expectedRefundedAmountPence);
    if (!Number.isFinite(expectedRefunded) || expectedRefunded < 0) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'expectedRefundedAmountPence must be a non-negative number.'
      );
    }
    whereParts.push('refunded_amount_pence = ?');
    whereParams.push(Math.round(expectedRefunded));
    hasGuard = true;
  }

  const res = execute(
    `UPDATE payments SET ${sets.join(', ')} WHERE ${whereParts.join(' AND ')}`,
    [...params, ...whereParams]
  );

  if (hasGuard && res.changes === 0) {
    throw new AppError(
      409,
      'CONCURRENT_MODIFICATION',
      'Payment was modified concurrently. Please refresh and retry.'
    );
  }

  return findPaymentById(id);
}

export function createRefundRecord({
  paymentId,
  bookingId,
  providerRefundId,
  amountPence,
  currency = 'GBP',
  reason = '',
  actorUserId = null,
  actorRole = null,
  idempotencyKey = null
}) {
  const cleanIdempotencyKey =
    idempotencyKey !== undefined &&
    idempotencyKey !== null &&
    String(idempotencyKey).trim() !== ''
      ? String(idempotencyKey).trim()
      : null;

  const res = execute(
    `INSERT INTO refunds (
      payment_id, booking_id, provider_refund_id, amount_pence, currency,
      reason, actor_user_id, actor_role, idempotency_key
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      paymentId,
      bookingId,
      providerRefundId,
      Math.round(Number(amountPence)),
      currency,
      String(reason ?? ''),
      actorUserId ?? null,
      actorRole ?? null,
      cleanIdempotencyKey
    ]
  );
  return queryGet('SELECT * FROM refunds WHERE id = ?', [res.lastInsertRowid]);
}

export function findRefundByIdempotencyKey(paymentId, idempotencyKey) {
  if (!idempotencyKey) return null;
  return queryGet(
    'SELECT * FROM refunds WHERE payment_id = ? AND idempotency_key = ?',
    [paymentId, String(idempotencyKey).trim()]
  );
}

export function findRefundByProviderRefundId(providerRefundId) {
  if (!providerRefundId) return null;
  return queryGet('SELECT * FROM refunds WHERE provider_refund_id = ?', [
    String(providerRefundId).trim()
  ]);
}

export function listStalePendingStripePayments({ olderThanMinutes = 15 } = {}) {
  const minutes = Math.max(0, Number(olderThanMinutes) || 0);
  const cutoffIso = new Date(Date.now() - minutes * 60_000).toISOString();
  return queryAll(
    `SELECT p.*, b.reference_code, b.status AS booking_status
     FROM payments p
     JOIN bookings b ON b.id = p.booking_id
     WHERE p.provider = 'stripe'
       AND p.status = 'pending'
       AND datetime(p.created_at) <= datetime(?)
     ORDER BY p.created_at ASC, p.id ASC`,
    [cutoffIso]
  );
}

export function listRefundsForPayment(paymentId) {
  return queryAll(
    `SELECT r.*, u.full_name AS actor_name
     FROM refunds r
     LEFT JOIN users u ON u.id = r.actor_user_id
     WHERE r.payment_id = ?
     ORDER BY r.created_at ASC, r.id ASC`,
    [paymentId]
  );
}

export function listRefundsForBooking(bookingId) {
  return queryAll(
    `SELECT r.*, u.full_name AS actor_name
     FROM refunds r
     LEFT JOIN users u ON u.id = r.actor_user_id
     WHERE r.booking_id = ?
     ORDER BY r.created_at ASC, r.id ASC`,
    [bookingId]
  );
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
