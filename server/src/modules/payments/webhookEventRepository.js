import { queryGet, execute } from '../../config/db.js';

const VALID_WEBHOOK_STATUSES = new Set([
  'processing',
  'processed',
  'ignored',
  'failed'
]);

export function findWebhookEventByProviderEventId(providerEventId) {
  if (!providerEventId) return null;
  return queryGet(
    'SELECT * FROM payment_webhook_events WHERE provider_event_id = ?',
    [String(providerEventId).trim()]
  );
}

export function claimWebhookEvent({
  provider = 'stripe',
  providerEventId,
  eventType,
  payloadHash
}) {
  const cleanEventId = String(providerEventId || '').trim();
  if (!cleanEventId) {
    throw new Error('providerEventId is required to claim a webhook event.');
  }

  const existing = findWebhookEventByProviderEventId(cleanEventId);
  if (existing) {
    if (existing.status === 'failed') {
      execute(
        `UPDATE payment_webhook_events
         SET status = 'processing',
             event_type = ?,
             payload_hash = ?,
             error_message = NULL,
             received_at = datetime('now'),
             processed_at = NULL
         WHERE id = ?`,
        [String(eventType || existing.event_type), String(payloadHash || ''), existing.id]
      );
      return {
        claimed: true,
        alreadyProcessed: false,
        retry: true,
        event: findWebhookEventByProviderEventId(cleanEventId)
      };
    }

    return {
      claimed: false,
      alreadyProcessed: true,
      retry: false,
      event: existing
    };
  }

  try {
    const res = execute(
      `INSERT INTO payment_webhook_events (
        provider, provider_event_id, event_type, payload_hash, status
      ) VALUES (?, ?, ?, ?, 'processing')`,
      [
        String(provider || 'stripe').trim(),
        cleanEventId,
        String(eventType || 'unknown').trim(),
        String(payloadHash || '').trim()
      ]
    );
    const created = queryGet(
      'SELECT * FROM payment_webhook_events WHERE id = ?',
      [res.lastInsertRowid]
    );
    return {
      claimed: true,
      alreadyProcessed: false,
      retry: false,
      event: created
    };
  } catch (err) {
    if (String(err?.message || '').toLowerCase().includes('unique')) {
      const concurrent = findWebhookEventByProviderEventId(cleanEventId);
      return {
        claimed: false,
        alreadyProcessed: true,
        retry: false,
        event: concurrent
      };
    }
    throw err;
  }
}

export function markWebhookEvent({
  id,
  status,
  bookingId = null,
  paymentId = null,
  errorMessage = null
}) {
  const cleanStatus = String(status || '').trim();
  if (!VALID_WEBHOOK_STATUSES.has(cleanStatus)) {
    throw new Error(`Invalid webhook event status: ${cleanStatus}`);
  }

  execute(
    `UPDATE payment_webhook_events
     SET status = ?,
         booking_id = COALESCE(?, booking_id),
         payment_id = COALESCE(?, payment_id),
         error_message = ?,
         processed_at = CASE
           WHEN ? IN ('processed', 'ignored', 'failed') THEN datetime('now')
           ELSE processed_at
         END
     WHERE id = ?`,
    [
      cleanStatus,
      bookingId ?? null,
      paymentId ?? null,
      errorMessage ? String(errorMessage).slice(0, 1000) : null,
      cleanStatus,
      id
    ]
  );

  return queryGet('SELECT * FROM payment_webhook_events WHERE id = ?', [id]);
}
