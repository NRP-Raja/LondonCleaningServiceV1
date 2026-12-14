export function parseAddons(addonsJson) {
  if (Array.isArray(addonsJson)) return addonsJson;
  if (!addonsJson) return [];
  try {
    const parsed = JSON.parse(addonsJson);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function parseMetadata(metadataJson) {
  if (metadataJson && typeof metadataJson === 'object') return metadataJson;
  if (!metadataJson) return {};
  try {
    return JSON.parse(metadataJson);
  } catch {
    return {};
  }
}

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
