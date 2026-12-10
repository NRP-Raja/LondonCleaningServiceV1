CREATE TABLE IF NOT EXISTS schema_migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename TEXT NOT NULL UNIQUE,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('customer', 'cleaner', 'manager')),
  full_name TEXT NOT NULL,
  phone TEXT,
  default_address TEXT,
  default_postcode TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS cleaner_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  employee_code TEXT NOT NULL UNIQUE,
  bio TEXT DEFAULT '',
  skills_json TEXT NOT NULL DEFAULT '[]',
  coverage_postcodes_json TEXT NOT NULL DEFAULT '[]',
  hourly_rate_pence INTEGER NOT NULL DEFAULT 1800 CHECK (hourly_rate_pence >= 0),
  employment_status TEXT NOT NULL DEFAULT 'available' CHECK (employment_status IN ('available', 'on_job', 'off_duty', 'inactive')),
  rating_avg REAL NOT NULL DEFAULT 4.9 CHECK (rating_avg >= 0 AND rating_avg <= 5),
  completed_jobs_count INTEGER NOT NULL DEFAULT 0 CHECK (completed_jobs_count >= 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS cleaner_availability (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cleaner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day_of_week INTEGER CHECK (day_of_week IS NULL OR (day_of_week >= 0 AND day_of_week <= 6)),
  specific_date TEXT,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  is_available INTEGER NOT NULL DEFAULT 1 CHECK (is_available IN (0, 1)),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  base_price_pence INTEGER NOT NULL CHECK (base_price_pence >= 0),
  per_bedroom_pence INTEGER NOT NULL DEFAULT 0 CHECK (per_bedroom_pence >= 0),
  per_bathroom_pence INTEGER NOT NULL DEFAULT 0 CHECK (per_bathroom_pence >= 0),
  per_100sqft_pence INTEGER NOT NULL DEFAULT 0 CHECK (per_100sqft_pence >= 0),
  base_duration_mins INTEGER NOT NULL DEFAULT 90 CHECK (base_duration_mins > 0),
  mins_per_bedroom INTEGER NOT NULL DEFAULT 25 CHECK (mins_per_bedroom >= 0),
  mins_per_bathroom INTEGER NOT NULL DEFAULT 20 CHECK (mins_per_bathroom >= 0),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS service_addons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_pence INTEGER NOT NULL CHECK (price_pence >= 0),
  extra_duration_mins INTEGER NOT NULL DEFAULT 0 CHECK (extra_duration_mins >= 0),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))
);

CREATE TABLE IF NOT EXISTS business_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reference_code TEXT NOT NULL UNIQUE,
  customer_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  is_guest INTEGER NOT NULL DEFAULT 0 CHECK (is_guest IN (0, 1)),
  guest_name TEXT,
  guest_email TEXT,
  guest_phone TEXT,
  service_id INTEGER NOT NULL REFERENCES services(id),
  cleaner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'assigned', 'on_the_way', 'in_progress', 'completed', 'cancelled', 'rescheduled')),
  cleaner_acknowledged INTEGER NOT NULL DEFAULT 0 CHECK (cleaner_acknowledged IN (0, 1)),
  bedrooms INTEGER NOT NULL DEFAULT 1 CHECK (bedrooms >= 0),
  bathrooms INTEGER NOT NULL DEFAULT 1 CHECK (bathrooms >= 0),
  square_footage INTEGER NOT NULL DEFAULT 0 CHECK (square_footage >= 0),
  addons_json TEXT NOT NULL DEFAULT '[]',
  address_line1 TEXT NOT NULL,
  address_line2 TEXT DEFAULT '',
  city TEXT NOT NULL DEFAULT 'London',
  postcode TEXT NOT NULL,
  scheduled_date TEXT NOT NULL,
  scheduled_time TEXT NOT NULL,
  estimated_duration_mins INTEGER NOT NULL DEFAULT 120 CHECK (estimated_duration_mins > 0),
  cleaning_instructions TEXT DEFAULT '',
  subtotal_pence INTEGER NOT NULL DEFAULT 0 CHECK (subtotal_pence >= 0),
  vat_pence INTEGER NOT NULL DEFAULT 0 CHECK (vat_pence >= 0),
  total_price_pence INTEGER NOT NULL DEFAULT 0 CHECK (total_price_pence >= 0),
  cancellation_reason TEXT,
  cancelled_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS booking_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_role TEXT,
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'simulated_stripe',
  provider_payment_id TEXT NOT NULL UNIQUE,
  amount_pence INTEGER NOT NULL CHECK (amount_pence >= 0),
  currency TEXT NOT NULL DEFAULT 'GBP',
  status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'partially_refunded', 'refunded')),
  card_brand TEXT,
  card_last4 TEXT,
  refunded_amount_pence INTEGER NOT NULL DEFAULT 0 CHECK (refunded_amount_pence >= 0),
  refund_reason TEXT,
  refunded_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS job_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  cleaner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  report_type TEXT NOT NULL CHECK (report_type IN ('completion', 'issue')),
  severity TEXT NOT NULL DEFAULT 'low' CHECK (severity IN ('low', 'medium', 'high')),
  title TEXT NOT NULL,
  notes TEXT DEFAULT '',
  photo_url TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewed', 'resolved')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  recipient_email TEXT,
  booking_id INTEGER REFERENCES bookings(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'both' CHECK (channel IN ('in_app', 'email', 'both')),
  is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_cleaner_profiles_status ON cleaner_profiles(employment_status);
CREATE INDEX IF NOT EXISTS idx_cleaner_availability_cleaner_day ON cleaner_availability(cleaner_id, day_of_week);
CREATE INDEX IF NOT EXISTS idx_cleaner_availability_date ON cleaner_availability(cleaner_id, specific_date);
CREATE INDEX IF NOT EXISTS idx_bookings_customer_id ON bookings(customer_id);
CREATE INDEX IF NOT EXISTS idx_bookings_cleaner_id ON bookings(cleaner_id);
CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(status);
CREATE INDEX IF NOT EXISTS idx_bookings_scheduled_date ON bookings(scheduled_date);
CREATE INDEX IF NOT EXISTS idx_bookings_guest_email ON bookings(guest_email);
CREATE INDEX IF NOT EXISTS idx_bookings_reference ON bookings(reference_code);
CREATE INDEX IF NOT EXISTS idx_booking_events_booking_id ON booking_events(booking_id);
CREATE INDEX IF NOT EXISTS idx_payments_booking_id ON payments(booking_id);
CREATE INDEX IF NOT EXISTS idx_job_reports_booking_id ON job_reports(booking_id);
CREATE INDEX IF NOT EXISTS idx_job_reports_status ON job_reports(status);
CREATE INDEX IF NOT EXISTS idx_notifications_recipient ON notifications(recipient_user_id, is_read);
