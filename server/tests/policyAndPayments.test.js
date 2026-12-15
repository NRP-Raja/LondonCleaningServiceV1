process.env.DB_PATH = ':memory:';

import request from 'supertest';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, initDb, queryGet } from '../src/config/db.js';
import { runSeed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import * as paymentModel from '../src/models/paymentModel.js';
import {
  clearCapturedTestEmails,
  getCapturedTestEmails
} from '../src/services/emailService.js';

async function loginAs(app, email, password = 'LondonClean2026!') {
  const res = await request(app)
    .post('/api/auth/login')
    .send({ email, password });
  expect(res.status).toBe(200);
  return res.body;
}

function dateTimeHoursAhead(hoursAhead) {
  const d = new Date(Date.now() + hoursAhead * 60 * 60 * 1000);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return {
    scheduledDate: `${yyyy}-${mm}-${dd}`,
    scheduledTime: `${hh}:${min}`
  };
}

function binaryParser(res, callback) {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
}

async function loadExcelWorkbook(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  return workbook;
}

function sheetToObjects(worksheet) {
  const headers = [];
  const rows = [];
  worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    const values = row.values.slice(1);
    if (rowNumber === 1) {
      values.forEach((h) => headers.push(String(h ?? '')));
      return;
    }
    const obj = {};
    headers.forEach((header, idx) => {
      obj[header] = values[idx] !== undefined ? values[idx] : '';
    });
    rows.push(obj);
  });
  return { headers, rows };
}

describe('Policies, Payments, Refunds, Guest Claiming & Exports', () => {
  let app;

  beforeEach(() => {
    clearCapturedTestEmails();
    initDb(':memory:');
    runSeed();
    app = createApp();
  });

  afterEach(() => {
    clearCapturedTestEmails();
    closeDb();
  });

  it('rejects declined test card 4000000000000002 with 402 and rolls back booking & payment atomically', async () => {
    const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
    const beforeBookings = queryGet('SELECT COUNT(*) AS count FROM bookings').count;
    const beforePayments = queryGet('SELECT COUNT(*) AS count FROM payments').count;
    const beforeEvents = queryGet('SELECT COUNT(*) AS count FROM booking_events').count;
    const beforeNotifs = queryGet('SELECT COUNT(*) AS count FROM notifications').count;

    const slot = dateTimeHoursAhead(48);
    const res = await request(app)
      .post('/api/public/bookings')
      .set('Authorization', `Bearer ${customerAuth.token}`)
      .send({
        serviceSlug: 'house',
        bedrooms: 2,
        bathrooms: 1,
        addressLine1: '10 Belgrave Place',
        postcode: 'SW1X 8AL',
        scheduledDate: slot.scheduledDate,
        scheduledTime: slot.scheduledTime,
        cardNumber: '4000000000000002',
        expiryMonth: 12,
        expiryYear: 2028,
        cvc: '424'
      });

    expect(res.status).toBe(402);
    expect(res.body.error.code).toBe('CARD_DECLINED');

    expect(queryGet('SELECT COUNT(*) AS count FROM bookings').count).toBe(
      beforeBookings
    );
    expect(queryGet('SELECT COUNT(*) AS count FROM payments').count).toBe(
      beforePayments
    );
    expect(queryGet('SELECT COUNT(*) AS count FROM booking_events').count).toBe(
      beforeEvents
    );
    expect(queryGet('SELECT COUNT(*) AS count FROM notifications').count).toBe(
      beforeNotifs
    );
  });

  it('enforces tiered cancellation refund policy (>=24h 100%, 12-24h 50%, <12h 0% non-refundable)', async () => {
    const customerAuth = await loginAs(app, 'priya.sharma@example.co.uk');

    async function bookHoursAhead(hours) {
      const slot = dateTimeHoursAhead(hours);
      const res = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send({
          serviceSlug: 'apartment',
          bedrooms: 2,
          bathrooms: 1,
          addressLine1: '22 Marylebone High Street',
          postcode: 'W1U 4PR',
          scheduledDate: slot.scheduledDate,
          scheduledTime: slot.scheduledTime,
          cardNumber: '4242424242424242',
          expiryMonth: 12,
          expiryYear: 2028,
          cvc: '424'
        });
      expect(res.status).toBe(201);
      return res.body.booking;
    }

    // 1. >= 24h ahead -> 100% refund
    const bFull = await bookHoursAhead(36);
    const cancelFull = await request(app)
      .post(`/api/customer/bookings/${bFull.id}/cancel`)
      .set('Authorization', `Bearer ${customerAuth.token}`)
      .send({ reason: 'Change of travel plans' });
    expect(cancelFull.status).toBe(200);
    expect(cancelFull.body.booking.status).toBe('cancelled');
    expect(cancelFull.body.booking.payment_status).toBe('refunded');
    expect(cancelFull.body.booking.refunded_amount_pence).toBe(
      bFull.total_price_pence
    );
    expect(cancelFull.body.refund.refundPercent).toBe(100);

    // 2. 12-24h ahead -> 50% partial refund
    const bHalf = await bookHoursAhead(18);
    const cancelHalf = await request(app)
      .post(`/api/customer/bookings/${bHalf.id}/cancel`)
      .set('Authorization', `Bearer ${customerAuth.token}`)
      .send({ reason: 'Late adjustment' });
    expect(cancelHalf.status).toBe(200);
    expect(cancelHalf.body.booking.status).toBe('cancelled');
    expect(cancelHalf.body.booking.payment_status).toBe('partially_refunded');
    const expectedHalf = Math.round(bHalf.total_price_pence * 0.5);
    expect(cancelHalf.body.booking.refunded_amount_pence).toBe(expectedHalf);
    expect(cancelHalf.body.refund.refundPercent).toBe(50);

    // 3. < 12h ahead -> 0% non-refundable
    const bNone = await bookHoursAhead(6);
    const cancelNone = await request(app)
      .post(`/api/customer/bookings/${bNone.id}/cancel`)
      .set('Authorization', `Bearer ${customerAuth.token}`)
      .send({ reason: 'Same-day cancellation' });
    expect(cancelNone.status).toBe(200);
    expect(cancelNone.body.booking.status).toBe('cancelled');
    expect(cancelNone.body.booking.refunded_amount_pence).toBe(0);
    expect(cancelNone.body.refund).toBeNull();
    const paymentRow = paymentModel.findPaymentByBookingId(bNone.id);
    expect(paymentRow.status).toBe('succeeded');
    expect(paymentRow.refunded_amount_pence).toBe(0);
  });

  it('blocks customer reschedule <12h (400), allows customer reschedule >=12h, and allows manager override <12h', async () => {
    const customerAuth = await loginAs(app, 'james.thorne@example.co.uk');
    const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');

    const nearSlot = dateTimeHoursAhead(6);
    const nearCreate = await request(app)
      .post('/api/public/bookings')
      .set('Authorization', `Bearer ${customerAuth.token}`)
      .send({
        serviceSlug: 'office',
        bedrooms: 0,
        bathrooms: 1,
        squareFootage: 800,
        addressLine1: 'One Canada Square',
        postcode: 'E14 5AB',
        scheduledDate: nearSlot.scheduledDate,
        scheduledTime: nearSlot.scheduledTime,
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvc: '424'
      });
    expect(nearCreate.status).toBe(201);
    const nearBooking = nearCreate.body.booking;

    const newTarget = dateTimeHoursAhead(72);

    // Customer blocked < 12h
    const blockedRes = await request(app)
      .post(`/api/customer/bookings/${nearBooking.id}/reschedule`)
      .set('Authorization', `Bearer ${customerAuth.token}`)
      .send({
        scheduledDate: newTarget.scheduledDate,
        scheduledTime: '11:00',
        reason: 'Too late for self-service'
      });
    expect(blockedRes.status).toBe(400);
    expect(blockedRes.body.error.code).toBe('POLICY_BLOCKED');

    // Manager override succeeds < 12h
    const mgrOverrideRes = await request(app)
      .post(`/api/manager/bookings/${nearBooking.id}/reschedule`)
      .set('Authorization', `Bearer ${managerAuth.token}`)
      .send({
        scheduled_date: newTarget.scheduledDate,
        scheduled_time: '11:00',
        reason: 'VIP concierge exception'
      });
    expect(mgrOverrideRes.status).toBe(200);
    expect(mgrOverrideRes.body.booking.status).toBe('rescheduled');
    expect(mgrOverrideRes.body.booking.scheduled_date).toBe(
      newTarget.scheduledDate
    );
    expect(mgrOverrideRes.body.booking.scheduled_time).toBe('11:00');

    // Customer reschedule >= 12h succeeds
    const farSlot = dateTimeHoursAhead(36);
    const farCreate = await request(app)
      .post('/api/public/bookings')
      .set('Authorization', `Bearer ${customerAuth.token}`)
      .send({
        serviceSlug: 'apartment',
        bedrooms: 1,
        bathrooms: 1,
        addressLine1: '20 Bank Street',
        postcode: 'E14 5JP',
        scheduledDate: farSlot.scheduledDate,
        scheduledTime: farSlot.scheduledTime,
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvc: '424'
      });
    expect(farCreate.status).toBe(201);

    const movedSlot = dateTimeHoursAhead(96);
    const custResched = await request(app)
      .post(`/api/customer/bookings/${farCreate.body.booking.id}/reschedule`)
      .set('Authorization', `Bearer ${customerAuth.token}`)
      .send({
        scheduledDate: movedSlot.scheduledDate,
        scheduledTime: '14:00',
        reason: 'Prefer afternoon'
      });
    expect(custResched.status).toBe(200);
    expect(custResched.body.booking.status).toBe('rescheduled');
    expect(custResched.body.booking.scheduled_date).toBe(movedSlot.scheduledDate);
    expect(custResched.body.booking.scheduled_time).toBe('14:00');
  });

  it('supports guest booking -> guest-lookup -> register -> claim-guest into customer dashboard', async () => {
    const slot = dateTimeHoursAhead(60);
    const guestEmail = 'sophie.kensington@example.co.uk';

    // 1. Guest booking creation
    const guestRes = await request(app).post('/api/public/bookings').send({
      serviceSlug: 'deep',
      bedrooms: 2,
      bathrooms: 2,
      addressLine1: '18 Palace Gate, Kensington',
      postcode: 'W8 5LS',
      scheduledDate: slot.scheduledDate,
      scheduledTime: '10:30',
      guestName: 'Sophie Kensington',
      guestEmail,
      guestPhone: '+44 7700 900777',
      cardNumber: '4242424242424242',
      expiryMonth: 12,
      expiryYear: 2028,
      cvc: '424'
    });
    expect(guestRes.status).toBe(201);
    const guestBooking = guestRes.body.booking;
    expect(guestBooking.is_guest).toBe(true);
    expect(guestBooking.customer_id).toBeNull();

    // 2. Guest lookup
    const lookupRes = await request(app)
      .post('/api/public/guest-lookup')
      .send({
        referenceCode: guestBooking.reference_code,
        email: guestEmail
      });
    expect(lookupRes.status).toBe(200);
    expect(lookupRes.body.booking.reference_code).toBe(
      guestBooking.reference_code
    );

    // 3. Register customer account & verify via 6-digit email OTP
    const regRes = await request(app).post('/api/auth/register').send({
      email: guestEmail,
      password: 'Password123!',
      full_name: 'Sophie Kensington',
      phone: '+44 7700 900777',
      default_postcode: 'W8 5LS'
    });
    expect(regRes.status).toBe(201);
    expect(regRes.body.requiresVerification).toBe(true);
    const verifyEmailRecord = getCapturedTestEmails()
      .filter((e) => e.type === 'email_verify' && e.to === guestEmail)
      .pop();
    expect(verifyEmailRecord).toBeTruthy();
    const verifyOtp = verifyEmailRecord.text.match(/\b(\d{6})\b/)[1];
    const verifyRes = await request(app)
      .post('/api/auth/verify-email')
      .send({ email: guestEmail, otp: verifyOtp });
    expect(verifyRes.status).toBe(200);
    const customerToken = verifyRes.body.token;
    const customerId = verifyRes.body.user.id;

    // 4. Claim guest booking (enforced 2-step guest_claim_otp flow)
    const otpRequestRes = await request(app)
      .post('/api/auth/claim-guest/request-otp')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        reference_code: guestBooking.reference_code,
        email: guestEmail
      });
    expect(otpRequestRes.status).toBe(200);

    const claimOtpEmail = getCapturedTestEmails()
      .filter((e) => e.type === 'guest_claim_otp' && e.to === guestEmail)
      .pop();
    expect(claimOtpEmail).toBeTruthy();
    const otpMatch = claimOtpEmail.text.match(/\b(\d{6})\b/);
    expect(otpMatch).toBeTruthy();

    const claimRes = await request(app)
      .post('/api/auth/claim-guest')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        reference_code: guestBooking.reference_code,
        email: guestEmail,
        otp: otpMatch[1]
      });
    expect(claimRes.status).toBe(200);
    expect(claimRes.body.claimedCount).toBe(1);
    expect(claimRes.body.bookings[0].customer_id).toBe(customerId);
    expect(claimRes.body.bookings[0].is_guest).toBe(false);

    // 5. Appears in /api/customer/bookings
    const listRes = await request(app)
      .get('/api/customer/bookings')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(listRes.status).toBe(200);
    expect(
      listRes.body.bookings.some(
        (b) =>
          b.reference_code === guestBooking.reference_code &&
          b.customer_id === customerId &&
          b.is_guest === false
      )
    ).toBe(true);
  });

  it('exports valid parseable CSV and .xlsx files for bookings and financials', async () => {
    const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');

    // Bookings CSV
    const bookingsCsvRes = await request(app)
      .get('/api/manager/exports/bookings?format=csv')
      .set('Authorization', `Bearer ${managerAuth.token}`);
    expect(bookingsCsvRes.status).toBe(200);
    expect(bookingsCsvRes.headers['content-type']).toContain('text/csv');
    expect(bookingsCsvRes.headers['content-disposition']).toContain('.csv');
    expect(bookingsCsvRes.text).toContain('Reference,Date,Time,Status');
    expect(bookingsCsvRes.text).toContain('TMC-2026-1001');

    // Bookings XLSX
    const bookingsXlsxRes = await request(app)
      .get('/api/manager/exports/bookings?format=xlsx')
      .set('Authorization', `Bearer ${managerAuth.token}`)
      .buffer(true)
      .parse(binaryParser);
    expect(bookingsXlsxRes.status).toBe(200);
    expect(bookingsXlsxRes.headers['content-type']).toContain(
      'spreadsheetml.sheet'
    );
    expect(bookingsXlsxRes.headers['content-disposition']).toContain('.xlsx');
    const bookingsWb = await loadExcelWorkbook(bookingsXlsxRes.body);
    const bookingsSheetNames = bookingsWb.worksheets.map((ws) => ws.name);
    expect(bookingsSheetNames).toContain('Bookings');
    const { headers: bookingsHeaders, rows: bookingsRows } = sheetToObjects(
      bookingsWb.getWorksheet('Bookings')
    );
    expect(bookingsHeaders).toEqual([
      'Reference',
      'Date',
      'Time',
      'Status',
      'Service',
      'Customer',
      'Email',
      'Postcode',
      'Address',
      'Cleaner',
      'Subtotal (£)',
      'VAT (£)',
      'Total (£)',
      'Payment Status',
      'Refunded (£)'
    ]);
    expect(bookingsRows.length).toBeGreaterThanOrEqual(8);
    const seededBookingRow = bookingsRows.find(
      (r) => r.Reference === 'TMC-2026-1001'
    );
    expect(seededBookingRow).toBeTruthy();
    expect(typeof seededBookingRow['Subtotal (£)']).toBe('number');
    expect(typeof seededBookingRow['VAT (£)']).toBe('number');
    expect(typeof seededBookingRow['Total (£)']).toBe('number');
    expect(typeof seededBookingRow['Refunded (£)']).toBe('number');
    expect(seededBookingRow['Total (£)']).toBeGreaterThan(0);

    // Financials CSV
    const finCsvRes = await request(app)
      .get('/api/manager/exports/financials?format=csv')
      .set('Authorization', `Bearer ${managerAuth.token}`);
    expect(finCsvRes.status).toBe(200);
    expect(finCsvRes.headers['content-type']).toContain('text/csv');
    expect(finCsvRes.text).toContain('Payment ID,Booking Ref,Customer');
    expect(finCsvRes.text).toContain('TMC-2026-1001');

    // Financials XLSX
    const finXlsxRes = await request(app)
      .get('/api/manager/exports/financials?format=xlsx')
      .set('Authorization', `Bearer ${managerAuth.token}`)
      .buffer(true)
      .parse(binaryParser);
    expect(finXlsxRes.status).toBe(200);
    expect(finXlsxRes.headers['content-type']).toContain(
      'spreadsheetml.sheet'
    );
    const finWb = await loadExcelWorkbook(finXlsxRes.body);
    const finSheetNames = finWb.worksheets.map((ws) => ws.name);
    expect(finSheetNames).toContain('Financials');
    expect(finSheetNames).toContain('Summary');
    const { headers: finHeaders, rows: finRows } = sheetToObjects(
      finWb.getWorksheet('Financials')
    );
    expect(finHeaders).toEqual([
      'Payment ID',
      'Booking Ref',
      'Customer',
      'Service',
      'Amount (£)',
      'Refunded (£)',
      'Net (£)',
      'Currency',
      'Status',
      'Card',
      'Refund Reason',
      'Created At'
    ]);
    expect(finRows.length).toBeGreaterThanOrEqual(8);
    const seededFinRow = finRows.find(
      (r) => r['Booking Ref'] === 'TMC-2026-1001'
    );
    expect(seededFinRow).toBeTruthy();
    expect(typeof seededFinRow['Amount (£)']).toBe('number');
    expect(typeof seededFinRow['Refunded (£)']).toBe('number');
    expect(typeof seededFinRow['Net (£)']).toBe('number');
    expect(seededFinRow['Amount (£)']).toBeGreaterThan(0);

    const { headers: summaryHeaders, rows: summaryRows } = sheetToObjects(
      finWb.getWorksheet('Summary')
    );
    expect(summaryHeaders).toEqual(['Metric', 'Value']);
    const grossRow = summaryRows.find(
      (r) => r.Metric === 'Gross Revenue (£)'
    );
    const refundedRow = summaryRows.find(
      (r) => r.Metric === 'Total Refunded (£)'
    );
    const netRow = summaryRows.find((r) => r.Metric === 'Net Revenue (£)');
    expect(grossRow).toBeTruthy();
    expect(refundedRow).toBeTruthy();
    expect(netRow).toBeTruthy();
    expect(typeof grossRow.Value).toBe('number');
    expect(typeof refundedRow.Value).toBe('number');
    expect(typeof netRow.Value).toBe('number');
    expect(netRow.Value).toBeCloseTo(grossRow.Value - refundedRow.Value, 2);
  });

  it('treats manager-submitted public booking as guest booking and supports manual partial refund', async () => {
    const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
    const slot = dateTimeHoursAhead(48);

    const createRes = await request(app)
      .post('/api/public/bookings')
      .set('Authorization', `Bearer ${managerAuth.token}`)
      .send({
        serviceSlug: 'house',
        bedrooms: 2,
        bathrooms: 1,
        addressLine1: '9 Grosvenor Square',
        postcode: 'W1K 4HP',
        scheduledDate: slot.scheduledDate,
        scheduledTime: '11:00',
        guestName: 'Arthur Pendelton',
        guestEmail: 'arthur.pendelton@example.co.uk',
        guestPhone: '+44 7700 900888',
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvc: '424'
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.booking.is_guest).toBe(true);
    expect(createRes.body.booking.customer_id).toBeNull();
    expect(createRes.body.booking.guest_email).toBe(
      'arthur.pendelton@example.co.uk'
    );

    const paymentId = createRes.body.payment.id;
    const refundRes = await request(app)
      .post(`/api/manager/payments/${paymentId}/refund`)
      .set('Authorization', `Bearer ${managerAuth.token}`)
      .send({
        amount_pence: 2500,
        reason: 'Courtesy goodwill partial refund'
      });

    expect(refundRes.status).toBe(200);
    expect(refundRes.body.payment.status).toBe('partially_refunded');
    expect(refundRes.body.payment.refunded_amount_pence).toBe(2500);
    expect(refundRes.body.refund.refundIncrementPence).toBe(2500);
  });
});
