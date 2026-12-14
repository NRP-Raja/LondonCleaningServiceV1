process.env.DB_PATH = ':memory:';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, initDb } from '../src/config/db.js';
import { runSeed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import * as bookingModel from '../src/models/bookingModel.js';
import * as bookingSerializers from '../src/modules/bookings/bookingSerializers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_SRC_DIR = path.resolve(__dirname, '../src');
const MODULES_DIR = path.join(SERVER_SRC_DIR, 'modules');
const CONTROLLERS_DIR = path.join(SERVER_SRC_DIR, 'controllers');

const EXPECTED_MODULES = [
  'auth',
  'bookings',
  'scheduling',
  'assignments',
  'staff',
  'customers',
  'payments',
  'notifications',
  'audit',
  'reporting'
];

function collectJsFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('Modular Monolith Architecture & Boundaries', () => {
  let app;

  beforeEach(() => {
    initDb(':memory:');
    runSeed();
    app = createApp();
  });

  afterEach(() => {
    closeDb();
  });

  it('exposes all 10 business capability modules with clean index.js entrypoints', async () => {
    for (const moduleName of EXPECTED_MODULES) {
      const moduleDir = path.join(MODULES_DIR, moduleName);
      const indexPath = path.join(moduleDir, 'index.js');

      expect(fs.existsSync(moduleDir), `Missing module directory: ${moduleName}`).toBe(true);
      expect(fs.existsSync(indexPath), `Missing index.js in module: ${moduleName}`).toBe(true);

      const imported = await import(pathToFileURL(indexPath).href);
      expect(Object.keys(imported).length).toBeGreaterThan(0);
    }
  });

  it('forbids direct config/db.js imports in all HTTP controllers (legacy and modular)', () => {
    const legacyControllers = collectJsFiles(CONTROLLERS_DIR);
    const modularControllers = collectJsFiles(MODULES_DIR).filter((filePath) =>
      /controller/i.test(path.basename(filePath))
    );

    const allControllers = [...legacyControllers, ...modularControllers];
    expect(allControllers.length).toBeGreaterThanOrEqual(8);

    const dbImportRe = /(?:from\s+['"][^'"]*config\/db\.js['"]|import\s*\(\s*['"][^'"]*config\/db\.js['"]\s*\))/;

    for (const controllerPath of allControllers) {
      const source = fs.readFileSync(controllerPath, 'utf8');
      expect(
        dbImportRe.test(source),
        `Controller must not import config/db.js directly: ${path.relative(SERVER_SRC_DIR, controllerPath)}`
      ).toBe(false);
    }
  });

  it('enforces customer, cleaner, and manager redaction in bookingSerializers and preserves legacy bookingModel exports', () => {
    expect(bookingModel.toCustomerBookingView).toBe(bookingSerializers.toCustomerBookingView);
    expect(bookingModel.toCleanerBookingView).toBe(bookingSerializers.toCleanerBookingView);
    expect(bookingModel.toManagerBookingView).toBe(bookingSerializers.toManagerBookingView);
    expect(bookingModel.parseAddons).toBe(bookingSerializers.parseAddons);
    expect(bookingModel.parseMetadata).toBe(bookingSerializers.parseMetadata);

    const baseRow = {
      id: 42,
      reference_code: 'TMC-2026-9042',
      customer_id: 7,
      is_guest: 0,
      guest_name: null,
      guest_email: null,
      guest_phone: null,
      registered_customer_name: 'Oliver Bennett',
      registered_customer_email: 'oliver.bennett@example.co.uk',
      registered_customer_phone: '+44 7700 900201',
      service_id: 1,
      service_slug: 'house',
      service_name: 'House Cleaning',
      cleaner_id: 3,
      cleaner_name: 'Amelia Clark',
      cleaner_email: 'amelia.clark@thamesmayfair.co.uk',
      cleaner_phone: '+44 7700 900101',
      cleaner_hourly_rate_pence: 1800,
      cleaner_employee_code: 'TMC-CLN-01',
      cleaner_rating: 4.95,
      status: 'assigned',
      cleaner_acknowledged: 1,
      bedrooms: 3,
      bathrooms: 2,
      square_footage: 1650,
      addons_json: JSON.stringify([{ id: 5, slug: 'eco-products', name: 'Eco-Friendly Products', price_pence: 1200, extra_duration_mins: 0 }]),
      address_line1: '14 Belgrave Square',
      address_line2: 'Townhouse',
      city: 'London',
      postcode: 'SW1X 8HT',
      scheduled_date: '2026-12-20',
      scheduled_time: '10:00',
      estimated_duration_mins: 275,
      cleaning_instructions: 'Concierge key code 4821',
      subtotal_pence: 24550,
      vat_pence: 4910,
      total_price_pence: 29460,
      payment_status: 'succeeded',
      card_brand: 'Visa',
      card_last4: '4242',
      internal_notes: 'VIP client internal dispatch note'
    };

    const customerView = bookingSerializers.toCustomerBookingView(baseRow);
    expect(customerView.cleaner_name).toBe('Amelia Clark');
    expect(customerView.cleaner_rating).toBe(4.95);
    expect(customerView).not.toHaveProperty('cleaner_email');
    expect(customerView).not.toHaveProperty('cleaner_phone');
    expect(customerView).not.toHaveProperty('cleaner_hourly_rate_pence');
    expect(customerView).not.toHaveProperty('cleaner_employee_code');
    expect(customerView).not.toHaveProperty('internal_notes');

    const unassignedCustomerView = bookingSerializers.toCustomerBookingView({
      ...baseRow,
      cleaner_id: null
    });
    expect(unassignedCustomerView.cleaner_name).toBeNull();
    expect(unassignedCustomerView.cleaner_rating).toBeNull();

    const activeCleanerView = bookingSerializers.toCleanerBookingView(baseRow);
    expect(activeCleanerView.customer_phone).toBe('+44 7700 900201');
    expect(activeCleanerView.address_line2).toBe('Townhouse');
    expect(activeCleanerView.cleaning_instructions).toBe('Concierge key code 4821');
    expect(activeCleanerView).not.toHaveProperty('subtotal_pence');
    expect(activeCleanerView).not.toHaveProperty('vat_pence');
    expect(activeCleanerView).not.toHaveProperty('total_price_pence');
    expect(activeCleanerView).not.toHaveProperty('card_last4');
    expect(activeCleanerView).not.toHaveProperty('card_brand');

    const completedCleanerView = bookingSerializers.toCleanerBookingView({
      ...baseRow,
      status: 'completed'
    });
    expect(completedCleanerView.customer_phone).toBeNull();
    expect(completedCleanerView.address_line2).toBe('');
    expect(completedCleanerView.cleaning_instructions).toBe('');

    const managerView = bookingSerializers.toManagerBookingView(baseRow);
    expect(managerView.customer_name).toBe('Oliver Bennett');
    expect(managerView.customer_email).toBe('oliver.bennett@example.co.uk');
    expect(managerView.total_price_pence).toBe(29460);
    expect(managerView.card_last4).toBe('4242');
    expect(managerView.cleaner_employee_code).toBe('TMC-CLN-01');
  });

  it('keeps all 8 API route groups and core contracts functional via createApp()', async () => {
    const healthRes = await request(app).get('/api/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.db).toBe(true);

    const catalogRes = await request(app).get('/api/public/catalog');
    expect(catalogRes.status).toBe(200);
    expect(Array.isArray(catalogRes.body.services)).toBe(true);
    expect(catalogRes.body.services.length).toBeGreaterThanOrEqual(4);

    const quoteRes = await request(app)
      .post('/api/public/quote')
      .send({
        serviceSlug: 'house',
        bedrooms: 2,
        bathrooms: 1,
        squareFootage: 1000,
        addonSlugs: []
      });
    expect(quoteRes.status).toBe(200);
    expect(quoteRes.body.quote.currency).toBe('GBP');
    expect(quoteRes.body.quote.totalPricePence).toBeGreaterThan(0);

    const unauthCustomer = await request(app).get('/api/customer/bookings');
    expect(unauthCustomer.status).toBe(401);

    const unauthCleaner = await request(app).get('/api/cleaner/jobs');
    expect(unauthCleaner.status).toBe(401);

    const unauthManager = await request(app).get('/api/manager/overview');
    expect(unauthManager.status).toBe(401);

    const unauthNotifications = await request(app).get('/api/notifications');
    expect(unauthNotifications.status).toBe(401);

    const unauthUpload = await request(app).get('/api/uploads/missing.png');
    expect([401, 403]).toContain(unauthUpload.status);

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'oliver.bennett@example.co.uk', password: 'WrongPassword!' });
    expect(loginRes.status).toBe(401);

    const webhookRes = await request(app)
      .post('/api/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .send('{}');
    expect([400, 503]).toContain(webhookRes.status);
  });
});
