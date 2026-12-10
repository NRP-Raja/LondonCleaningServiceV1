process.env.DB_PATH = ':memory:';

import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, initDb } from '../src/config/db.js';
import { runSeed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import * as serviceModel from '../src/models/serviceModel.js';
import {
  isValidUkPostcode,
  normalizeUkPostcode
} from '../src/middleware/validate.js';

function getFutureDate(daysAhead = 4) {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

describe('GBP Pricing Math & UK Postcode Validation', () => {
  let app;

  beforeEach(() => {
    initDb(':memory:');
    runSeed();
    app = createApp();
  });

  afterEach(() => {
    closeDb();
  });

  it('computes exact GBP quotes across house, apartment, office, and deep services with multiple add-ons and 20% VAT', async () => {
    // 1. House: £75 base + 3*£15 bed + 2*£12 bath + ceil(1650/100)*£3.50 (17*350=5950) + eco (£12) + windows (£30)
    // = 7500 + 4500 + 2400 + 5950 + 1200 + 3000 = 24550 pence (£245.50)
    // VAT 20% = 4910, Total = 29460, Duration = 120 + 3*25 + 2*20 + 0 + 40 = 275 mins
    const houseRes = await request(app)
      .post('/api/public/quote')
      .send({
        serviceSlug: 'house',
        bedrooms: 3,
        bathrooms: 2,
        squareFootage: 1650,
        addonSlugs: ['eco-products', 'interior-windows']
      });
    expect(houseRes.status).toBe(200);
    expect(houseRes.body.quote).toMatchObject({
      currency: 'GBP',
      basePricePence: 7500,
      bedroomsPence: 4500,
      bathroomsPence: 2400,
      sqftPence: 5950,
      addonsPence: 4200,
      subtotalPence: 24550,
      vatRatePercent: 20,
      vatPence: 4910,
      totalPricePence: 29460,
      estimatedDurationMins: 275
    });

    // 2. Apartment: £60 base + 2*£14 bed + 1*£10 bath + 0 sqft + ironing (£28)
    // = 6000 + 2800 + 1000 + 2800 = 12600, VAT = 2520, Total = 15120, Duration = 90 + 40 + 15 + 60 = 205 mins
    const aptRes = await request(app)
      .post('/api/public/quote')
      .send({
        serviceSlug: 'apartment',
        bedrooms: 2,
        bathrooms: 1,
        squareFootage: 0,
        addonSlugs: ['ironing-1hr']
      });
    expect(aptRes.status).toBe(200);
    expect(aptRes.body.quote).toMatchObject({
      subtotalPence: 12600,
      vatPence: 2520,
      totalPricePence: 15120,
      estimatedDurationMins: 205
    });

    // 3. Office: £110 base + 0 bed + 2*£18 washrooms + ceil(2410/100)*£5.50 (25*550=13750) + fridge (£25)
    // = 11000 + 3600 + 13750 + 2500 = 30850, VAT = 6170, Total = 37020, Duration = 150 + 40 + 30 = 220 mins
    const officeRes = await request(app)
      .post('/api/public/quote')
      .send({
        serviceSlug: 'office',
        bedrooms: 0,
        bathrooms: 2,
        squareFootage: 2410,
        addonSlugs: ['fridge-interior']
      });
    expect(officeRes.status).toBe(200);
    expect(officeRes.body.quote).toMatchObject({
      sqftPence: 13750,
      subtotalPence: 30850,
      vatPence: 6170,
      totalPricePence: 37020,
      estimatedDurationMins: 220
    });

    // 4. Deep Spring Clean: £145 base + 4*£25 + 3*£20 + oven (£35) + balcony (£32) + fridge (£25)
    // = 14500 + 10000 + 6000 + 9200 = 39700, VAT = 7940, Total = 47640, Duration = 180 + 140 + 75 + 45 + 35 + 30 = 505 mins
    const deepRes = await request(app)
      .post('/api/public/quote')
      .send({
        serviceSlug: 'deep',
        bedrooms: 4,
        bathrooms: 3,
        squareFootage: 0,
        addonSlugs: ['oven-deep-clean', 'balcony-patio', 'fridge-interior']
      });
    expect(deepRes.status).toBe(200);
    expect(deepRes.body.quote).toMatchObject({
      subtotalPence: 39700,
      vatPence: 7940,
      totalPricePence: 47640,
      estimatedDurationMins: 505
    });
  });

  it('rounds odd-penny VAT calculations cleanly to nearest integer penny', async () => {
    // Update house per_100sqft_pence to 333 to produce non-multiple-of-5 subtotal, testing Math.round VAT
    const house = serviceModel.findServiceBySlug('house');
    serviceModel.updateService(house.id, { per_100sqft_pence: 333 });
    serviceModel.upsertSetting('vat_rate_percent', '17.5');

    // 7500 + 1500 + 1200 + 333 = 10533 subtotal; 10533 * 0.175 = 1843.275 -> 1843 VAT
    const res = await request(app).post('/api/public/quote').send({
      serviceSlug: 'house',
      bedrooms: 1,
      bathrooms: 1,
      squareFootage: 100,
      addonSlugs: []
    });
    expect(res.status).toBe(200);
    expect(res.body.quote.subtotalPence).toBe(10533);
    expect(res.body.quote.vatPence).toBe(1843);
    expect(res.body.quote.totalPricePence).toBe(12376);
  });

  it('accepts and normalizes valid UK postcodes while rejecting invalid postcodes with 400', async () => {
    const validCases = [
      ['SW1A 1AA', 'SW1A 1AA'],
      ['sw1x8ht', 'SW1X 8HT'],
      ['E14 5AB', 'E14 5AB'],
      ['EC2N 4AY', 'EC2N 4AY']
    ];

    for (const [input, normalized] of validCases) {
      expect(isValidUkPostcode(input)).toBe(true);
      expect(normalizeUkPostcode(input)).toBe(normalized);

      const res = await request(app).post('/api/public/bookings').send({
        serviceSlug: 'apartment',
        bedrooms: 1,
        bathrooms: 1,
        addressLine1: '10 Downing Street',
        postcode: input,
        scheduledDate: getFutureDate(4),
        scheduledTime: '10:00',
        guestName: 'Postcode Guest',
        guestEmail: 'postcode.guest@example.co.uk',
        guestPhone: '+44 7700 900333',
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvc: '424'
      });

      expect(res.status, `Postcode ${input} should succeed`).toBe(201);
      expect(res.body.booking.postcode).toBe(normalized);
    }

    const invalidCases = ['12345', 'INVALID', 'SW1', ''];
    for (const bad of invalidCases) {
      expect(isValidUkPostcode(bad)).toBe(false);

      const res = await request(app).post('/api/public/bookings').send({
        serviceSlug: 'apartment',
        bedrooms: 1,
        bathrooms: 1,
        addressLine1: '10 Downing Street',
        postcode: bad,
        scheduledDate: getFutureDate(4),
        scheduledTime: '10:00',
        guestName: 'Bad Postcode Guest',
        guestEmail: 'bad.postcode@example.co.uk',
        guestPhone: '+44 7700 900334',
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvc: '424'
      });

      expect(res.status, `Postcode "${bad}" should return 400`).toBe(400);
      expect(res.body.error.code).toBe('INVALID_POSTCODE');
    }

    // Registration also rejects invalid default_postcode
    const regBad = await request(app).post('/api/auth/register').send({
      email: 'badpc@example.co.uk',
      password: 'Password123!',
      full_name: 'Bad Postcode User',
      default_postcode: 'INVALID'
    });
    expect(regBad.status).toBe(400);
    expect(regBad.body.error.code).toBe('INVALID_POSTCODE');
  });
});
