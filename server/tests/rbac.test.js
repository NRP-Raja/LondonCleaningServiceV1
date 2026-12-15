process.env.DB_PATH = ':memory:';

import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, initDb } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { runSeed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import * as bookingModel from '../src/models/bookingModel.js';
import * as userModel from '../src/models/userModel.js';
import {
  clearCapturedTestEmails,
  getCapturedTestEmails
} from '../src/services/emailService.js';

const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

async function loginAs(app, email, password = 'LondonClean2026!') {
  const res = await request(app)
    .post('/api/auth/login')
    .send({ email, password });
  expect(res.status).toBe(200);
  expect(res.body.token).toBeTruthy();
  expect(res.body.user).toBeTruthy();
  expect(res.body.user).not.toHaveProperty('password_hash');
  return res.body;
}

function futureDateStr(daysAhead = 5) {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

describe('RBAC, Ownership & Data Isolation', () => {
  let app;
  let uploadsBefore;

  beforeEach(() => {
    clearCapturedTestEmails();
    uploadsBefore = new Set(fs.readdirSync(env.uploadsDir));
    initDb(':memory:');
    runSeed();
    app = createApp();
  });

  afterEach(() => {
    closeDb();
    const currentUploads = fs.readdirSync(env.uploadsDir);
    for (const file of currentUploads) {
      if (file !== '.gitkeep' && !uploadsBefore.has(file)) {
        fs.unlinkSync(path.join(env.uploadsDir, file));
      }
    }
  });

  it('public POST /api/auth/register ignores privileged roles and always creates an unverified customer without password_hash or session token', async () => {
    const res = await request(app).post('/api/auth/register').send({
      email: 'attacker@example.co.uk',
      password: 'Password123!',
      full_name: 'Role Escalation Attempt',
      role: 'manager',
      default_postcode: 'sw1a1aa'
    });

    expect(res.status).toBe(201);
    expect(res.body.requiresVerification).toBe(true);
    expect(res.body.user.role).toBe('customer');
    expect(res.body.user.is_verified).toBe(0);
    expect(res.body.user.default_postcode).toBe('SW1A 1AA');
    expect(res.body.user).not.toHaveProperty('password_hash');
    expect(res.body.token).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();

    // Verify via 6-digit OTP to obtain customer session token
    const otpEmail = getCapturedTestEmails()
      .filter((e) => e.type === 'email_verify' && e.to === 'attacker@example.co.uk')
      .pop();
    expect(otpEmail).toBeTruthy();
    const otp = otpEmail.text.match(/\b(\d{6})\b/)[1];
    const verifyRes = await request(app)
      .post('/api/auth/verify-email')
      .send({ email: 'attacker@example.co.uk', otp });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.token).toBeTruthy();

    const mgrRes = await request(app)
      .get('/api/manager/overview')
      .set('Authorization', `Bearer ${verifyRes.body.token}`);
    expect(mgrRes.status).toBe(403);

    const cleanerRes = await request(app)
      .get('/api/cleaner/jobs')
      .set('Authorization', `Bearer ${verifyRes.body.token}`);
    expect(cleanerRes.status).toBe(403);

    // Also test role: 'cleaner'
    const res2 = await request(app).post('/api/auth/register').send({
      email: 'attacker2@example.co.uk',
      password: 'Password123!',
      full_name: 'Cleaner Escalation Attempt',
      role: 'cleaner'
    });
    expect(res2.status).toBe(201);
    expect(res2.body.user.role).toBe('customer');
  });

  it('returns 401 for unauthenticated requests to protected customer, cleaner, manager, and notification routes', async () => {
    const endpoints = [
      ['get', '/api/auth/me'],
      ['post', '/api/auth/claim-guest/request-otp'],
      ['post', '/api/auth/claim-guest'],
      ['get', '/api/customer/bookings'],
      ['get', '/api/customer/bookings/1'],
      ['post', '/api/customer/bookings/1/cancel'],
      ['post', '/api/customer/bookings/1/reschedule'],
      ['get', '/api/cleaner/jobs'],
      ['get', '/api/cleaner/jobs/2'],
      ['post', '/api/cleaner/jobs/2/acknowledge'],
      ['patch', '/api/cleaner/jobs/2/status'],
      ['post', '/api/cleaner/jobs/2/reports'],
      ['get', '/api/cleaner/availability'],
      ['put', '/api/cleaner/availability'],
      ['get', '/api/manager/overview'],
      ['get', '/api/manager/bookings'],
      ['get', '/api/manager/cleaners'],
      ['get', '/api/manager/customers'],
      ['get', '/api/manager/financials'],
      ['post', '/api/manager/payments/reconcile'],
      ['get', '/api/manager/reports'],
      ['get', '/api/manager/exports/bookings'],
      ['get', '/api/notifications'],
      ['patch', '/api/notifications/read-all'],
      ['post', '/api/notifications/reminders/run']
    ];

    for (const [method, url] of endpoints) {
      const res = await request(app)[method](url);
      expect(res.status, `${method.toUpperCase()} ${url} should return 401`).toBe(401);
    }
  });

  it('forbids customers from accessing cleaner, manager, and manager-only notification routes (403)', async () => {
    const { token } = await loginAs(app, 'oliver.bennett@example.co.uk');

    const forbidden = [
      ['get', '/api/cleaner/jobs'],
      ['get', '/api/cleaner/jobs/2'],
      ['get', '/api/cleaner/availability'],
      ['put', '/api/cleaner/availability'],
      ['get', '/api/manager/overview'],
      ['get', '/api/manager/bookings'],
      ['get', '/api/manager/cleaners'],
      ['get', '/api/manager/customers'],
      ['get', '/api/manager/financials'],
      ['post', '/api/manager/payments/reconcile'],
      ['get', '/api/manager/exports/bookings?format=csv'],
      ['post', '/api/notifications/reminders/run']
    ];

    for (const [method, url] of forbidden) {
      const res = await request(app)
        [method](url)
        .set('Authorization', `Bearer ${token}`);
      expect(res.status, `${method.toUpperCase()} ${url} should return 403`).toBe(403);
    }
  });

  it('isolates Customer A from viewing, cancelling, or rescheduling Customer B bookings', async () => {
    const oliverAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
    const priyaAuth = await loginAs(app, 'priya.sharma@example.co.uk');

    const priyaBookings = bookingModel.listBookings({
      customerId: priyaAuth.user.id
    });
    const priyaActive = priyaBookings.find((b) => b.status === 'assigned');
    expect(priyaActive).toBeTruthy();

    // Oliver's list only contains Oliver's bookings
    const oliverList = await request(app)
      .get('/api/customer/bookings')
      .set('Authorization', `Bearer ${oliverAuth.token}`);
    expect(oliverList.status).toBe(200);
    for (const b of oliverList.body.bookings) {
      expect(b.customer_id).toBe(oliverAuth.user.id);
    }
    expect(
      oliverList.body.bookings.some((b) => b.id === priyaActive.id)
    ).toBe(false);

    // Oliver cannot view, cancel, or reschedule Priya's booking
    const viewRes = await request(app)
      .get(`/api/customer/bookings/${priyaActive.id}`)
      .set('Authorization', `Bearer ${oliverAuth.token}`);
    expect(viewRes.status).toBe(403);

    const cancelRes = await request(app)
      .post(`/api/customer/bookings/${priyaActive.id}/cancel`)
      .set('Authorization', `Bearer ${oliverAuth.token}`)
      .send({ reason: 'Unauthorized attempt' });
    expect(cancelRes.status).toBe(403);

    const reschedRes = await request(app)
      .post(`/api/customer/bookings/${priyaActive.id}/reschedule`)
      .set('Authorization', `Bearer ${oliverAuth.token}`)
      .send({
        scheduledDate: futureDateStr(8),
        scheduledTime: '11:00'
      });
    expect(reschedRes.status).toBe(403);

    // Non-existent booking returns 404
    const notFoundRes = await request(app)
      .get('/api/customer/bookings/99999')
      .set('Authorization', `Bearer ${oliverAuth.token}`);
    expect(notFoundRes.status).toBe(404);
  });

  it('never exposes cleaner PII, pay rates, password_hash, or internal issue reports in customer views', async () => {
    const jamesAuth = await loginAs(app, 'james.thorne@example.co.uk');
    const priyaAuth = await loginAs(app, 'priya.sharma@example.co.uk');

    // Seeded booking TMC-2026-1003 belongs to James and has an internal 'issue' report
    const jamesList = await request(app)
      .get('/api/customer/bookings')
      .set('Authorization', `Bearer ${jamesAuth.token}`);
    expect(jamesList.status).toBe(200);

    const jamesActive = jamesList.body.bookings.find(
      (b) => b.reference_code === 'TMC-2026-1003'
    );
    expect(jamesActive).toBeTruthy();
    expect(jamesActive.cleaner_name).toBe('Marcus Okafor');
    expect(jamesActive.reports).toEqual([]);
    expect(jamesActive.completion_reports).toEqual([]);

    const jamesDetail = await request(app)
      .get(`/api/customer/bookings/${jamesActive.id}`)
      .set('Authorization', `Bearer ${jamesAuth.token}`);
    expect(jamesDetail.status).toBe(200);

    const detailJson = JSON.stringify(jamesDetail.body);
    expect(detailJson).not.toContain('cleaner_email');
    expect(detailJson).not.toContain('cleaner_phone');
    expect(detailJson).not.toContain('cleaner_hourly_rate_pence');
    expect(detailJson).not.toContain('cleaner_employee_code');
    expect(detailJson).not.toContain('password_hash');
    expect(detailJson).not.toContain('marcus.okafor@thamesmayfair.co.uk');
    expect(detailJson).not.toContain('TMC-CLN-02');
    expect(detailJson).not.toContain('+44 7700 900102');
    expect(detailJson).not.toContain('Pantry coffee station minor water leak');
    expect(detailJson).not.toContain('issue_reported');

    // Also verify completion report IS visible while issue report on the same booking stays hidden
    const priyaBooking = bookingModel.findBookingByReference('TMC-2026-1005');
    expect(priyaBooking).toBeTruthy();
    const priyaDetail = await request(app)
      .get(`/api/customer/bookings/${priyaBooking.id}`)
      .set('Authorization', `Bearer ${priyaAuth.token}`);
    expect(priyaDetail.status).toBe(200);
    expect(priyaDetail.body.booking.reports.length).toBeGreaterThan(0);
    expect(
      priyaDetail.body.booking.reports.every(
        (r) => r.report_type === 'completion'
      )
    ).toBe(true);
    const priyaJson = JSON.stringify(priyaDetail.body);
    expect(priyaJson).not.toContain('cleaner_email');
    expect(priyaJson).not.toContain('cleaner_phone');
    expect(priyaJson).not.toContain('cleaner_hourly_rate_pence');
    expect(priyaJson).not.toContain('cleaner_employee_code');
    expect(priyaJson).not.toContain('sofia.kowalski@thamesmayfair.co.uk');
  });

  it('forbids cleaners from accessing customer/manager routes and isolates cleaners from other jobs & financial/card PII', async () => {
    const ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');
    const marcus = userModel.findByEmail('marcus.okafor@thamesmayfair.co.uk');

    // Cleaner cannot access customer or manager routes
    const custRes = await request(app)
      .get('/api/customer/bookings')
      .set('Authorization', `Bearer ${ameliaAuth.token}`);
    expect(custRes.status).toBe(403);

    const mgrRes = await request(app)
      .get('/api/manager/bookings')
      .set('Authorization', `Bearer ${ameliaAuth.token}`);
    expect(mgrRes.status).toBe(403);

    const remRes = await request(app)
      .post('/api/notifications/reminders/run')
      .set('Authorization', `Bearer ${ameliaAuth.token}`);
    expect(remRes.status).toBe(403);

    // Marcus's job (TMC-2026-1003) and unassigned job (TMC-2026-1001)
    const marcusJob = bookingModel.findBookingByReference('TMC-2026-1003');
    const unassignedJob = bookingModel.findBookingByReference('TMC-2026-1001');
    expect(marcusJob.cleaner_id).toBe(marcus.id);
    expect(unassignedJob.cleaner_id).toBeNull();

    for (const targetJob of [marcusJob, unassignedJob]) {
      const getRes = await request(app)
        .get(`/api/cleaner/jobs/${targetJob.id}`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`);
      expect(getRes.status).toBe(403);

      const ackRes = await request(app)
        .post(`/api/cleaner/jobs/${targetJob.id}/acknowledge`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`);
      expect(ackRes.status).toBe(403);

      const statusRes = await request(app)
        .patch(`/api/cleaner/jobs/${targetJob.id}/status`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .send({ status: 'on_the_way' });
      expect(statusRes.status).toBe(403);

      const uploadRes = await request(app)
        .post(`/api/cleaner/jobs/${targetJob.id}/reports`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .field('reportType', 'issue')
        .field('severity', 'low')
        .field('title', 'Forbidden Upload Test')
        .attach('photo', TINY_PNG_BUFFER, {
          filename: 'forbidden.png',
          contentType: 'image/png'
        });
      expect(uploadRes.status).toBe(403);
    }

    // Verify zero orphan files created in server/uploads/ from rejected uploads
    const filesAfterForbidden = fs.readdirSync(env.uploadsDir);
    expect(
      filesAfterForbidden.filter((f) => f !== '.gitkeep' && !uploadsBefore.has(f)).length
    ).toBe(0);

    // Verify Amelia's own job list exposes zero pricing/card/other-cleaner data
    const jobsRes = await request(app)
      .get('/api/cleaner/jobs')
      .set('Authorization', `Bearer ${ameliaAuth.token}`);
    expect(jobsRes.status).toBe(200);
    expect(jobsRes.body.jobs.length).toBeGreaterThan(0);

    for (const job of jobsRes.body.jobs) {
      expect(job.cleaner_id).toBe(ameliaAuth.user.id);
      expect(job).not.toHaveProperty('subtotal_pence');
      expect(job).not.toHaveProperty('vat_pence');
      expect(job).not.toHaveProperty('total_price_pence');
      expect(job).not.toHaveProperty('card_last4');
      expect(job).not.toHaveProperty('card_brand');
      expect(job).not.toHaveProperty('payment_status');
      expect(job).not.toHaveProperty('password_hash');
      for (const addon of job.addons || []) {
        expect(addon).not.toHaveProperty('price_pence');
      }
      expect(job.addons_json).not.toContain('price_pence');
    }

    const jobsJson = JSON.stringify(jobsRes.body);
    expect(jobsJson).not.toContain('Marcus Okafor');
    expect(jobsJson).not.toContain('Sofia Kowalski');
    expect(jobsJson).not.toContain('password_hash');

    // Completed job should hide customer_phone
    const sofiaAuth = await loginAs(app, 'sofia.kowalski@thamesmayfair.co.uk');
    const sofiaHistory = await request(app)
      .get('/api/cleaner/jobs?bucket=history')
      .set('Authorization', `Bearer ${sofiaAuth.token}`);
    expect(sofiaHistory.status).toBe(200);
    const completedJob = sofiaHistory.body.jobs.find(
      (j) => j.reference_code === 'TMC-2026-1005'
    );
    expect(completedJob).toBeTruthy();
    expect(completedJob.customer_phone).toBeNull();
  });

  it('rejects guest lookup with mismatched email or unknown reference (404) and never leaks password_hash on manager endpoints', async () => {
    const mismatchRes = await request(app)
      .post('/api/public/guest-lookup')
      .send({
        referenceCode: 'TMC-2026-1008',
        email: 'wrong.person@example.co.uk'
      });
    expect(mismatchRes.status).toBe(404);

    const missingRefRes = await request(app)
      .post('/api/public/guest-lookup')
      .send({
        referenceCode: 'TMC-9999-0000',
        email: 'charlotte.hughes@example.co.uk'
      });
    expect(missingRefRes.status).toBe(404);

    const mgrAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
    const [bookingsRes, cleanersRes, customersRes] = await Promise.all([
      request(app)
        .get('/api/manager/bookings?view=all')
        .set('Authorization', `Bearer ${mgrAuth.token}`),
      request(app)
        .get('/api/manager/cleaners')
        .set('Authorization', `Bearer ${mgrAuth.token}`),
      request(app)
        .get('/api/manager/customers')
        .set('Authorization', `Bearer ${mgrAuth.token}`)
    ]);

    expect(bookingsRes.status).toBe(200);
    expect(cleanersRes.status).toBe(200);
    expect(customersRes.status).toBe(200);

    for (const res of [bookingsRes, cleanersRes, customersRes]) {
      expect(JSON.stringify(res.body)).not.toContain('password_hash');
    }
  });

  it('rejects invalid upload MIME types (400), >5MB files (413), and cleans up orphan files on validation errors', async () => {
    const ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');
    const ameliaJob = bookingModel.findBookingByReference('TMC-2026-1002');
    expect(ameliaJob.cleaner_id).toBe(ameliaAuth.user.id);

    // 1. Invalid MIME type (text/plain)
    const badMimeRes = await request(app)
      .post(`/api/cleaner/jobs/${ameliaJob.id}/reports`)
      .set('Authorization', `Bearer ${ameliaAuth.token}`)
      .field('reportType', 'completion')
      .field('title', 'Invalid File Type')
      .attach('photo', Buffer.from('not an image'), {
        filename: 'notes.txt',
        contentType: 'text/plain'
      });
    expect(badMimeRes.status).toBe(400);
    expect(badMimeRes.body.error.code).toBe('INVALID_FILE_TYPE');

    // 2. Oversized upload (> 5MB)
    const oversizeBuf = Buffer.alloc(5 * 1024 * 1024 + 128, 0x41);
    const tooLargeRes = await request(app)
      .post(`/api/cleaner/jobs/${ameliaJob.id}/reports`)
      .set('Authorization', `Bearer ${ameliaAuth.token}`)
      .field('reportType', 'completion')
      .field('title', 'Too Large Image')
      .attach('photo', oversizeBuf, {
        filename: 'huge.png',
        contentType: 'image/png'
      });
    expect(tooLargeRes.status).toBe(413);
    expect(tooLargeRes.body.error.code).toBe('LIMIT_FILE_SIZE');

    // 3. Valid PNG but missing required title -> controller cleans up multer file
    const missingTitleRes = await request(app)
      .post(`/api/cleaner/jobs/${ameliaJob.id}/reports`)
      .set('Authorization', `Bearer ${ameliaAuth.token}`)
      .field('reportType', 'completion')
      .field('title', '   ')
      .attach('photo', TINY_PNG_BUFFER, {
        filename: 'valid.png',
        contentType: 'image/png'
      });
    expect(missingTitleRes.status).toBe(400);

    const remainingUploads = fs
      .readdirSync(env.uploadsDir)
      .filter((f) => f !== '.gitkeep' && !uploadsBefore.has(f));
    expect(remainingUploads).toEqual([]);
  });

  it('forbids a cleaner account from accessing managerRoutes endpoints (including reconcile) and POST /api/notifications/reminders/run (403)', async () => {
    const ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');
    const rescheduleDate = futureDateStr(9);

    // Exhaustive matrix covering managerRoutes endpoints + POST /api/notifications/reminders/run
    const forbiddenManagerEndpoints = [
      ['get', '/api/manager/overview'],
      ['get', '/api/manager/bookings'],
      ['get', '/api/manager/bookings/1'],
      ['patch', '/api/manager/bookings/1/assign', { cleaner_id: ameliaAuth.user.id }],
      ['post', '/api/manager/bookings/1/cancel', { reason: 'Cleaner unauthorised cancel' }],
      [
        'post',
        '/api/manager/bookings/1/reschedule',
        { scheduled_date: rescheduleDate, scheduled_time: '11:00' }
      ],
      ['get', '/api/manager/customers'],
      [
        'post',
        '/api/manager/customers',
        { email: 'unauth.cust@example.co.uk', full_name: 'Unauth Customer' }
      ],
      ['patch', '/api/manager/customers/5', { full_name: 'Unauth Rename' }],
      ['get', '/api/manager/cleaners'],
      [
        'post',
        '/api/manager/cleaners',
        { email: 'unauth.cln@example.co.uk', full_name: 'Unauth Cleaner' }
      ],
      ['patch', '/api/manager/cleaners/2', { hourly_rate_pence: 99999 }],
      ['put', '/api/manager/cleaners/2/availability', { slots: [] }],
      ['get', '/api/manager/services'],
      ['patch', '/api/manager/services/1', { base_price_pence: 100 }],
      ['patch', '/api/manager/addons/1', { price_pence: 100 }],
      ['get', '/api/manager/settings'],
      ['put', '/api/manager/settings', { vat_rate_percent: 0 }],
      ['get', '/api/manager/financials'],
      ['post', '/api/manager/payments/reconcile', {}],
      ['post', '/api/manager/payments/1/refund', { amount_pence: 100 }],
      ['get', '/api/manager/reports'],
      ['patch', '/api/manager/reports/1', { status: 'resolved' }],
      ['get', '/api/manager/exports/bookings?format=csv'],
      ['get', '/api/manager/exports/financials?format=xlsx'],
      ['post', '/api/notifications/reminders/run', {}]
    ];

    expect(forbiddenManagerEndpoints).toHaveLength(26);

    for (const [method, url, body] of forbiddenManagerEndpoints) {
      let req = request(app)
        [method](url)
        .set('Authorization', `Bearer ${ameliaAuth.token}`);
      if (body !== undefined) {
        req = req.send(body);
      }
      const res = await req;
      expect(
        res.status,
        `Cleaner ${method.toUpperCase()} ${url} must return 403`
      ).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
  });

  it('isolates PATCH /api/notifications/:id/read across users (Customer A cannot mark Customer B notification read)', async () => {
    const oliverAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
    const priyaAuth = await loginAs(app, 'priya.sharma@example.co.uk');

    const oliverNotifsRes = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${oliverAuth.token}`);
    expect(oliverNotifsRes.status).toBe(200);
    const oliverUnread = oliverNotifsRes.body.notifications.find(
      (n) => !n.is_read
    );
    expect(oliverUnread).toBeTruthy();

    const priyaNotifsRes = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${priyaAuth.token}`);
    expect(priyaNotifsRes.status).toBe(200);
    const priyaNotif = priyaNotifsRes.body.notifications[0];
    expect(priyaNotif).toBeTruthy();

    // Priya cannot mark Oliver's notification read
    const crossReadRes1 = await request(app)
      .patch(`/api/notifications/${oliverUnread.id}/read`)
      .set('Authorization', `Bearer ${priyaAuth.token}`);
    expect(crossReadRes1.status).toBe(403);
    expect(crossReadRes1.body.error.code).toBe('FORBIDDEN');

    // Oliver's notification must remain unread
    const oliverCheckRes = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${oliverAuth.token}`);
    expect(oliverCheckRes.status).toBe(200);
    const stillUnread = oliverCheckRes.body.notifications.find(
      (n) => n.id === oliverUnread.id
    );
    expect(Boolean(stillUnread.is_read)).toBe(false);

    // Oliver cannot mark Priya's notification read
    const crossReadRes2 = await request(app)
      .patch(`/api/notifications/${priyaNotif.id}/read`)
      .set('Authorization', `Bearer ${oliverAuth.token}`);
    expect(crossReadRes2.status).toBe(403);
    expect(crossReadRes2.body.error.code).toBe('FORBIDDEN');

    // Oliver can mark his own notification read
    const ownReadRes = await request(app)
      .patch(`/api/notifications/${oliverUnread.id}/read`)
      .set('Authorization', `Bearer ${oliverAuth.token}`);
    expect(ownReadRes.status).toBe(200);
    expect(Boolean(ownReadRes.body.notification.is_read)).toBe(true);
  });
});
