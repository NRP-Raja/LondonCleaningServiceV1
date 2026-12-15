import { pathToFileURL } from 'node:url';
import bcrypt from 'bcryptjs';
import { closeDb, queryGet, execute, withTransaction } from '../config/db.js';
import { isDeployedEnv } from '../config/env.js';
import { runMigrations } from './migrate.js';
import { calculateQuote } from '../services/pricingService.js';

function formatLocalDate(daysOffset = 0) {
  const d = new Date();
  d.setDate(d.getDate() + daysOffset);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function formatIsoTimestamp(daysOffset = 0, hour = 10, minute = 0) {
  const d = new Date();
  d.setDate(d.getDate() + daysOffset);
  d.setHours(hour, minute, 0, 0);
  return d.toISOString();
}

const SEED_TABLES = [
  'users',
  'cleaner_profiles',
  'cleaner_availability',
  'services',
  'service_addons',
  'business_settings',
  'bookings',
  'booking_events',
  'payments',
  'job_reports',
  'notifications'
];

export function getTableCounts() {
  const counts = {};
  for (const t of SEED_TABLES) {
    const row = queryGet(`SELECT COUNT(*) AS count FROM ${t}`);
    counts[t] = Number(row?.count || 0);
  }
  return counts;
}

export function seedBaseline() {
  runMigrations();

  return withTransaction(() => {
    // 1. Seed Services
    const servicesData = [
      {
        slug: 'house',
        name: 'House Cleaning',
        description:
          'Comprehensive multi-floor townhouse and residence care across London, tailored to period interiors and fine surfaces.',
        base_price_pence: 7500,
        per_bedroom_pence: 1500,
        per_bathroom_pence: 1200,
        per_100sqft_pence: 350,
        base_duration_mins: 120,
        mins_per_bedroom: 25,
        mins_per_bathroom: 20
      },
      {
        slug: 'apartment',
        name: 'Apartment Cleaning',
        description:
          'Precision upkeep for London flats, mansion blocks, and riverside penthouses with flexible scheduling.',
        base_price_pence: 6000,
        per_bedroom_pence: 1400,
        per_bathroom_pence: 1000,
        per_100sqft_pence: 300,
        base_duration_mins: 90,
        mins_per_bedroom: 20,
        mins_per_bathroom: 15
      },
      {
        slug: 'office',
        name: 'Office Cleaning',
        description:
          'Discreet commercial workspace, boardroom, and studio maintenance for Mayfair, City, and Canary Wharf offices.',
        base_price_pence: 11000,
        per_bedroom_pence: 0,
        per_bathroom_pence: 1800,
        per_100sqft_pence: 550,
        base_duration_mins: 150,
        mins_per_bedroom: 0,
        mins_per_bathroom: 20
      },
      {
        slug: 'deep',
        name: 'Deep Spring Clean',
        description:
          'Top-to-bottom restoration covering skirting boards, grout, limescale removal, upholstery vacuuming, and high-reach dusting.',
        base_price_pence: 14500,
        per_bedroom_pence: 2500,
        per_bathroom_pence: 2000,
        per_100sqft_pence: 600,
        base_duration_mins: 180,
        mins_per_bedroom: 35,
        mins_per_bathroom: 25
      }
    ];

    for (const svc of servicesData) {
      execute(
        `INSERT OR IGNORE INTO services (
          slug, name, description, base_price_pence, per_bedroom_pence,
          per_bathroom_pence, per_100sqft_pence, base_duration_mins,
          mins_per_bedroom, mins_per_bathroom, is_active
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
          svc.slug,
          svc.name,
          svc.description,
          svc.base_price_pence,
          svc.per_bedroom_pence,
          svc.per_bathroom_pence,
          svc.per_100sqft_pence,
          svc.base_duration_mins,
          svc.mins_per_bedroom,
          svc.mins_per_bathroom
        ]
      );
    }

    // 2. Seed 6 Service Add-ons
    const addonsData = [
      {
        slug: 'oven-deep-clean',
        name: 'Oven Deep Clean',
        description: 'Degreasing of oven cavity, racks, and glass door.',
        price_pence: 3500,
        extra_duration_mins: 45
      },
      {
        slug: 'fridge-interior',
        name: 'Fridge Interior Clean',
        description: 'Sanitizing shelves, drawers, and door seals.',
        price_pence: 2500,
        extra_duration_mins: 30
      },
      {
        slug: 'interior-windows',
        name: 'Interior Windows',
        description: 'Streak-free polish of interior panes, sills, and frames.',
        price_pence: 3000,
        extra_duration_mins: 40
      },
      {
        slug: 'ironing-1hr',
        name: '1 Hour Ironing',
        description: 'Careful garment steaming and pressing service.',
        price_pence: 2800,
        extra_duration_mins: 60
      },
      {
        slug: 'eco-products',
        name: 'Eco-Friendly Products',
        description: 'Plant-derived, fragrance-gentle British cleaning formulas.',
        price_pence: 1200,
        extra_duration_mins: 0
      },
      {
        slug: 'balcony-patio',
        name: 'Balcony & Patio Care',
        description: 'Sweep, glass balustrade wipe, and outdoor furniture clean.',
        price_pence: 3200,
        extra_duration_mins: 35
      }
    ];

    for (const addon of addonsData) {
      execute(
        `INSERT OR IGNORE INTO service_addons (
          slug, name, description, price_pence, extra_duration_mins, is_active
        ) VALUES (?, ?, ?, ?, ?, 1)`,
        [
          addon.slug,
          addon.name,
          addon.description,
          addon.price_pence,
          addon.extra_duration_mins
        ]
      );
    }

    // 3. Seed Business Settings
    const settingsData = [
      ['company_name', 'Thames & Mayfair Cleaning'],
      ['free_cancel_hours', '24'],
      ['partial_cancel_hours', '12'],
      ['partial_refund_percent', '50'],
      ['min_reschedule_hours', '12'],
      ['vat_rate_percent', '20']
    ];

    for (const [key, value] of settingsData) {
      execute(
        'INSERT OR IGNORE INTO business_settings (key, value) VALUES (?, ?)',
        [key, value]
      );
    }

    return getTableCounts();
  });
}

export function bootstrapInitialManager({
  email = process.env.INITIAL_MANAGER_EMAIL,
  password = process.env.INITIAL_MANAGER_PASSWORD,
  fullName = process.env.INITIAL_MANAGER_NAME || 'Operations Manager'
} = {}) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanPassword = String(password || '');
  if (!cleanEmail || !cleanPassword) {
    return { created: false, reason: 'env_not_configured' };
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new Error('INITIAL_MANAGER_EMAIL must be a valid email address.');
  }

  const minLen = isDeployedEnv(process.env.NODE_ENV || 'development') ? 12 : 6;
  if (cleanPassword.length < minLen) {
    throw new Error(
      `INITIAL_MANAGER_PASSWORD must be at least ${minLen} characters long.`
    );
  }

  const existingManager = queryGet(
    "SELECT id, email FROM users WHERE role = 'manager' LIMIT 1"
  );
  if (existingManager) {
    return { created: false, reason: 'manager_exists', email: existingManager.email };
  }

  const existingByEmail = queryGet(
    'SELECT id FROM users WHERE lower(email) = lower(?)',
    [cleanEmail]
  );
  if (existingByEmail) {
    return { created: false, reason: 'email_exists', email: cleanEmail };
  }

  const passwordHash = bcrypt.hashSync(cleanPassword, 10);
  execute(
    `INSERT INTO users (
      email, password_hash, role, full_name, email_verified_at, is_verified, is_active
    ) VALUES (?, ?, 'manager', ?, datetime('now'), 1, 1)`,
    [cleanEmail, passwordHash, String(fullName).trim() || 'Operations Manager']
  );

  return { created: true, email: cleanEmail };
}

export function runSeed({ forceDemo = false } = {}) {
  seedBaseline();
  bootstrapInitialManager();

  const isDeployed = isDeployedEnv(process.env.NODE_ENV || 'development');
  const allowDemoSeed = process.env.ALLOW_DEMO_SEED === 'true';
  if (isDeployed && !forceDemo && !allowDemoSeed) {
    return getTableCounts();
  }

  const demoPassword =
    process.env.SEED_DEMO_PASSWORD || (isDeployed ? '' : 'LondonClean2026!');
  if (isDeployed && String(demoPassword).length < 12) {
    throw new Error(
      'SEED_DEMO_PASSWORD (minimum 12 characters) is required when seeding demo data in deployed environments.'
    );
  }

  return withTransaction(() => {
    // 4. Seed Demo Users (development/test only unless ALLOW_DEMO_SEED=true)
    const passwordHash = bcrypt.hashSync(String(demoPassword), 10);

    const usersData = [
      {
        email: 'manager@thamesmayfair.co.uk',
        role: 'manager',
        full_name: 'Eleanor Vance',
        phone: '+44 20 7946 0100',
        default_address: '18 Hanover Square, Mayfair',
        default_postcode: 'W1S 1HX'
      },
      {
        email: 'amelia.clark@thamesmayfair.co.uk',
        role: 'cleaner',
        full_name: 'Amelia Clark',
        phone: '+44 7700 900101',
        default_address: '42 Pimlico Road, Belgravia',
        default_postcode: 'SW1W 8LP'
      },
      {
        email: 'marcus.okafor@thamesmayfair.co.uk',
        role: 'cleaner',
        full_name: 'Marcus Okafor',
        phone: '+44 7700 900102',
        default_address: '15 Marsh Wall, Isle of Dogs',
        default_postcode: 'E14 9SH'
      },
      {
        email: 'sofia.kowalski@thamesmayfair.co.uk',
        role: 'cleaner',
        full_name: 'Sofia Kowalski',
        phone: '+44 7700 900103',
        default_address: '91 Kensington Park Road, Notting Hill',
        default_postcode: 'W11 2NP'
      },
      {
        email: 'oliver.bennett@example.co.uk',
        role: 'customer',
        full_name: 'Oliver Bennett',
        phone: '+44 7700 900201',
        default_address: '14 Belgrave Square',
        default_postcode: 'SW1X 8HT'
      },
      {
        email: 'priya.sharma@example.co.uk',
        role: 'customer',
        full_name: 'Priya Sharma',
        phone: '+44 7700 900202',
        default_address: '22 Marylebone High Street',
        default_postcode: 'W1U 4PR'
      },
      {
        email: 'james.thorne@example.co.uk',
        role: 'customer',
        full_name: 'James Thorne',
        phone: '+44 7700 900203',
        default_address: 'One Canada Square, Level 18',
        default_postcode: 'E14 5AB'
      }
    ];

    for (const u of usersData) {
      execute(
        `INSERT OR IGNORE INTO users (
          email, password_hash, role, full_name, phone, default_address, default_postcode, email_verified_at, is_verified, is_active
        ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), 1, 1)`,
        [
          u.email,
          passwordHash,
          u.role,
          u.full_name,
          u.phone,
          u.default_address,
          u.default_postcode
        ]
      );
    }

    const getUser = (email) =>
      queryGet('SELECT * FROM users WHERE email = ?', [email]);

    const manager = getUser('manager@thamesmayfair.co.uk');
    const amelia = getUser('amelia.clark@thamesmayfair.co.uk');
    const marcus = getUser('marcus.okafor@thamesmayfair.co.uk');
    const sofia = getUser('sofia.kowalski@thamesmayfair.co.uk');
    const oliver = getUser('oliver.bennett@example.co.uk');
    const priya = getUser('priya.sharma@example.co.uk');
    const james = getUser('james.thorne@example.co.uk');

    // 5. Seed Cleaner Profiles & Mon-Sat Availability (08:00-18:00)
    const profilesData = [
      {
        user_id: amelia.id,
        employee_code: 'TMC-CLN-01',
        bio: 'Senior residential specialist in Belgravia and Chelsea with 7 years of fine-surface care.',
        skills: ['House Cleaning', 'Deep Clean', 'Fine Surfaces', 'Eco Care'],
        coverage: ['SW1', 'SW3', 'W1', 'NW1'],
        hourly_rate_pence: 1800,
        employment_status: 'available',
        rating_avg: 4.95,
        completed_jobs_count: 142
      },
      {
        user_id: marcus.id,
        employee_code: 'TMC-CLN-02',
        bio: 'Commercial and executive suite lead covering Canary Wharf, City of London, and South Bank.',
        skills: ['Office Cleaning', 'Commercial', 'Deep Clean', 'Floor Care'],
        coverage: ['E14', 'EC2', 'SE1', 'WC2'],
        hourly_rate_pence: 1900,
        employment_status: 'on_job',
        rating_avg: 4.91,
        completed_jobs_count: 118
      },
      {
        user_id: sofia.id,
        employee_code: 'TMC-CLN-03',
        bio: 'Mayfair & Kensington detail specialist renowned for spring deep cleans and wardrobe pressing.',
        skills: ['Luxury Homes', 'Apartment Cleaning', 'Deep Clean', 'Ironing'],
        coverage: ['W1', 'W8', 'NW3', 'SW7'],
        hourly_rate_pence: 1850,
        employment_status: 'available',
        rating_avg: 4.98,
        completed_jobs_count: 176
      }
    ];

    for (const prof of profilesData) {
      execute(
        `INSERT OR IGNORE INTO cleaner_profiles (
          user_id, employee_code, bio, skills_json, coverage_postcodes_json,
          hourly_rate_pence, employment_status, rating_avg, completed_jobs_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          prof.user_id,
          prof.employee_code,
          prof.bio,
          JSON.stringify(prof.skills),
          JSON.stringify(prof.coverage),
          prof.hourly_rate_pence,
          prof.employment_status,
          prof.rating_avg,
          prof.completed_jobs_count
        ]
      );

      const existingAvail = queryGet(
        'SELECT COUNT(*) AS count FROM cleaner_availability WHERE cleaner_id = ?',
        [prof.user_id]
      );
      if (Number(existingAvail?.count || 0) === 0) {
        // Monday (1) through Saturday (6)
        for (let day = 1; day <= 6; day++) {
          execute(
            `INSERT INTO cleaner_availability (
              cleaner_id, day_of_week, specific_date, start_time, end_time, is_available, notes
            ) VALUES (?, ?, NULL, '08:00', '18:00', 1, 'Standard London shift')`,
            [prof.user_id, day]
          );
        }
      }
    }

    // 6. Seed 8 Realistic London Bookings + Payments + Events
    const bookingsSeed = [
      {
        reference_code: 'TMC-2026-1001',
        customer_id: oliver.id,
        is_guest: 0,
        service_slug: 'house',
        cleaner_id: null,
        status: 'confirmed',
        cleaner_acknowledged: 0,
        bedrooms: 3,
        bathrooms: 2,
        square_footage: 1650,
        addon_slugs: ['eco-products', 'interior-windows'],
        address_line1: '14 Belgrave Square',
        address_line2: 'Townhouse',
        city: 'London',
        postcode: 'SW1X 8HT',
        scheduled_date: formatLocalDate(3),
        scheduled_time: '10:00',
        cleaning_instructions:
          'Concierge holds spare key. Please use botanical stone cleaner on hallway marble.',
        card_brand: 'Visa',
        card_last4: '4242',
        payment_status: 'succeeded'
      },
      {
        reference_code: 'TMC-2026-1002',
        customer_id: priya.id,
        is_guest: 0,
        service_slug: 'apartment',
        cleaner_id: amelia.id,
        status: 'assigned',
        cleaner_acknowledged: 1,
        bedrooms: 2,
        bathrooms: 2,
        square_footage: 980,
        addon_slugs: ['ironing-1hr'],
        address_line1: '22 Marylebone High Street',
        address_line2: 'Flat 4B',
        city: 'London',
        postcode: 'W1U 4PR',
        scheduled_date: formatLocalDate(2),
        scheduled_time: '09:30',
        cleaning_instructions:
          'Ring intercom 4B on arrival. Linen shirts for pressing are on bedroom rail.',
        card_brand: 'Mastercard',
        card_last4: '5555',
        payment_status: 'succeeded'
      },
      {
        reference_code: 'TMC-2026-1003',
        customer_id: james.id,
        is_guest: 0,
        service_slug: 'office',
        cleaner_id: marcus.id,
        status: 'in_progress',
        cleaner_acknowledged: 1,
        bedrooms: 0,
        bathrooms: 2,
        square_footage: 2400,
        addon_slugs: ['fridge-interior'],
        address_line1: 'One Canada Square, Level 18',
        address_line2: 'Suite 18C',
        city: 'London',
        postcode: 'E14 5AB',
        scheduled_date: formatLocalDate(0),
        scheduled_time: '09:00',
        cleaning_instructions:
          'Sign in at main Canary Wharf lobby security desk for visitor pass.',
        card_brand: 'Visa',
        card_last4: '1881',
        payment_status: 'succeeded'
      },
      {
        reference_code: 'TMC-2026-1004',
        customer_id: oliver.id,
        is_guest: 0,
        service_slug: 'deep',
        cleaner_id: sofia.id,
        status: 'on_the_way',
        cleaner_acknowledged: 1,
        bedrooms: 3,
        bathrooms: 3,
        square_footage: 1900,
        addon_slugs: ['oven-deep-clean', 'eco-products'],
        address_line1: '14 Belgrave Square',
        address_line2: 'Garden Mews',
        city: 'London',
        postcode: 'SW1X 8HT',
        scheduled_date: formatLocalDate(0),
        scheduled_time: '13:00',
        cleaning_instructions:
          'Focus on kitchen extractor hood and guest suite bathrooms.',
        card_brand: 'Visa',
        card_last4: '4242',
        payment_status: 'succeeded'
      },
      {
        reference_code: 'TMC-2026-1005',
        customer_id: priya.id,
        is_guest: 0,
        service_slug: 'house',
        cleaner_id: sofia.id,
        status: 'completed',
        cleaner_acknowledged: 1,
        bedrooms: 2,
        bathrooms: 2,
        square_footage: 1200,
        addon_slugs: ['balcony-patio'],
        address_line1: '22 Marylebone High Street',
        address_line2: 'Mansion Flat 4B',
        city: 'London',
        postcode: 'W1U 4PR',
        scheduled_date: formatLocalDate(-4),
        scheduled_time: '10:00',
        cleaning_instructions:
          'Balcony planters recently watered; sweep terrace stones carefully.',
        completed_at: formatIsoTimestamp(-4, 13, 15),
        card_brand: 'Mastercard',
        card_last4: '5555',
        payment_status: 'succeeded'
      },
      {
        reference_code: 'TMC-2026-1006',
        customer_id: james.id,
        is_guest: 0,
        service_slug: 'apartment',
        cleaner_id: null,
        status: 'cancelled',
        cleaner_acknowledged: 0,
        bedrooms: 1,
        bathrooms: 1,
        square_footage: 700,
        addon_slugs: [],
        address_line1: '88 Riverside Walk',
        address_line2: 'Apt 12',
        city: 'London',
        postcode: 'E14 9QZ',
        scheduled_date: formatLocalDate(-2),
        scheduled_time: '14:00',
        cleaning_instructions: 'Please call 15 mins prior to arrival.',
        cancellation_reason: 'Client travelling abroad on short notice',
        cancelled_at: formatIsoTimestamp(-4, 11, 0),
        card_brand: 'Visa',
        card_last4: '1881',
        payment_status: 'refunded'
      },
      {
        reference_code: 'TMC-2026-1007',
        customer_id: oliver.id,
        is_guest: 0,
        service_slug: 'apartment',
        cleaner_id: amelia.id,
        status: 'rescheduled',
        cleaner_acknowledged: 0,
        bedrooms: 2,
        bathrooms: 1,
        square_footage: 920,
        addon_slugs: ['interior-windows'],
        address_line1: '88 Chelsea Manor Street',
        address_line2: 'Penthouse 2',
        city: 'London',
        postcode: 'SW3 5QP',
        scheduled_date: formatLocalDate(5),
        scheduled_time: '11:00',
        cleaning_instructions:
          'Rescheduled to Friday morning; housekeeper will open main door.',
        card_brand: 'Visa',
        card_last4: '4242',
        payment_status: 'succeeded'
      },
      {
        reference_code: 'TMC-2026-1008',
        customer_id: null,
        is_guest: 1,
        guest_name: 'Charlotte Hughes',
        guest_email: 'charlotte.hughes@example.co.uk',
        guest_phone: '+44 7700 900299',
        service_slug: 'deep',
        cleaner_id: null,
        status: 'confirmed',
        cleaner_acknowledged: 0,
        bedrooms: 2,
        bathrooms: 2,
        square_footage: 1150,
        addon_slugs: ['oven-deep-clean', 'fridge-interior'],
        address_line1: '12 Exhibition Road, South Kensington',
        address_line2: 'Garden Flat',
        city: 'London',
        postcode: 'SW7 2AZ',
        scheduled_date: formatLocalDate(4),
        scheduled_time: '10:30',
        cleaning_instructions:
          'Key lockbox beside front steps, code provided on confirmation email.',
        card_brand: 'Mastercard',
        card_last4: '4444',
        payment_status: 'succeeded'
      }
    ];

    const bookingByRef = {};

    for (const b of bookingsSeed) {
      let existing = queryGet(
        'SELECT * FROM bookings WHERE reference_code = ?',
        [b.reference_code]
      );

      if (!existing) {
        const quote = calculateQuote({
          serviceSlug: b.service_slug,
          bedrooms: b.bedrooms,
          bathrooms: b.bathrooms,
          squareFootage: b.square_footage,
          addonSlugs: b.addon_slugs
        });

        const res = execute(
          `INSERT INTO bookings (
            reference_code, customer_id, is_guest, guest_name, guest_email, guest_phone,
            service_id, cleaner_id, status, cleaner_acknowledged,
            bedrooms, bathrooms, square_footage, addons_json,
            address_line1, address_line2, city, postcode,
            scheduled_date, scheduled_time, original_scheduled_date, original_scheduled_time,
            reschedule_count, estimated_duration_mins, cleaning_instructions,
            subtotal_pence, vat_pence, total_price_pence,
            cancellation_reason, cancelled_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            b.reference_code,
            b.customer_id,
            b.is_guest,
            b.guest_name ?? null,
            b.guest_email ?? null,
            b.guest_phone ?? null,
            quote.service.id,
            b.cleaner_id,
            b.status,
            b.cleaner_acknowledged,
            b.bedrooms,
            b.bathrooms,
            b.square_footage,
            JSON.stringify(quote.addons),
            b.address_line1,
            b.address_line2,
            b.city,
            b.postcode,
            b.scheduled_date,
            b.scheduled_time,
            b.original_scheduled_date ?? b.scheduled_date,
            b.original_scheduled_time ?? b.scheduled_time,
            b.reschedule_count ?? (b.status === 'rescheduled' ? 1 : 0),
            quote.estimatedDurationMins,
            b.cleaning_instructions,
            quote.subtotalPence,
            quote.vatPence,
            quote.totalPricePence,
            b.cancellation_reason ?? null,
            b.cancelled_at ?? null,
            b.completed_at ?? null
          ]
        );
        existing = queryGet('SELECT * FROM bookings WHERE id = ?', [
          res.lastInsertRowid
        ]);

        const providerPaymentId = `sim_pi_seed_${b.reference_code.toLowerCase()}`;
        const refundedAmount =
          b.payment_status === 'refunded' ? quote.totalPricePence : 0;

        execute(
          `INSERT OR IGNORE INTO payments (
            booking_id, provider, provider_payment_id, amount_pence, currency,
            status, card_brand, card_last4, refunded_amount_pence, refund_reason, refunded_at
          ) VALUES (?, 'simulated_stripe', ?, ?, 'GBP', ?, ?, ?, ?, ?, ?)`,
          [
            existing.id,
            providerPaymentId,
            quote.totalPricePence,
            b.payment_status,
            b.card_brand,
            b.card_last4,
            refundedAmount,
            b.payment_status === 'refunded' ? b.cancellation_reason : null,
            b.payment_status === 'refunded' ? b.cancelled_at : null
          ]
        );

        if (refundedAmount > 0) {
          const seededPayment = queryGet(
            'SELECT id FROM payments WHERE provider_payment_id = ?',
            [providerPaymentId]
          );
          if (seededPayment) {
            execute(
              `INSERT OR IGNORE INTO refunds (
                payment_id, booking_id, provider_refund_id, amount_pence, currency,
                reason, actor_user_id, actor_role, idempotency_key, created_at
              ) VALUES (?, ?, ?, ?, 'GBP', ?, ?, 'customer', NULL, COALESCE(?, datetime('now')))`,
              [
                seededPayment.id,
                existing.id,
                `sim_re_seed_${b.reference_code.toLowerCase()}`,
                refundedAmount,
                b.cancellation_reason || 'Booking cancelled',
                b.customer_id,
                b.cancelled_at ?? null
              ]
            );
          }
        }

        execute(
          `INSERT INTO booking_events (
            booking_id, actor_user_id, actor_role, event_type, from_status, to_status, metadata_json
          ) VALUES (?, ?, ?, 'booking_created', NULL, 'confirmed', ?)`,
          [
            existing.id,
            b.customer_id,
            b.is_guest ? 'guest' : 'customer',
            JSON.stringify({ reference_code: b.reference_code })
          ]
        );

        if (b.cleaner_id) {
          execute(
            `INSERT INTO booking_events (
              booking_id, actor_user_id, actor_role, event_type, from_status, to_status, metadata_json
            ) VALUES (?, ?, 'manager', 'cleaner_assigned', 'confirmed', 'assigned', ?)`,
            [
              existing.id,
              manager.id,
              JSON.stringify({ cleaner_id: b.cleaner_id })
            ]
          );
        }

        if (!['confirmed', 'assigned'].includes(b.status)) {
          execute(
            `INSERT INTO booking_events (
              booking_id, actor_user_id, actor_role, event_type, from_status, to_status, metadata_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              existing.id,
              b.cleaner_id || b.customer_id || manager.id,
              b.status === 'cancelled' || b.status === 'rescheduled'
                ? 'customer'
                : 'cleaner',
              `status_${b.status}`,
              b.cleaner_id ? 'assigned' : 'confirmed',
              b.status,
              JSON.stringify({
                reason: b.cancellation_reason || null
              })
            ]
          );
        }
      }

      if (
        !existing.original_scheduled_date ||
        !existing.original_scheduled_time
      ) {
        execute(
          `UPDATE bookings
           SET original_scheduled_date = COALESCE(original_scheduled_date, scheduled_date),
               original_scheduled_time = COALESCE(original_scheduled_time, scheduled_time)
           WHERE id = ?`,
          [existing.id]
        );
        existing = queryGet('SELECT * FROM bookings WHERE id = ?', [existing.id]);
      }

      if (existing.cleaner_id) {
        const existingAssignment = queryGet(
          'SELECT id FROM booking_assignments WHERE booking_id = ? LIMIT 1',
          [existing.id]
        );
        if (!existingAssignment) {
          const isActive = ['cancelled', 'completed'].includes(existing.status)
            ? 0
            : 1;
          const unassignedReason = isActive
            ? null
            : existing.status === 'cancelled'
              ? 'booking_cancelled'
              : 'booking_completed';
          const unassignedAt = isActive
            ? null
            : existing.status === 'cancelled'
              ? existing.cancelled_at ?? existing.updated_at ?? null
              : existing.completed_at ?? existing.updated_at ?? null;
          execute(
            `INSERT INTO booking_assignments (
              booking_id, cleaner_id, assigned_by_user_id, is_active,
              override_forced, override_reason, unassigned_reason, assigned_at, unassigned_at
            ) VALUES (?, ?, ?, ?, 0, NULL, ?, datetime('now'), ?)`,
            [
              existing.id,
              existing.cleaner_id,
              manager.id,
              isActive,
              unassignedReason,
              unassignedAt
            ]
          );
        }
      }

      bookingByRef[b.reference_code] = existing;
    }

    // 7. Seed Job Reports (only if none exist yet for seeded bookings)
    const reportCountRow = queryGet('SELECT COUNT(*) AS count FROM job_reports');
    if (Number(reportCountRow?.count || 0) === 0) {
      if (bookingByRef['TMC-2026-1005']) {
        execute(
          `INSERT INTO job_reports (
            booking_id, cleaner_id, report_type, severity, title, notes, photo_url, status
          ) VALUES (?, ?, 'completion', 'low', ?, ?, NULL, 'reviewed')`,
          [
            bookingByRef['TMC-2026-1005'].id,
            sofia.id,
            'Completed townhouse and balcony terrace service',
            'All reception rooms, kitchen marble surfaces, and bathrooms completed to Mayfair checklist standard. Balcony sweep complete.'
          ]
        );
      }

      if (bookingByRef['TMC-2026-1003']) {
        execute(
          `INSERT INTO job_reports (
            booking_id, cleaner_id, report_type, severity, title, notes, photo_url, status
          ) VALUES (?, ?, 'issue', 'medium', ?, ?, NULL, 'open')`,
          [
            bookingByRef['TMC-2026-1003'].id,
            marcus.id,
            'Pantry coffee station minor water leak',
            'Noticed slow drip beneath boardroom pantry espresso line upon arrival. Area dried and flagged for building facilities.'
          ]
        );
      }
    }

    // 8. Seed Notifications (only if notifications table is empty)
    const notifCountRow = queryGet('SELECT COUNT(*) AS count FROM notifications');
    if (Number(notifCountRow?.count || 0) === 0) {
      const notifSeeds = [
        {
          recipient_user_id: manager.id,
          recipient_email: manager.email,
          booking_id: bookingByRef['TMC-2026-1001']?.id ?? null,
          type: 'booking_unassigned',
          title: 'New Booking Pending Cleaner Assignment',
          message:
            'Booking TMC-2026-1001 in Belgravia (SW1X 8HT) requires a cleaner assignment.',
          channel: 'in_app',
          is_read: 0
        },
        {
          recipient_user_id: manager.id,
          recipient_email: manager.email,
          booking_id: bookingByRef['TMC-2026-1003']?.id ?? null,
          type: 'issue_reported',
          title: 'Issue Reported at One Canada Square',
          message:
            'Marcus Okafor logged a medium-severity issue report on booking TMC-2026-1003.',
          channel: 'both',
          is_read: 0
        },
        {
          recipient_user_id: amelia.id,
          recipient_email: amelia.email,
          booking_id: bookingByRef['TMC-2026-1007']?.id ?? null,
          type: 'booking_rescheduled',
          title: 'Booking TMC-2026-1007 Rescheduled',
          message:
            'Your Chelsea Manor Street appointment was rescheduled. Please review and acknowledge the updated time.',
          channel: 'both',
          is_read: 0
        },
        {
          recipient_user_id: oliver.id,
          recipient_email: oliver.email,
          booking_id: bookingByRef['TMC-2026-1004']?.id ?? null,
          type: 'cleaner_on_the_way',
          title: 'Your Cleaner Is On The Way',
          message:
            'Sofia Kowalski is en route to 14 Belgrave Square for your Deep Spring Clean (TMC-2026-1004).',
          channel: 'both',
          is_read: 0
        },
        {
          recipient_user_id: priya.id,
          recipient_email: priya.email,
          booking_id: bookingByRef['TMC-2026-1002']?.id ?? null,
          type: 'cleaner_assigned',
          title: 'Cleaner Assigned to TMC-2026-1002',
          message:
            'Amelia Clark has been assigned to your Marylebone High Street clean.',
          channel: 'both',
          is_read: 1
        },
        {
          recipient_user_id: null,
          recipient_email: 'charlotte.hughes@example.co.uk',
          booking_id: bookingByRef['TMC-2026-1008']?.id ?? null,
          type: 'booking_confirmed',
          title: 'Guest Booking Confirmed (TMC-2026-1008)',
          message:
            'Thank you Charlotte! Your South Kensington Deep Spring Clean is confirmed. Use reference TMC-2026-1008 to manage your booking.',
          channel: 'email',
          is_read: 0
        }
      ];

      for (const n of notifSeeds) {
        execute(
          `INSERT INTO notifications (
            recipient_user_id, recipient_email, booking_id, type, title, message, channel, is_read
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            n.recipient_user_id,
            n.recipient_email,
            n.booking_id,
            n.type,
            n.title,
            n.message,
            n.channel,
            n.is_read
          ]
        );
      }
    }

    return getTableCounts();
  });
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    const counts = runSeed();
    console.log('Seed complete. Table counts:', JSON.stringify(counts, null, 2));
  } finally {
    closeDb();
  }
}
