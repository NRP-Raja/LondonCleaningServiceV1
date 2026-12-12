import crypto from 'node:crypto';
import { queryAll, queryGet, execute, withTransaction } from '../config/db.js';
import { AppError } from '../middleware/validate.js';

function parseAddons(addonsJson) {
  if (Array.isArray(addonsJson)) return addonsJson;
  if (!addonsJson) return [];
  try {
    const parsed = JSON.parse(addonsJson);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseMetadata(metadataJson) {
  if (metadataJson && typeof metadataJson === 'object') return metadataJson;
  if (!metadataJson) return {};
  try {
    return JSON.parse(metadataJson);
  } catch {
    return {};
  }
}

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

/**
 * Customer / Guest view:
 * NEVER exposes cleaner email, cleaner phone, cleaner hourly_rate_pence,
 * cleaner employee_code, or internal notes.
 * Only exposes cleaner_name & cleaner_rating if assigned.
 */
export function toCustomerBookingView(row) {
  if (!row) return null;
  const isAssigned = Boolean(row.cleaner_id);
  return {
    id: row.id,
    reference_code: row.reference_code,
    customer_id: row.customer_id ?? null,
    is_guest: Boolean(row.is_guest),
    guest_name: row.guest_name ?? null,
    guest_email: row.guest_email ?? null,
    guest_phone: row.guest_phone ?? null,
    service_id: row.service_id,
    service_slug: row.service_slug ?? null,
    service_name: row.service_name ?? null,
    cleaner_id: row.cleaner_id ?? null,
    cleaner_name: isAssigned ? (row.cleaner_name ?? null) : null,
    cleaner_rating: isAssigned ? (row.cleaner_rating ?? null) : null,
    status: row.status,
    cleaner_acknowledged: Boolean(row.cleaner_acknowledged),
    bedrooms: row.bedrooms,
    bathrooms: row.bathrooms,
    square_footage: row.square_footage,
    addons: parseAddons(row.addons_json),
    addons_json: row.addons_json,
    address_line1: row.address_line1,
    address_line2: row.address_line2 ?? '',
    city: row.city,
    postcode: row.postcode,
    scheduled_date: row.scheduled_date,
    scheduled_time: row.scheduled_time,
    original_scheduled_date: row.original_scheduled_date ?? row.scheduled_date,
    original_scheduled_time: row.original_scheduled_time ?? row.scheduled_time,
    reschedule_count: Number(row.reschedule_count ?? 0),
    version: Number(row.version ?? 1),
    estimated_duration_mins: row.estimated_duration_mins,
    cleaning_instructions: row.cleaning_instructions ?? '',
    subtotal_pence: row.subtotal_pence,
    vat_pence: row.vat_pence,
    total_price_pence: row.total_price_pence,
    payment_status: row.payment_status ?? null,
    card_brand: row.card_brand ?? null,
    card_last4: row.card_last4 ?? null,
    refunded_amount_pence: row.refunded_amount_pence ?? 0,
    refund_reason: row.refund_reason ?? null,
    refunded_at: row.refunded_at ?? null,
    cancellation_reason: row.cancellation_reason ?? null,
    acknowledged_at: row.acknowledged_at ?? null,
    on_the_way_at: row.on_the_way_at ?? null,
    started_at: row.started_at ?? null,
    cancelled_at: row.cancelled_at ?? null,
    completed_at: row.completed_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

/**
 * Cleaner view:
 * NEVER exposes customer payment card details, pricing breakdown
 * (subtotal_pence / vat_pence / total_price_pence), or other cleaners' details.
 * Redacts customer phone, address_line2, and cleaning_instructions (access/lockbox
 * codes) once a booking is completed or cancelled.
 */
export function toCleanerBookingView(row) {
  if (!row) return null;
  const redactSensitive =
    row.status === 'completed' || row.status === 'cancelled';
  const customerName = row.registered_customer_name || row.guest_name || 'Client';
  const rawPhone = row.registered_customer_phone || row.guest_phone || null;
  const sanitizedAddons = parseAddons(row.addons_json).map((addon) =>
    addon && typeof addon === 'object'
      ? {
          id: addon.id,
          slug: addon.slug,
          name: addon.name,
          extra_duration_mins: addon.extra_duration_mins ?? 0
        }
      : addon
  );

  const view = {
    id: row.id,
    reference_code: row.reference_code,
    service_id: row.service_id,
    service_slug: row.service_slug ?? null,
    service_name: row.service_name ?? null,
    cleaner_id: row.cleaner_id ?? null,
    status: row.status,
    cleaner_acknowledged: Boolean(row.cleaner_acknowledged),
    customer_name: customerName,
    customer_phone: redactSensitive ? null : rawPhone,
    address_line1: row.address_line1,
    address_line2: redactSensitive ? '' : (row.address_line2 ?? ''),
    city: row.city,
    postcode: row.postcode,
    scheduled_date: row.scheduled_date,
    scheduled_time: row.scheduled_time,
    original_scheduled_date: row.original_scheduled_date ?? row.scheduled_date,
    original_scheduled_time: row.original_scheduled_time ?? row.scheduled_time,
    reschedule_count: Number(row.reschedule_count ?? 0),
    version: Number(row.version ?? 1),
    estimated_duration_mins: row.estimated_duration_mins,
    bedrooms: row.bedrooms,
    bathrooms: row.bathrooms,
    square_footage: row.square_footage,
    addons: sanitizedAddons,
    addons_json: JSON.stringify(sanitizedAddons),
    cleaning_instructions: redactSensitive
      ? ''
      : (row.cleaning_instructions ?? ''),
    acknowledged_at: row.acknowledged_at ?? null,
    on_the_way_at: row.on_the_way_at ?? null,
    started_at: row.started_at ?? null,
    completed_at: row.completed_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };

  if (row.own_reports !== undefined) {
    view.own_reports = row.own_reports;
  }
  return view;
}

/**
 * Manager view:
 * Full operational record including customer, cleaner, and payment metadata.
 */
export function toManagerBookingView(row) {
  if (!row) return null;
  return {
    ...row,
    version: Number(row.version ?? 1),
    original_scheduled_date: row.original_scheduled_date ?? row.scheduled_date,
    original_scheduled_time: row.original_scheduled_time ?? row.scheduled_time,
    reschedule_count: Number(row.reschedule_count ?? 0),
    is_guest: Boolean(row.is_guest),
    cleaner_acknowledged: Boolean(row.cleaner_acknowledged),
    acknowledged_at: row.acknowledged_at ?? null,
    on_the_way_at: row.on_the_way_at ?? null,
    started_at: row.started_at ?? null,
    customer_name: row.registered_customer_name || row.guest_name || null,
    customer_email: row.registered_customer_email || row.guest_email || null,
    customer_phone: row.registered_customer_phone || row.guest_phone || null,
    addons: parseAddons(row.addons_json)
  };
}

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
