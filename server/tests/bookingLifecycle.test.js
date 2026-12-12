process.env.DB_PATH = ':memory:';

import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, initDb } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { runSeed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import * as userModel from '../src/models/userModel.js';
import {
  formatLondonDate,
  formatLondonTime,
  parseLondonDateTime
} from '../src/utils/londonTime.js';

const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

async function loginAs(app, email, password = 'LondonClean2026!') {
  const res = await request(app)
    .post('/api/auth/login')
    .send({ email, password });
  expect(res.status).toBe(200);
  return res.body;
}

function getNextWorkingDayStr(minDaysAhead = 7) {
  const d = new Date();
  d.setDate(d.getDate() + minDaysAhead);
  // Cleaners work Mon (1) - Sat (6); skip Sunday (0)
  if (d.getDay() === 0) {
    d.setDate(d.getDate() + 1);
  }
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function getLocalDateTimeHoursAhead(hoursAhead = 8) {
  const d = new Date(Date.now() + hoursAhead * 60 * 60 * 1000);
  return {
    scheduledDate: formatLondonDate(d),
    scheduledTime: formatLondonTime(d)
  };
}

describe('End-to-End Connected Booking Lifecycle', () => {
  let app;
  const createdUploadFiles = [];

  beforeEach(() => {
    initDb(':memory:');
    runSeed();
    app = createApp();
  });

  afterEach(() => {
    vi.useRealTimers();
    closeDb();
    while (createdUploadFiles.length > 0) {
      const filePath = createdUploadFiles.pop();
      try {
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  it('completes full lifecycle: quote -> customer booking -> notifications -> manager assign -> cleaner workflow + photo/issue reports -> completion -> 24h reminders', async () => {
    let customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
    let managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
    let cleanerAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');

    const initialCleanerProfile = userModel.findCleanerWithProfile(
      cleanerAuth.user.id
    );
    const initialCompletedCount = initialCleanerProfile.completed_jobs_count;
    expect(initialCleanerProfile.employment_status).toBe('available');

    // 1. Live GBP Quote
    const quotePayload = {
      serviceSlug: 'house',
      bedrooms: 3,
      bathrooms: 2,
      squareFootage: 1400,
      addonSlugs: ['oven-deep-clean', 'eco-products']
    };
    const quoteRes = await request(app)
      .post('/api/public/quote')
      .send(quotePayload);
    expect(quoteRes.status).toBe(200);
    // House: 7500 + 3*1500 + 2*1200 + 14*350 + (3500 + 1200) = 7500+4500+2400+4900+4700 = 24000
    // VAT 20% = 4800, Total = 28800
    expect(quoteRes.body.quote.subtotalPence).toBe(24000);
    expect(quoteRes.body.quote.vatPence).toBe(4800);
    expect(quoteRes.body.quote.totalPricePence).toBe(28800);

    // 2. Customer creates & pays for booking
    const appointmentDate = getNextWorkingDayStr(8);
    const createRes = await request(app)
      .post('/api/public/bookings')
      .set('Authorization', `Bearer ${customerAuth.token}`)
      .send({
        ...quotePayload,
        addressLine1: '19 Mount Street, Mayfair',
        addressLine2: 'Residence 2',
        city: 'London',
        postcode: 'w1k2rn',
        scheduledDate: appointmentDate,
        scheduledTime: '10:00',
        cleaningInstructions: 'Please collect key from porter.',
        cardNumber: '4242 4242 4242 4242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvc: '424'
      });

    expect(createRes.status).toBe(201);
    const createdBooking = createRes.body.booking;
    expect(createdBooking.status).toBe('confirmed');
    expect(createdBooking.postcode).toBe('W1K 2RN');
    expect(createdBooking.total_price_pence).toBe(28800);
    expect(createdBooking.payment_status).toBe('succeeded');
    expect(createRes.body.payment.status).toBe('succeeded');

    // Customer confirmation notification
    const custNotifs1 = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${customerAuth.token}`);
    expect(custNotifs1.status).toBe(200);
    expect(
      custNotifs1.body.notifications.some(
        (n) =>
          n.booking_id === createdBooking.id &&
          n.type === 'booking_confirmed' &&
          n.message.includes('£288.00')
      )
    ).toBe(true);

    // 3. Manager sees alert & booking, then assigns Amelia Clark
    const mgrNotifs1 = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${managerAuth.token}`);
    expect(mgrNotifs1.status).toBe(200);
    expect(
      mgrNotifs1.body.notifications.some(
        (n) =>
          n.booking_id === createdBooking.id &&
          n.type === 'new_booking_alert' &&
          n.reference_code === createdBooking.reference_code
      )
    ).toBe(true);

    const mgrBookingsRes = await request(app)
      .get('/api/manager/bookings?view=all')
      .set('Authorization', `Bearer ${managerAuth.token}`);
    expect(mgrBookingsRes.status).toBe(200);
    expect(
      mgrBookingsRes.body.bookings.some((b) => b.id === createdBooking.id)
    ).toBe(true);

    const assignRes = await request(app)
      .patch(`/api/manager/bookings/${createdBooking.id}/assign`)
      .set('Authorization', `Bearer ${managerAuth.token}`)
      .send({ cleaner_id: cleanerAuth.user.id });
    expect(assignRes.status).toBe(200);
    expect(assignRes.body.booking.status).toBe('assigned');
    expect(assignRes.body.booking.cleaner_id).toBe(cleanerAuth.user.id);
    expect(assignRes.body.booking.cleaner_acknowledged).toBe(false);

    // Customer notification mentions cleaner name ONLY, zero cleaner email/phone/code
    const custNotifs2 = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${customerAuth.token}`);
    const assignedCustomerNotif = custNotifs2.body.notifications.find(
      (n) =>
        n.booking_id === createdBooking.id && n.type === 'cleaner_assigned'
    );
    expect(assignedCustomerNotif).toBeTruthy();
    expect(assignedCustomerNotif.message).toContain('Amelia Clark');
    expect(assignedCustomerNotif.message).not.toContain(
      'amelia.clark@thamesmayfair.co.uk'
    );
    expect(assignedCustomerNotif.message).not.toContain('+44 7700 900101');
    expect(assignedCustomerNotif.message).not.toContain('TMC-CLN-01');

    // Cleaner receives job_assigned notification
    const cleanerNotifs = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${cleanerAuth.token}`);
    expect(
      cleanerNotifs.body.notifications.some(
        (n) => n.booking_id === createdBooking.id && n.type === 'job_assigned'
      )
    ).toBe(true);

    // 4. Cleaner sees job, acknowledges, advances status, uploads photo & issue report, completes
    const cleanerJobsRes = await request(app)
      .get('/api/cleaner/jobs')
      .set('Authorization', `Bearer ${cleanerAuth.token}`);
    expect(cleanerJobsRes.status).toBe(200);
    expect(
      cleanerJobsRes.body.jobs.some((j) => j.id === createdBooking.id)
    ).toBe(true);

    const ackRes = await request(app)
      .post(`/api/cleaner/jobs/${createdBooking.id}/acknowledge`)
      .set('Authorization', `Bearer ${cleanerAuth.token}`);
    expect(ackRes.status).toBe(200);
    expect(ackRes.body.job.cleaner_acknowledged).toBe(true);

    const mgrNotifs2 = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${managerAuth.token}`);
    expect(
      mgrNotifs2.body.notifications.some(
        (n) =>
          n.booking_id === createdBooking.id && n.type === 'job_acknowledged'
      )
    ).toBe(true);

    // Attempting on_the_way 8 days early must be rejected by real scheduled-time enforcement
    const earlyOnWayRes = await request(app)
      .patch(`/api/cleaner/jobs/${createdBooking.id}/status`)
      .set('Authorization', `Bearer ${cleanerAuth.token}`)
      .send({ status: 'on_the_way' });
    expect(earlyOnWayRes.status).toBe(400);
    expect(earlyOnWayRes.body.error.code).toBe('SCHEDULE_WINDOW_BLOCKED');

    // Advance simulated clock to 30 minutes before the Europe/London scheduled start
    const scheduledAt = parseLondonDateTime(appointmentDate, '10:00');
    vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['Date'] });
    vi.setSystemTime(new Date(scheduledAt.getTime() - 30 * 60 * 1000));

    // Re-issue auth tokens at the simulated appointment date (since 8 days > 7d JWT TTL)
    customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
    managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
    cleanerAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');

    const onWayRes = await request(app)
      .patch(`/api/cleaner/jobs/${createdBooking.id}/status`)
      .set('Authorization', `Bearer ${cleanerAuth.token}`)
      .send({ status: 'on_the_way' });
    expect(onWayRes.status).toBe(200);
    expect(onWayRes.body.job.status).toBe('on_the_way');

    // Advance simulated clock to the exact Europe/London scheduled start time
    vi.setSystemTime(scheduledAt);

    const inProgRes = await request(app)
      .patch(`/api/cleaner/jobs/${createdBooking.id}/status`)
      .set('Authorization', `Bearer ${cleanerAuth.token}`)
      .send({ status: 'in_progress' });
    expect(inProgRes.status).toBe(200);
    expect(inProgRes.body.job.status).toBe('in_progress');

    const profileDuringJob = userModel.findCleanerWithProfile(
      cleanerAuth.user.id
    );
    expect(profileDuringJob.employment_status).toBe('on_job');

    // Upload completion PNG report
    const completionUploadRes = await request(app)
      .post(`/api/cleaner/jobs/${createdBooking.id}/reports`)
      .set('Authorization', `Bearer ${cleanerAuth.token}`)
      .field('reportType', 'completion')
      .field('severity', 'low')
      .field('title', 'Mayfair Townhouse Completed')
      .field('notes', 'All marble surfaces polished and rooms inspected.')
      .attach('photo', TINY_PNG_BUFFER, {
        filename: 'completion-proof.png',
        contentType: 'image/png'
      });

    expect(completionUploadRes.status).toBe(201);
    const completionReport = completionUploadRes.body.report;
    expect(completionReport.report_type).toBe('completion');
    expect(completionReport.photo_url).toMatch(
      /^\/api\/uploads\/.+\.png\?exp=\d+&sig=[a-f0-9]+$/
    );

    const signedUploadPathname = new URL(
      completionReport.photo_url,
      'http://localhost'
    ).pathname;
    const uploadedFilename = path.basename(signedUploadPathname);
    const uploadedDiskPath = path.join(env.uploadsDir, uploadedFilename);
    createdUploadFiles.push(uploadedDiskPath);
    expect(fs.existsSync(uploadedDiskPath)).toBe(true);

    // Direct unauthenticated /uploads/<file> must be disabled (404)
    const directUploadRes = await request(app).get(
      `/uploads/${uploadedFilename}`
    );
    expect(directUploadRes.status).toBe(404);
    expect(directUploadRes.body.error.code).toBe('FILE_NOT_FOUND');

    // Unsigned unauthenticated /api/uploads/<file> must be rejected (401)
    const unsignedPhotoRes = await request(app).get(signedUploadPathname);
    expect(unsignedPhotoRes.status).toBe(401);
    expect(unsignedPhotoRes.body.error.code).toBe('UNAUTHORIZED');

    // Signed URL succeeds with nosniff header
    const servedPhotoRes = await request(app).get(completionReport.photo_url);
    expect(servedPhotoRes.status).toBe(200);
    expect(servedPhotoRes.headers['x-content-type-options']).toBe('nosniff');

    // Submit internal issue report on the same job
    const issueReportRes = await request(app)
      .post(`/api/cleaner/jobs/${createdBooking.id}/reports`)
      .set('Authorization', `Bearer ${cleanerAuth.token}`)
      .field('reportType', 'issue')
      .field('severity', 'high')
      .field('title', 'Loose Brass Latch On Utility Cupboard')
      .field('notes', 'Internal escalation note: porter advised to tighten hinge.');

    expect(issueReportRes.status).toBe(201);
    expect(issueReportRes.body.report.report_type).toBe('issue');

    const mgrNotifs3 = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${managerAuth.token}`);
    expect(
      mgrNotifs3.body.notifications.some(
        (n) =>
          n.booking_id === createdBooking.id &&
          n.type === 'job_report' &&
          n.title.includes('HIGH PRIORITY')
      )
    ).toBe(true);

    // Advance simulated clock to +15 minutes after scheduled start (>= 10 min min elapsed)
    vi.setSystemTime(new Date(scheduledAt.getTime() + 15 * 60 * 1000));

    // Complete job
    const completeRes = await request(app)
      .patch(`/api/cleaner/jobs/${createdBooking.id}/status`)
      .set('Authorization', `Bearer ${cleanerAuth.token}`)
      .send({ status: 'completed' });
    expect(completeRes.status).toBe(200);
    expect(completeRes.body.job.status).toBe('completed');
    expect(completeRes.body.job.completed_at).toBeTruthy();

    // 5. Verify cleaner stats, customer completion & isolation, and 24h reminders
    const updatedCleanerProfile = userModel.findCleanerWithProfile(
      cleanerAuth.user.id
    );
    expect(updatedCleanerProfile.completed_jobs_count).toBe(
      initialCompletedCount + 1
    );
    expect(updatedCleanerProfile.employment_status).toBe('available');

    const custDetailRes = await request(app)
      .get(`/api/customer/bookings/${createdBooking.id}`)
      .set('Authorization', `Bearer ${customerAuth.token}`);
    expect(custDetailRes.status).toBe(200);
    const custBooking = custDetailRes.body.booking;
    expect(custBooking.status).toBe('completed');
    expect(custBooking.reports.length).toBe(1);
    expect(custBooking.reports[0].photo_url).toMatch(
      /^\/api\/uploads\/.+\.png\?exp=\d+&sig=[a-f0-9]+$/
    );
    expect(
      new URL(custBooking.reports[0].photo_url, 'http://localhost').pathname
    ).toBe(signedUploadPathname);
    const custServedPhotoRes = await request(app).get(
      custBooking.reports[0].photo_url
    );
    expect(custServedPhotoRes.status).toBe(200);
    expect(custServedPhotoRes.headers['x-content-type-options']).toBe('nosniff');
    expect(custBooking.reports[0].report_type).toBe('completion');

    const custBodyStr = JSON.stringify(custDetailRes.body);
    expect(custBodyStr).not.toContain('Loose Brass Latch On Utility Cupboard');
    expect(custBodyStr).not.toContain('Internal escalation note');
    expect(custBodyStr).not.toContain('issue_reported');

    const custNotifs3 = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${customerAuth.token}`);
    expect(
      custNotifs3.body.notifications.some(
        (n) =>
          n.booking_id === createdBooking.id && n.type === 'job_completed'
      )
    ).toBe(true);

    // Create a booking 8 hours from now to exercise deduplicated 24h reminders
    const soon = getLocalDateTimeHoursAhead(8);
    const soonRes = await request(app)
      .post('/api/public/bookings')
      .set('Authorization', `Bearer ${customerAuth.token}`)
      .send({
        serviceSlug: 'apartment',
        bedrooms: 1,
        bathrooms: 1,
        addressLine1: '5 Savile Row',
        postcode: 'W1S 3PB',
        scheduledDate: soon.scheduledDate,
        scheduledTime: soon.scheduledTime,
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvc: '424'
      });
    expect(soonRes.status).toBe(201);
    const soonBooking = soonRes.body.booking;

    await request(app)
      .patch(`/api/manager/bookings/${soonBooking.id}/assign`)
      .set('Authorization', `Bearer ${managerAuth.token}`)
      .send({ cleaner_id: cleanerAuth.user.id, force: true });

    const remRun1 = await request(app)
      .post('/api/notifications/reminders/run')
      .set('Authorization', `Bearer ${managerAuth.token}`)
      .send({});
    expect(remRun1.status).toBe(200);
    expect(remRun1.body.sentCount).toBe(2); // 1 customer + 1 assigned cleaner
    expect(
      remRun1.body.reminders.some(
        (r) => r.bookingId === soonBooking.id && r.recipientRole === 'customer'
      )
    ).toBe(true);
    expect(
      remRun1.body.reminders.some(
        (r) => r.bookingId === soonBooking.id && r.recipientRole === 'cleaner'
      )
    ).toBe(true);

    // Second run must be strictly deduplicated
    const remRun2 = await request(app)
      .post('/api/notifications/reminders/run')
      .set('Authorization', `Bearer ${managerAuth.token}`)
      .send({});
    expect(remRun2.status).toBe(200);
    expect(remRun2.body.sentCount).toBe(0);
    expect(remRun2.body.reminders).toEqual([]);
  });
});
