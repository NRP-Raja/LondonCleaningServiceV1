import { queryAll, queryGet, execute } from '../../config/db.js';

const VALID_STATUSES = new Set(['sent', 'failed', 'mocked']);

export function recordEmailDelivery({
  provider = 'mock',
  providerMessageId = null,
  recipientEmail,
  type,
  subject,
  bookingId = null,
  status = 'mocked',
  attempts = 1,
  errorMessage = null
}) {
  const cleanStatus = VALID_STATUSES.has(status) ? status : 'failed';
  const cleanAttempts = Math.max(1, Math.floor(Number(attempts) || 1));

  const res = execute(
    `INSERT INTO email_deliveries (
      provider, provider_message_id, recipient_email, type, subject,
      booking_id, status, attempts, error_message
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      String(provider || 'mock').trim(),
      providerMessageId ? String(providerMessageId).trim() : null,
      String(recipientEmail || '').trim().toLowerCase(),
      String(type || 'transactional').trim(),
      String(subject || '').trim(),
      bookingId ?? null,
      cleanStatus,
      cleanAttempts,
      errorMessage ? String(errorMessage).slice(0, 1000) : null
    ]
  );

  return queryGet('SELECT * FROM email_deliveries WHERE id = ?', [
    res.lastInsertRowid
  ]);
}

export function listEmailDeliveries({
  recipientEmail = null,
  type = null,
  status = null,
  bookingId = null,
  limit = 100,
  offset = 0
} = {}) {
  const conditions = [];
  const params = [];

  if (recipientEmail) {
    conditions.push('lower(recipient_email) = ?');
    params.push(String(recipientEmail).trim().toLowerCase());
  }
  if (type) {
    conditions.push('type = ?');
    params.push(String(type).trim());
  }
  if (status) {
    conditions.push('status = ?');
    params.push(String(status).trim());
  }
  if (bookingId !== undefined && bookingId !== null) {
    conditions.push('booking_id = ?');
    params.push(Number(bookingId));
  }

  const cleanLimit = Math.min(500, Math.max(1, Number(limit) || 100));
  const cleanOffset = Math.max(0, Number(offset) || 0);
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  return queryAll(
    `SELECT * FROM email_deliveries
     ${where}
     ORDER BY created_at DESC, id DESC
     LIMIT ? OFFSET ?`,
    [...params, cleanLimit, cleanOffset]
  );
}
