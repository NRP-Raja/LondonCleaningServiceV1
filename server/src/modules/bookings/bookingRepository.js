import crypto from 'node:crypto';
import { queryAll, queryGet, execute, withTransaction } from '../../config/db.js';
import { AppError } from '../../middleware/validate.js';
import {
  parseMetadata,
  toCustomerBookingView,
  toCleanerBookingView,
  toManagerBookingView
} from './bookingSerializers.js';

export { toCustomerBookingView, toCleanerBookingView, toManagerBookingView };

const BASE_BOOKING_SELECT = `
  SELECT
    b.*,
    s.slug AS service_slug,
    s.name AS service_name,
    cu.full_name AS registered_customer_name,
    cu.email AS registered_customer_email,
    cu.phone AS registered_customer_phone,
    cl.full_name AS cleaner_name,
    cl.email AS cleaner_email,
    cl.phone AS cleaner_phone,
    cp.employee_code AS cleaner_employee_code,
    cp.hourly_rate_pence AS cleaner_hourly_rate_pence,
    cp.rating_avg AS cleaner_rating,
    p.id AS payment_id,
    p.provider AS payment_provider,
    p.provider_payment_id,
    p.status AS payment_status,
    p.amount_pence AS payment_amount_pence,
    p.card_brand,
    p.card_last4,
    p.refunded_amount_pence,
    p.refund_reason,
    p.refunded_at
  FROM bookings b
  JOIN services s ON s.id = b.service_id
  LEFT JOIN users cu ON cu.id = b.customer_id
  LEFT JOIN users cl ON cl.id = b.cleaner_id
  LEFT JOIN cleaner_profiles cp ON cp.user_id = cl.id
  LEFT JOIN payments p ON p.id = (
    SELECT p2.id FROM payments p2
    WHERE p2.booking_id = b.id
    ORDER BY p2.id DESC
    LIMIT 1
  )
`;

export function generateReferenceCode() {
  const year = new Date().getUTCFullYear();
  for (let i = 0; i < 10; i++) {
    const suffix = crypto.randomInt(1000, 9999);
    const code = `TMC-${year}-${suffix}`;
    const existing = queryGet(
      'SELECT id FROM bookings WHERE reference_code = ?',
      [code]
    );
    if (!existing) return code;
  }
  const fallback = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `TMC-${year}-${fallback}`;
}

export function getSqliteNow() {
  const row = queryGet("SELECT datetime('now') AS now");
  return row?.now || new Date().toISOString().replace('T', ' ').slice(0, 19);
}

export function countOtherActiveJobsForCleaner(cleanerId, excludeBookingId) {
  const row = queryGet(
    `SELECT COUNT(*) AS count
     FROM bookings
     WHERE cleaner_id = ?
       AND id != ?
       AND status IN ('on_the_way', 'in_progress')`,
    [cleanerId, excludeBookingId]
  );
  return Number(row?.count || 0);
}

export function findBookingById(id) {
  return queryGet(`${BASE_BOOKING_SELECT} WHERE b.id = ?`, [id]);
}

export function findBookingByReference(referenceCode) {
  if (!referenceCode) return null;
  return queryGet(
    `${BASE_BOOKING_SELECT} WHERE upper(b.reference_code) = upper(?)`,
    [String(referenceCode).trim()]
  );
}

export function findGuestBooking(referenceCode, email) {
  if (!referenceCode || !email) return null;
  return queryGet(
    `${BASE_BOOKING_SELECT}
     WHERE upper(b.reference_code) = upper(?)
       AND b.is_guest = 1
       AND b.customer_id IS NULL
       AND lower(b.guest_email) = lower(?)`,
    [String(referenceCode).trim(), String(email).trim()]
  );
}

export function listBookings(filters = {}) {
  const conditions = [];
  const params = [];

  if (filters.customerId !== undefined) {
    conditions.push('b.customer_id = ?');
    params.push(filters.customerId);
  }
  if (filters.cleanerId !== undefined) {
    conditions.push('b.cleaner_id = ?');
    params.push(filters.cleanerId);
  }
  if (filters.unassignedOnly) {
    conditions.push('b.cleaner_id IS NULL');
  }
  if (filters.status) {
    if (Array.isArray(filters.status)) {
      const placeholders = filters.status.map(() => '?').join(', ');
      conditions.push(`b.status IN (${placeholders})`);
      params.push(...filters.status);
    } else {
      conditions.push('b.status = ?');
      params.push(filters.status);
    }
  }
  if (filters.dateFrom) {
    conditions.push('b.scheduled_date >= ?');
    params.push(filters.dateFrom);
  }
  if (filters.dateTo) {
    conditions.push('b.scheduled_date <= ?');
    params.push(filters.dateTo);
  }
  if (filters.postcode) {
    conditions.push('upper(b.postcode) LIKE upper(?)');
    params.push(`${String(filters.postcode).trim()}%`);
  }
  if (filters.search) {
    const q = `%${String(filters.search).trim()}%`;
    conditions.push(
      `(upper(b.reference_code) LIKE upper(?)
        OR lower(COALESCE(cu.full_name, b.guest_name, '')) LIKE lower(?)
        OR lower(COALESCE(cu.email, b.guest_email, '')) LIKE lower(?)
        OR upper(b.postcode) LIKE upper(?)
        OR lower(b.address_line1) LIKE lower(?))`
    );
    params.push(q, q, q, q, q);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return queryAll(
    `${BASE_BOOKING_SELECT} ${where} ORDER BY b.scheduled_date ASC, b.scheduled_time ASC, b.id DESC`,
    params
  );
}

export function createBooking(data) {
  const referenceCode = data.referenceCode || generateReferenceCode();
  const addonsJson =
    typeof data.addonsJson === 'string'
      ? data.addonsJson
      : JSON.stringify(data.addons || []);

  const originalScheduledDate =
    data.originalScheduledDate ??
    data.original_scheduled_date ??
    data.scheduledDate;
  const originalScheduledTime =
    data.originalScheduledTime ??
    data.original_scheduled_time ??
    data.scheduledTime;
  const rescheduleCount = Number(
    data.rescheduleCount ?? data.reschedule_count ?? 0
  );

  const res = execute(
    `INSERT INTO bookings (
      reference_code, customer_id, is_guest, guest_name, guest_email, guest_phone,
      service_id, cleaner_id, status, cleaner_acknowledged,
      bedrooms, bathrooms, square_footage, addons_json,
      address_line1, address_line2, city, postcode,
      scheduled_date, scheduled_time, original_scheduled_date, original_scheduled_time,
      reschedule_count, estimated_duration_mins, cleaning_instructions,
      subtotal_pence, vat_pence, total_price_pence,
      cancellation_reason, acknowledged_at, on_the_way_at, started_at, cancelled_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      referenceCode,
      data.customerId ?? null,
      data.isGuest ? 1 : 0,
      data.guestName ?? null,
      data.guestEmail ? String(data.guestEmail).trim().toLowerCase() : null,
      data.guestPhone ?? null,
      data.serviceId,
      data.cleanerId ?? null,
      data.status || 'pending',
      data.cleanerAcknowledged ? 1 : 0,
      data.bedrooms ?? 1,
      data.bathrooms ?? 1,
      data.squareFootage ?? 0,
      addonsJson,
      data.addressLine1,
      data.addressLine2 ?? '',
      data.city || 'London',
      data.postcode,
      data.scheduledDate,
      data.scheduledTime,
      originalScheduledDate,
      originalScheduledTime,
      rescheduleCount,
      data.estimatedDurationMins ?? 120,
      data.cleaningInstructions ?? '',
      data.subtotalPence ?? 0,
      data.vatPence ?? 0,
      data.totalPricePence ?? 0,
      data.cancellationReason ?? null,
      data.acknowledgedAt ?? data.acknowledged_at ?? null,
      data.onTheWayAt ?? data.on_the_way_at ?? null,
      data.startedAt ?? data.started_at ?? null,
      data.cancelledAt ?? null,
      data.completedAt ?? null
    ]
  );

  return findBookingById(res.lastInsertRowid);
}

export function updateBooking(id, fields = {}, options = {}) {
  const allowed = [
    'customer_id',
    'is_guest',
    'cleaner_id',
    'status',
    'cleaner_acknowledged',
    'bedrooms',
    'bathrooms',
    'square_footage',
    'addons_json',
    'address_line1',
    'address_line2',
    'city',
    'postcode',
    'scheduled_date',
    'scheduled_time',
    'original_scheduled_date',
    'original_scheduled_time',
    'reschedule_count',
    'estimated_duration_mins',
    'cleaning_instructions',
    'subtotal_pence',
    'vat_pence',
    'total_price_pence',
    'cancellation_reason',
    'acknowledged_at',
    'on_the_way_at',
    'started_at',
    'cancelled_at',
    'completed_at'
  ];
  const sets = [];
  const params = [];

  for (const key of allowed) {
    if (fields[key] !== undefined) {
      sets.push(`${key} = ?`);
      if (key === 'is_guest' || key === 'cleaner_acknowledged') {
        params.push(fields[key] ? 1 : 0);
      } else {
        params.push(fields[key]);
      }
    }
  }

  if (sets.length === 0) return findBookingById(id);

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
    options.expectedStatus !== undefined &&
    options.expectedStatus !== null
  ) {
    if (Array.isArray(options.expectedStatus)) {
      if (options.expectedStatus.length === 0) {
        throw new AppError(
          409,
          'CONCURRENT_MODIFICATION',
          'Booking was modified concurrently. Please refresh and retry.'
        );
      }
      const placeholders = options.expectedStatus.map(() => '?').join(', ');
      whereParts.push(`status IN (${placeholders})`);
      whereParams.push(...options.expectedStatus);
    } else {
      whereParts.push('status = ?');
      whereParams.push(options.expectedStatus);
    }
    hasGuard = true;
  }

  const res = execute(
    `UPDATE bookings SET ${sets.join(', ')} WHERE ${whereParts.join(' AND ')}`,
    [...params, ...whereParams]
  );

  if (hasGuard && res.changes === 0) {
    throw new AppError(
      409,
      'CONCURRENT_MODIFICATION',
      'Booking was modified concurrently. Please refresh and retry.'
    );
  }

  return findBookingById(id);
}

export function addBookingEvent({
  bookingId,
  actorUserId = null,
  actorRole = 'system',
  eventType,
  fromStatus = null,
  toStatus = null,
  metadata = {}
}) {
  const res = execute(
    `INSERT INTO booking_events (
      booking_id, actor_user_id, actor_role, event_type, from_status, to_status, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      bookingId,
      actorUserId,
      actorRole,
      eventType,
      fromStatus,
      toStatus,
      typeof metadata === 'string' ? metadata : JSON.stringify(metadata || {})
    ]
  );
  const row = queryGet('SELECT * FROM booking_events WHERE id = ?', [
    res.lastInsertRowid
  ]);
  return row ? { ...row, metadata: parseMetadata(row.metadata_json) } : null;
}

export function listBookingEvents(bookingId) {
  const rows = queryAll(
    `SELECT e.*, u.full_name AS actor_name
     FROM booking_events e
     LEFT JOIN users u ON u.id = e.actor_user_id
     WHERE e.booking_id = ?
     ORDER BY e.created_at ASC, e.id ASC`,
    [bookingId]
  );
  return rows.map((r) => ({
    ...r,
    metadata: parseMetadata(r.metadata_json)
  }));
}

export function claimGuestBookings({ customerId, email, referenceCode = null }) {
  return withTransaction(() => {
    const cleanEmail = email ? String(email).trim().toLowerCase() : null;
    const cleanRef = referenceCode ? String(referenceCode).trim().toUpperCase() : null;

    if (!cleanRef || !cleanEmail) {
      return [];
    }

    const candidates = queryAll(
      `SELECT * FROM bookings
       WHERE customer_id IS NULL
         AND is_guest = 1
         AND upper(reference_code) = ?
         AND lower(guest_email) = ?`,
      [cleanRef, cleanEmail]
    );

    const claimedIds = [];
    for (const row of candidates) {
      const claimRes = execute(
        `UPDATE bookings
         SET customer_id = ?, is_guest = 0, guest_email = NULL, version = version + 1, updated_at = datetime('now')
         WHERE id = ? AND customer_id IS NULL AND is_guest = 1`,
        [customerId, row.id]
      );
      if (claimRes.changes === 0) continue;
      addBookingEvent({
        bookingId: row.id,
        actorUserId: customerId,
        actorRole: 'customer',
        eventType: 'guest_claimed',
        fromStatus: row.status,
        toStatus: row.status,
        metadata: { reference_code: row.reference_code }
      });
      claimedIds.push(row.id);
    }

    return claimedIds.map((id) => toCustomerBookingView(findBookingById(id)));
  });
}
