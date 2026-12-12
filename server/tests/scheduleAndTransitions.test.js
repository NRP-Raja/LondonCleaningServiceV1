process.env.DB_PATH = ':memory:';

import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, initDb, queryAll } from '../src/config/db.js';
import { runSeed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import * as bookingModel from '../src/models/bookingModel.js';
import * as userModel from '../src/models/userModel.js';
import * as availabilityModel from '../src/models/availabilityModel.js';
import * as auditModel from '../src/models/auditModel.js';
import * as serviceModel from '../src/models/serviceModel.js';
import * as paymentModel from '../src/models/paymentModel.js';
import * as londonTime from '../src/utils/londonTime.js';
import * as policyService from '../src/services/policyService.js';

async function loginAs(app, email, password = 'LondonClean2026!') {
  const res = await request(app)
    .post('/api/auth/login')
    .send({ email, password });
  expect(res.status).toBe(200);
  return res.body;
}

function buildBookingPayload(overrides = {}) {
  return {
    serviceSlug: 'apartment',
    bedrooms: 2,
    bathrooms: 1,
    squareFootage: 900,
    addressLine1: '24 Grosvenor Square, Mayfair',
    city: 'London',
    postcode: 'W1K 6LF',
    scheduledDate: '2026-07-15',
    scheduledTime: '10:00',
    cardNumber: '4242 4242 4242 4242',
    expiryMonth: 12,
    expiryYear: 2028,
    cvc: '424',
    ...overrides
  };
}

describe('Phase 3: Scheduled-Time Guards, Europe/London DST, Refund Policy & Transitions (COR-1, COR-2, COR-3, COR-5)', () => {
  let app;

  beforeEach(() => {
    initDb(':memory:');
    runSeed();
    app = createApp();
  });

  afterEach(() => {
    vi.useRealTimers();
    closeDb();
  });

  // =========================================================================
  // COR-3: Europe/London Timezone & UK DST Unit Tests
  // =========================================================================
  describe('Europe/London Timezone & UK DST Utility (COR-3)', () => {
    it('computes exact GMT winter (0) and BST summer (+60) offsets and parses wall times accurately', () => {
      expect(londonTime.LONDON_TIMEZONE).toBe('Europe/London');

      // GMT winter (January)
      const winterUtc = new Date('2026-01-15T12:00:00.000Z');
      expect(londonTime.getLondonOffsetMinutes(winterUtc)).toBe(0);
      expect(londonTime.formatLondonDate(winterUtc)).toBe('2026-01-15');
      expect(londonTime.formatLondonTime(winterUtc)).toBe('12:00');
      expect(
        londonTime.parseLondonDateTime('2026-01-15', '10:00').toISOString()
      ).toBe('2026-01-15T10:00:00.000Z');

      // BST summer (July)
      const summerUtc = new Date('2026-07-15T12:00:00.000Z');
      expect(londonTime.getLondonOffsetMinutes(summerUtc)).toBe(60);
      expect(londonTime.formatLondonDate(summerUtc)).toBe('2026-07-15');
      expect(londonTime.formatLondonTime(summerUtc)).toBe('13:00');
      expect(
        londonTime.parseLondonDateTime('2026-07-15', '10:00').toISOString()
      ).toBe('2026-07-15T09:00:00.000Z');

      // Day of week & pure calendar shifting
      expect(londonTime.getLondonDayOfWeek('2026-07-15')).toBe(3); // Wednesday
      expect(londonTime.getLondonDayOfWeek('2026-03-29')).toBe(0); // Sunday
      expect(londonTime.shiftDateStr('2026-03-29', -1)).toBe('2026-03-28');
      expect(londonTime.shiftDateStr('2026-03-29', 1)).toBe('2026-03-30');
      expect(londonTime.shiftDateStr('2026-02-28', 1)).toBe('2026-03-01');
    });

    it('rejects UK spring-forward DST gap (2026-03-29 01:30) with 400 INVALID_DST_TIME and resolves autumn fall-back (2026-10-25 01:30) deterministically to BST', () => {
      // Boundary times just before and after spring-forward work
      expect(
        londonTime.parseLondonDateTime('2026-03-29', '00:59').toISOString()
      ).toBe('2026-03-29T00:59:00.000Z');
      expect(
        londonTime.parseLondonDateTime('2026-03-29', '02:00').toISOString()
      ).toBe('2026-03-29T01:00:00.000Z');

      // Non-existent wall time during UK spring-forward gap -> 400 INVALID_DST_TIME
      let dstErr = null;
      try {
        londonTime.parseLondonDateTime('2026-03-29', '01:30');
      } catch (err) {
        dstErr = err;
      }
      expect(dstErr).toBeTruthy();
      expect(dstErr.statusCode).toBe(400);
      expect(dstErr.code).toBe('INVALID_DST_TIME');

      // Autumn fall-back ambiguous wall time -> deterministically earlier BST (UTC+1) instant
      const fallBack = londonTime.parseLondonDateTime('2026-10-25', '01:30');
      expect(fallBack.toISOString()).toBe('2026-10-25T00:30:00.000Z');
      expect(londonTime.getLondonOffsetMinutes(fallBack)).toBe(60);
      expect(londonTime.formatLondonTime(fallBack)).toBe('01:30');
    });

    it('rejects non-existent calendar dates (2026-02-30, 2026-04-31, 2026-13-01) with 400 INVALID_DATE', () => {
      for (const badDate of ['2026-02-30', '2026-04-31', '2026-13-01', '2026-00-10']) {
        expect(londonTime.isRealCalendarDate(badDate)).toBe(false);
        let err = null;
        try {
          londonTime.parseLondonDateTime(badDate, '10:00');
        } catch (e) {
          err = e;
        }
        expect(err, badDate).toBeTruthy();
        expect(err.statusCode, badDate).toBe(400);
        expect(err.code, badDate).toBe('INVALID_DATE');
      }
      expect(londonTime.isRealCalendarDate('2028-02-29')).toBe(true); // Leap year
      expect(londonTime.isRealCalendarDate('2026-02-29')).toBe(false); // Non-leap year
    });

    it('computes exact 24h cancellation refund boundary during BST (July) with zero 1-hour UTC drift', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-07-10T10:00:00.000Z'));

      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');

      // Create two bookings for Wednesday 2026-07-15 10:00 BST (= 2026-07-15T09:00:00Z)
      const resA = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send(
          buildBookingPayload({
            scheduledDate: '2026-07-15',
            scheduledTime: '10:00'
          })
        );
      expect(resA.status).toBe(201);

      const resB = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send(
          buildBookingPayload({
            scheduledDate: '2026-07-15',
            scheduledTime: '10:00'
          })
        );
      expect(resB.status).toBe(201);

      const bookingA = resA.body.booking;
      const bookingB = resB.body.booking;

      // 1) At 2026-07-14T08:59:00Z (09:59 BST = 24h 1m before 10:00 BST) -> 100% full refund
      vi.setSystemTime(new Date('2026-07-14T08:59:00.000Z'));
      const cancelA = await request(app)
        .post(`/api/customer/bookings/${bookingA.id}/cancel`)
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send({ reason: 'Just over 24h before BST slot' });
      expect(cancelA.status).toBe(200);
      expect(cancelA.body.refund.refundPercent).toBe(100);
      expect(cancelA.body.refund.refundIncrementPence).toBe(
        bookingA.total_price_pence
      );

      // 2) At 2026-07-14T09:01:00Z (10:01 BST = 23h 59m before 10:00 BST) -> 50% partial refund!
      // (If UTC were mistakenly used, 10:00Z - 09:01Z would wrongly calculate 24h59m = 100%.)
      vi.setSystemTime(new Date('2026-07-14T09:01:00.000Z'));
      const cancelB = await request(app)
        .post(`/api/customer/bookings/${bookingB.id}/cancel`)
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send({ reason: 'Just under 24h before BST slot' });
      expect(cancelB.status).toBe(200);
      expect(cancelB.body.refund.refundPercent).toBe(50);
      expect(cancelB.body.refund.refundIncrementPence).toBe(
        Math.round(bookingB.total_price_pence * 0.5)
      );
    });
  });

  // =========================================================================
  // Guide Sec. 7 Scenario 2 — Scheduled-Time Job Enforcement & Manager Override (COR-1)
  // =========================================================================
  describe('Scenario 2 — Scheduled-Time Job Start/Completion Enforcement & Manager Override (COR-1)', () => {
    it('enforces acknowledge prerequisite, 2h on_the_way window, 15m in_progress window, and 10m completion elapsed guard, blocking cleaner override attempts', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['Date'] });
      // Wednesday 2026-07-15 10:00 BST = 2026-07-15T09:00:00Z
      // Start clock 3 days earlier (2026-07-12T09:00:00Z) so JWT stays valid through July 15
      vi.setSystemTime(new Date('2026-07-12T09:00:00.000Z'));

      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');

      const createRes = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send(
          buildBookingPayload({
            scheduledDate: '2026-07-15',
            scheduledTime: '10:00'
          })
        );
      expect(createRes.status).toBe(201);
      const bookingId = createRes.body.booking.id;

      const assignRes = await request(app)
        .patch(`/api/manager/bookings/${bookingId}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: ameliaAuth.user.id });
      expect(assignRes.status).toBe(200);

      // 1. Cleaner CANNOT mark on_the_way before acknowledging -> 400 JOB_NOT_ACKNOWLEDGED
      const unackRes = await request(app)
        .patch(`/api/cleaner/jobs/${bookingId}/status`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .send({ status: 'on_the_way' });
      expect(unackRes.status).toBe(400);
      expect(unackRes.body.error.code).toBe('JOB_NOT_ACKNOWLEDGED');

      // Acknowledge job -> stamps acknowledged_at
      const ackRes = await request(app)
        .post(`/api/cleaner/jobs/${bookingId}/acknowledge`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`);
      expect(ackRes.status).toBe(200);
      expect(ackRes.body.job.cleaner_acknowledged).toBe(true);
      expect(ackRes.body.job.acknowledged_at).toBeTruthy();

      const scheduledAt = londonTime.parseLondonDateTime('2026-07-15', '10:00');
      expect(scheduledAt.toISOString()).toBe('2026-07-15T09:00:00.000Z');

      // 2. Cleaner CANNOT mark on_the_way > 2 hours before scheduled London time (121 min early)
      vi.setSystemTime(new Date(scheduledAt.getTime() - 121 * 60 * 1000));
      const tooEarlyOnWay = await request(app)
        .patch(`/api/cleaner/jobs/${bookingId}/status`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .send({ status: 'on_the_way' });
      expect(tooEarlyOnWay.status).toBe(400);
      expect(tooEarlyOnWay.body.error.code).toBe('SCHEDULE_WINDOW_BLOCKED');

      // 3. Cleaner CANNOT bypass time guard by injecting managerOverride: true in request body
      const bypassAttempt = await request(app)
        .patch(`/api/cleaner/jobs/${bookingId}/status`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .send({
          status: 'on_the_way',
          managerOverride: true,
          overrideReason: 'Attempting self bypass'
        });
      expect(bypassAttempt.status).toBe(400);
      expect(bypassAttempt.body.error.code).toBe('SCHEDULE_WINDOW_BLOCKED');

      // Cleaner also gets 403 on manager override endpoint
      const cleanerMgrEndpoint = await request(app)
        .post(`/api/manager/bookings/${bookingId}/status`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .send({ status: 'on_the_way', reason: 'Not a manager' });
      expect(cleanerMgrEndpoint.status).toBe(403);

      // 4. Cleaner CAN mark on_the_way within 2 hours of scheduled London time (119 min early)
      vi.setSystemTime(new Date(scheduledAt.getTime() - 119 * 60 * 1000));
      const validOnWay = await request(app)
        .patch(`/api/cleaner/jobs/${bookingId}/status`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .send({ status: 'on_the_way' });
      expect(validOnWay.status).toBe(200);
      expect(validOnWay.body.job.status).toBe('on_the_way');
      expect(validOnWay.body.job.on_the_way_at).toBeTruthy();

      // 5. Cleaner CANNOT mark in_progress > 15 minutes before start (16 min early)
      vi.setSystemTime(new Date(scheduledAt.getTime() - 16 * 60 * 1000));
      const tooEarlyInProg = await request(app)
        .patch(`/api/cleaner/jobs/${bookingId}/status`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .send({ status: 'in_progress' });
      expect(tooEarlyInProg.status).toBe(400);
      expect(tooEarlyInProg.body.error.code).toBe('SCHEDULE_WINDOW_BLOCKED');

      // 6. Cleaner CAN mark in_progress within 15 minutes of start (10 min early)
      vi.setSystemTime(new Date(scheduledAt.getTime() - 10 * 60 * 1000));
      const validInProg = await request(app)
        .patch(`/api/cleaner/jobs/${bookingId}/status`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .send({ status: 'in_progress' });
      expect(validInProg.status).toBe(200);
      expect(validInProg.body.job.status).toBe('in_progress');
      expect(validInProg.body.job.started_at).toBeTruthy();

      // 7. Cleaner CANNOT mark completed BEFORE scheduled start (even 1 min before start)
      vi.setSystemTime(new Date(scheduledAt.getTime() - 1 * 60 * 1000));
      const beforeStartComplete = await request(app)
        .patch(`/api/cleaner/jobs/${bookingId}/status`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .send({ status: 'completed' });
      expect(beforeStartComplete.status).toBe(400);
      expect(beforeStartComplete.body.error.code).toBe('SCHEDULE_WINDOW_BLOCKED');

      // Create a second job started AT scheduled start to verify the 10-min elapsed guard explicitly
      const createRes2 = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send(
          buildBookingPayload({
            scheduledDate: '2026-07-15',
            scheduledTime: '14:00'
          })
        );
      expect(createRes2.status).toBe(201);
      const b2Id = createRes2.body.booking.id;
      await request(app)
        .patch(`/api/manager/bookings/${b2Id}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: ameliaAuth.user.id });
      await request(app)
        .post(`/api/cleaner/jobs/${b2Id}/acknowledge`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`);

      // First job CAN complete at scheduledAt (started 10 min early, so 10 min elapsed AND >= scheduledAt)
      vi.setSystemTime(scheduledAt);
      const validComplete1 = await request(app)
        .patch(`/api/cleaner/jobs/${bookingId}/status`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .send({ status: 'completed' });
      expect(validComplete1.status).toBe(200);
      expect(validComplete1.body.job.status).toBe('completed');
      expect(validComplete1.body.job.completed_at).toBeTruthy();

      // Second job: advance on_the_way -> in_progress at exact start (14:00 BST = 13:00Z)
      const scheduledAt2 = londonTime.parseLondonDateTime('2026-07-15', '14:00');
      vi.setSystemTime(new Date(scheduledAt2.getTime() - 30 * 60 * 1000));
      expect(
        (
          await request(app)
            .patch(`/api/cleaner/jobs/${b2Id}/status`)
            .set('Authorization', `Bearer ${ameliaAuth.token}`)
            .send({ status: 'on_the_way' })
        ).status
      ).toBe(200);

      vi.setSystemTime(scheduledAt2);
      expect(
        (
          await request(app)
            .patch(`/api/cleaner/jobs/${b2Id}/status`)
            .set('Authorization', `Bearer ${ameliaAuth.token}`)
            .send({ status: 'in_progress' })
        ).status
      ).toBe(200);

      // 9 minutes elapsed after started_at -> REJECTED with 400 SCHEDULE_WINDOW_BLOCKED
      vi.setSystemTime(new Date(scheduledAt2.getTime() + 9 * 60 * 1000));
      const tooFastComplete = await request(app)
        .patch(`/api/cleaner/jobs/${b2Id}/status`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .send({ status: 'completed' });
      expect(tooFastComplete.status).toBe(400);
      expect(tooFastComplete.body.error.code).toBe('SCHEDULE_WINDOW_BLOCKED');

      // 10 minutes elapsed after started_at -> ALLOWED
      vi.setSystemTime(new Date(scheduledAt2.getTime() + 10 * 60 * 1000));
      const validComplete2 = await request(app)
        .patch(`/api/cleaner/jobs/${b2Id}/status`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .send({ status: 'completed' });
      expect(validComplete2.status).toBe(200);
      expect(validComplete2.body.job.status).toBe('completed');
    });

    it('allows manager audited status override via POST /api/manager/bookings/:id/status only with mandatory reason and logs audit_logs row', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-07-10T09:00:00.000Z'));

      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');

      const createRes = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send(
          buildBookingPayload({
            scheduledDate: '2026-07-15',
            scheduledTime: '10:00'
          })
        );
      expect(createRes.status).toBe(201);
      const bookingId = createRes.body.booking.id;

      await request(app)
        .patch(`/api/manager/bookings/${bookingId}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: ameliaAuth.user.id });

      // Missing reason -> 400 OVERRIDE_REASON_REQUIRED
      const missingReason = await request(app)
        .post(`/api/manager/bookings/${bookingId}/status`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ status: 'on_the_way' });
      expect(missingReason.status).toBe(400);
      expect(missingReason.body.error.code).toBe('OVERRIDE_REASON_REQUIRED');

      // Too-short reason (<5 chars) -> 400 OVERRIDE_REASON_REQUIRED
      const shortReason = await request(app)
        .post(`/api/manager/bookings/${bookingId}/status`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ status: 'on_the_way', reason: 'ok' });
      expect(shortReason.status).toBe(400);
      expect(shortReason.body.error.code).toBe('OVERRIDE_REASON_REQUIRED');

      // Valid manager override succeeds 5 days early and writes booking.status_override audit log
      const overrideRes = await request(app)
        .post(`/api/manager/bookings/${bookingId}/status`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          status: 'on_the_way',
          reason: 'Client requested early VIP access; cleaner dispatched by phone'
        });
      expect(overrideRes.status).toBe(200);
      expect(overrideRes.body.booking.status).toBe('on_the_way');
      expect(overrideRes.body.booking.on_the_way_at).toBeTruthy();

      const auditRows = auditModel.listAuditLogs({
        targetType: 'booking',
        targetId: String(bookingId),
        action: 'booking.status_override'
      });
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0].reason).toContain('early VIP access');
      expect(auditRows[0].actor_role).toBe('manager');

      const events = bookingModel.listBookingEvents(bookingId);
      const overrideEvent = events.find(
        (e) => e.event_type === 'status_changed' && e.to_status === 'on_the_way'
      );
      expect(overrideEvent).toBeTruthy();
      expect(overrideEvent.metadata.manager_override).toBe(true);
      expect(overrideEvent.metadata.override_reason).toContain('early VIP access');
    });
  });

  // =========================================================================
  // COR-2: Refund Reschedule-Then-Cancel Loop & En-Route Protection
  // =========================================================================
  describe('Refund Reschedule-Then-Cancel Loop & En-Route Protection (COR-2)', () => {
    it('anchors refund tier to original_scheduled_date/time so rescheduling from 18h ahead to 72h ahead still refunds only 50%, not 100%', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['Date'] });
      // Fixed now: 2026-07-14T15:00:00Z (= 2026-07-14 16:00 BST)
      // Appointment: 2026-07-15 10:00 BST (= 2026-07-15T09:00:00Z) -> exactly 18h ahead (50% tier)
      vi.setSystemTime(new Date('2026-07-14T15:00:00.000Z'));

      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      const createRes = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send(
          buildBookingPayload({
            scheduledDate: '2026-07-15',
            scheduledTime: '10:00'
          })
        );
      expect(createRes.status).toBe(201);
      const booking = createRes.body.booking;
      const expectedHalfRefund = Math.round(booking.total_price_pence * 0.5);

      // Reschedule from 18h ahead (>= 12h min reschedule notice) to 72h ahead (2026-07-17 16:00 BST)
      const reschedRes = await request(app)
        .post(`/api/customer/bookings/${booking.id}/reschedule`)
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send({
          scheduledDate: '2026-07-17',
          scheduledTime: '16:00',
          reason: 'Attempting to extend window before cancel'
        });
      expect(reschedRes.status).toBe(200);
      expect(reschedRes.body.booking.scheduled_date).toBe('2026-07-17');
      expect(reschedRes.body.booking.original_scheduled_date).toBe('2026-07-15');
      expect(reschedRes.body.booking.original_scheduled_time).toBe('10:00');

      // Policy preview MUST already show 50% (anchored to 18h original slot)
      const detailRes = await request(app)
        .get(`/api/customer/bookings/${booking.id}`)
        .set('Authorization', `Bearer ${customerAuth.token}`);
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.booking.policy_preview.refundPercent).toBe(50);
      expect(detailRes.body.booking.policy_preview.tier).toBe('partial');
      expect(
        detailRes.body.booking.policy_preview.effectiveAnchorHoursRemaining
      ).toBeCloseTo(18, 1);

      // Actual cancel MUST refund 50% (NOT 100%)
      const cancelRes = await request(app)
        .post(`/api/customer/bookings/${booking.id}/cancel`)
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send({ reason: 'Cancel after reschedule' });
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.body.refund.refundPercent).toBe(50);
      expect(cancelRes.body.refund.refundIncrementPence).toBe(expectedHalfRefund);

      const refunds = paymentModel.listRefundsForBooking(booking.id);
      expect(refunds).toHaveLength(1);
      expect(refunds[0].amount_pence).toBe(expectedHalfRefund);
    });

    it('blocks customer and guest self-cancel and self-reschedule once status is on_the_way (400 POLICY_BLOCKED)', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-07-13T09:00:00.000Z'));

      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');

      // 1) Registered customer booking set to on_the_way
      const custCreate = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send(
          buildBookingPayload({
            scheduledDate: '2026-07-15',
            scheduledTime: '10:00'
          })
        );
      expect(custCreate.status).toBe(201);
      const custBookingId = custCreate.body.booking.id;

      await request(app)
        .patch(`/api/manager/bookings/${custBookingId}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: ameliaAuth.user.id });

      // Manager moves to on_the_way
      const moveOnWay = await request(app)
        .post(`/api/manager/bookings/${custBookingId}/status`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ status: 'on_the_way', reason: 'Specialist en route early' });
      expect(moveOnWay.status).toBe(200);

      const custCancel = await request(app)
        .post(`/api/customer/bookings/${custBookingId}/cancel`)
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send({ reason: 'Changed mind while cleaner en route' });
      expect(custCancel.status).toBe(400);
      expect(custCancel.body.error.code).toBe('POLICY_BLOCKED');

      const custResched = await request(app)
        .post(`/api/customer/bookings/${custBookingId}/reschedule`)
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send({
          scheduledDate: '2026-07-18',
          scheduledTime: '12:00',
          reason: 'Try reschedule while en route'
        });
      expect(custResched.status).toBe(400);
      expect(custResched.body.error.code).toBe('POLICY_BLOCKED');

      // 2) Guest booking set to on_the_way
      const guestEmail = 'enroute.guest@example.co.uk';
      const guestCreate = await request(app)
        .post('/api/public/bookings')
        .send(
          buildBookingPayload({
            scheduledDate: '2026-07-16',
            scheduledTime: '10:00',
            guestName: 'Victoria Sterling',
            guestEmail,
            guestPhone: '+44 7700 900777'
          })
        );
      expect(guestCreate.status).toBe(201);
      const guestBooking = guestCreate.body.booking;

      await request(app)
        .patch(`/api/manager/bookings/${guestBooking.id}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: ameliaAuth.user.id });
      await request(app)
        .post(`/api/manager/bookings/${guestBooking.id}/status`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ status: 'on_the_way', reason: 'Specialist en route for guest' });

      const guestCancel = await request(app)
        .post(`/api/public/guest-bookings/${guestBooking.reference_code}/cancel`)
        .send({ email: guestEmail, reason: 'Guest cancel while en route' });
      expect(guestCancel.status).toBe(400);
      expect(guestCancel.body.error.code).toBe('POLICY_BLOCKED');

      const guestResched = await request(app)
        .post(
          `/api/public/guest-bookings/${guestBooking.reference_code}/reschedule`
        )
        .send({
          email: guestEmail,
          scheduledDate: '2026-07-20',
          scheduledTime: '11:00'
        });
      expect(guestResched.status).toBe(400);
      expect(guestResched.body.error.code).toBe('POLICY_BLOCKED');
    });

    it('blocks customer self-cancel on a past appointment (400 POLICY_BLOCKED)', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-07-13T09:00:00.000Z'));

      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      const createRes = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send(
          buildBookingPayload({
            scheduledDate: '2026-07-15',
            scheduledTime: '10:00'
          })
        );
      expect(createRes.status).toBe(201);
      const bookingId = createRes.body.booking.id;

      // Advance clock 30 minutes past scheduled start (2026-07-15 10:30 BST = 09:30Z)
      vi.setSystemTime(new Date('2026-07-15T09:30:00.000Z'));

      const pastCancel = await request(app)
        .post(`/api/customer/bookings/${bookingId}/cancel`)
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send({ reason: 'Missed appointment' });
      expect(pastCancel.status).toBe(400);
      expect(pastCancel.body.error.code).toBe('POLICY_BLOCKED');

      const policyCheck = policyService.evaluateCancellationPolicy(
        bookingModel.findBookingById(bookingId),
        new Date('2026-07-15T09:30:00.000Z')
      );
      expect(policyCheck.allowed).toBe(false);
    });
  });

  // =========================================================================
  // Guide Sec. 7 Scenario 8 — Invalid Transitions Matrix & Malformed Inputs (COR-5)
  // =========================================================================
  describe('Scenario 8 — Invalid Status Transitions Matrix & Malformed Inputs (COR-5)', () => {
    it('rejects every invalid status transition (skips, reverses, terminal mutations) with 400 INVALID_STATUS_TRANSITION', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['Date'] });
      const scheduledAt = londonTime.parseLondonDateTime('2026-07-15', '10:00');
      // Place clock at +30m after start so time windows never mask transition checks
      vi.setSystemTime(new Date('2026-07-13T09:00:00.000Z'));

      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');

      const makeAssignedBooking = async (time) => {
        const res = await request(app)
          .post('/api/public/bookings')
          .set('Authorization', `Bearer ${customerAuth.token}`)
          .send(
            buildBookingPayload({
              scheduledDate: '2026-07-15',
              scheduledTime: time
            })
          );
        expect(res.status).toBe(201);
        const id = res.body.booking.id;
        const assign = await request(app)
          .patch(`/api/manager/bookings/${id}/assign`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ cleaner_id: ameliaAuth.user.id, force: true });
        expect(assign.status).toBe(200);
        await request(app)
          .post(`/api/cleaner/jobs/${id}/acknowledge`)
          .set('Authorization', `Bearer ${ameliaAuth.token}`);
        return id;
      };

      const bId = await makeAssignedBooking('10:00');
      const cancelledId = await makeAssignedBooking('14:00');

      // Move clock to +30 min past scheduledAt so valid window passes
      vi.setSystemTime(new Date(scheduledAt.getTime() + 30 * 60 * 1000));

      // 1) assigned -> in_progress (skip) & assigned -> completed (skip)
      for (const badNext of ['in_progress', 'completed']) {
        const res = await request(app)
          .patch(`/api/cleaner/jobs/${bId}/status`)
          .set('Authorization', `Bearer ${ameliaAuth.token}`)
          .send({ status: badNext });
        expect(res.status, `assigned -> ${badNext}`).toBe(400);
        expect(res.body.error.code, `assigned -> ${badNext}`).toBe(
          'INVALID_STATUS_TRANSITION'
        );
      }

      // Advance assigned -> on_the_way (valid)
      expect(
        (
          await request(app)
            .patch(`/api/cleaner/jobs/${bId}/status`)
            .set('Authorization', `Bearer ${ameliaAuth.token}`)
            .send({ status: 'on_the_way' })
        ).status
      ).toBe(200);

      // 2) on_the_way -> completed (skip) & on_the_way -> on_the_way (same)
      for (const badNext of ['completed', 'on_the_way']) {
        const res = await request(app)
          .patch(`/api/cleaner/jobs/${bId}/status`)
          .set('Authorization', `Bearer ${ameliaAuth.token}`)
          .send({ status: badNext });
        expect(res.status, `on_the_way -> ${badNext}`).toBe(400);
        expect(res.body.error.code, `on_the_way -> ${badNext}`).toBe(
          'INVALID_STATUS_TRANSITION'
        );
      }

      // Advance on_the_way -> in_progress (valid)
      expect(
        (
          await request(app)
            .patch(`/api/cleaner/jobs/${bId}/status`)
            .set('Authorization', `Bearer ${ameliaAuth.token}`)
            .send({ status: 'in_progress' })
        ).status
      ).toBe(200);

      // 3) in_progress -> on_the_way (reverse) & in_progress -> in_progress
      for (const badNext of ['on_the_way', 'in_progress']) {
        const res = await request(app)
          .patch(`/api/cleaner/jobs/${bId}/status`)
          .set('Authorization', `Bearer ${ameliaAuth.token}`)
          .send({ status: badNext });
        expect(res.status, `in_progress -> ${badNext}`).toBe(400);
        expect(res.body.error.code, `in_progress -> ${badNext}`).toBe(
          'INVALID_STATUS_TRANSITION'
        );
      }

      // Advance 15 min -> complete job (valid)
      vi.setSystemTime(new Date(scheduledAt.getTime() + 45 * 60 * 1000));
      expect(
        (
          await request(app)
            .patch(`/api/cleaner/jobs/${bId}/status`)
            .set('Authorization', `Bearer ${ameliaAuth.token}`)
            .send({ status: 'completed' })
        ).status
      ).toBe(200);

      // 4) completed -> * (terminal) rejected for BOTH cleaner and manager override
      for (const badNext of ['on_the_way', 'in_progress', 'completed']) {
        const cleanerRes = await request(app)
          .patch(`/api/cleaner/jobs/${bId}/status`)
          .set('Authorization', `Bearer ${ameliaAuth.token}`)
          .send({ status: badNext });
        expect(cleanerRes.status, `cleaner completed -> ${badNext}`).toBe(400);
        expect(cleanerRes.body.error.code).toBe('INVALID_STATUS_TRANSITION');

        const mgrRes = await request(app)
          .post(`/api/manager/bookings/${bId}/status`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ status: badNext, reason: 'Cannot reopen completed job' });
        expect(mgrRes.status, `manager completed -> ${badNext}`).toBe(400);
        expect(mgrRes.body.error.code).toBe('INVALID_STATUS_TRANSITION');
      }

      // 5) cancelled -> * (terminal)
      const cancelRes = await request(app)
        .post(`/api/manager/bookings/${cancelledId}/cancel`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ reason: 'Cancelled before testing terminal transitions' });
      expect(cancelRes.status).toBe(200);

      for (const badNext of ['on_the_way', 'in_progress', 'completed']) {
        const cleanerRes = await request(app)
          .patch(`/api/cleaner/jobs/${cancelledId}/status`)
          .set('Authorization', `Bearer ${ameliaAuth.token}`)
          .send({ status: badNext });
        expect(cleanerRes.status, `cleaner cancelled -> ${badNext}`).toBe(400);
        expect(cleanerRes.body.error.code).toBe('INVALID_STATUS_TRANSITION');

        const mgrRes = await request(app)
          .post(`/api/manager/bookings/${cancelledId}/status`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ status: badNext, reason: 'Cannot advance cancelled job' });
        expect(mgrRes.status, `manager cancelled -> ${badNext}`).toBe(400);
        expect(mgrRes.body.error.code).toBe('INVALID_STATUS_TRANSITION');
      }
    });

    it('rejects malformed quote & booking inputs: fractional/out-of-range rooms, invalid calendar dates, DST spring-forward gap, and unknown/inactive add-ons', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-02-01T10:00:00.000Z'));

      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');

      // Fractional / negative / over-limit bedrooms, bathrooms, squareFootage
      const badDimensionCases = [
        { label: 'fractional bedrooms', patch: { bedrooms: 1.5 } },
        { label: 'fractional bathrooms', patch: { bathrooms: 2.5 } },
        { label: 'negative bedrooms', patch: { bedrooms: -1 } },
        { label: 'over-limit bedrooms', patch: { bedrooms: 31 } },
        { label: 'over-limit bathrooms', patch: { bathrooms: 31 } },
        { label: 'fractional squareFootage', patch: { squareFootage: 900.5 } },
        { label: 'over-limit squareFootage', patch: { squareFootage: 100001 } }
      ];

      for (const c of badDimensionCases) {
        const qRes = await request(app)
          .post('/api/public/quote')
          .send({ serviceSlug: 'apartment', ...c.patch });
        expect(qRes.status, `quote ${c.label}`).toBe(400);
        expect(qRes.body.error.code, `quote ${c.label}`).toBe('VALIDATION_ERROR');

        const bRes = await request(app)
          .post('/api/public/bookings')
          .set('Authorization', `Bearer ${customerAuth.token}`)
          .send(buildBookingPayload(c.patch));
        expect(bRes.status, `booking ${c.label}`).toBe(400);
        expect(bRes.body.error.code, `booking ${c.label}`).toBe('VALIDATION_ERROR');
      }

      // Invalid calendar date (2026-02-30) -> 400 INVALID_DATE
      const badDateRes = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send(
          buildBookingPayload({
            scheduledDate: '2026-02-30',
            scheduledTime: '10:00'
          })
        );
      expect(badDateRes.status).toBe(400);
      expect(badDateRes.body.error.code).toBe('INVALID_DATE');

      // UK spring-forward DST gap time (2026-03-29 01:30) -> 400 INVALID_DST_TIME
      const dstGapRes = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send(
          buildBookingPayload({
            scheduledDate: '2026-03-29',
            scheduledTime: '01:30'
          })
        );
      expect(dstGapRes.status).toBe(400);
      expect(dstGapRes.body.error.code).toBe('INVALID_DST_TIME');

      // Unknown add-on slug -> 400 INVALID_ADDON
      const unknownAddonQuote = await request(app)
        .post('/api/public/quote')
        .send({
          serviceSlug: 'apartment',
          bedrooms: 2,
          bathrooms: 1,
          addonSlugs: ['non-existent-slug']
        });
      expect(unknownAddonQuote.status).toBe(400);
      expect(unknownAddonQuote.body.error.code).toBe('INVALID_ADDON');

      // Non-array add-ons -> 400 INVALID_ADDON
      const nonArrayAddonQuote = await request(app)
        .post('/api/public/quote')
        .send({
          serviceSlug: 'apartment',
          bedrooms: 2,
          bathrooms: 1,
          addonSlugs: 'oven-deep-clean'
        });
      expect(nonArrayAddonQuote.status).toBe(400);
      expect(nonArrayAddonQuote.body.error.code).toBe('INVALID_ADDON');

      // Inactive add-on slug -> 400 INVALID_ADDON
      const ovenAddon = serviceModel.findAddonBySlug('oven-deep-clean');
      expect(ovenAddon).toBeTruthy();
      serviceModel.updateAddon(ovenAddon.id, { is_active: false });

      const inactiveAddonRes = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send(
          buildBookingPayload({
            addonSlugs: ['oven-deep-clean']
          })
        );
      expect(inactiveAddonRes.status).toBe(400);
      expect(inactiveAddonRes.body.error.code).toBe('INVALID_ADDON');
    });

    it('rejects invalid availabilitySlots on createCleaner, invalid submitJobReport states, and assignCleaner on pending bookings or off_duty cleaners', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-07-10T10:00:00.000Z'));

      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');

      // 1) Invalid availabilitySlots on POST /api/manager/cleaners
      const badSlotPayloads = [
        {
          label: 'start_time >= end_time (reversed)',
          availabilitySlots: [
            { day_of_week: 1, start_time: '18:00', end_time: '09:00' }
          ]
        },
        {
          label: 'start_time === end_time',
          availabilitySlots: [
            { day_of_week: 2, start_time: '10:00', end_time: '10:00' }
          ]
        },
        {
          label: 'out-of-range day_of_week',
          availabilitySlots: [
            { day_of_week: 7, start_time: '08:00', end_time: '18:00' }
          ]
        },
        {
          label: 'non-array availabilitySlots',
          availabilitySlots: 'monday'
        }
      ];

      for (let i = 0; i < badSlotPayloads.length; i += 1) {
        const c = badSlotPayloads[i];
        const res = await request(app)
          .post('/api/manager/cleaners')
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({
            email: `bad.cleaner.${i}@thamesmayfair.co.uk`,
            full_name: `Bad Slots ${i}`,
            password: 'StrongPassword2026!',
            availabilitySlots: c.availabilitySlots
          });
        expect(res.status, c.label).toBe(400);
        expect(res.body.error.code, c.label).toBe('VALIDATION_ERROR');
      }

      // 2) submitJobReport: 'completion' rejected on 'assigned' and 'cancelled' bookings (400 INVALID_BOOKING_STATE)
      const createRes = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send(
          buildBookingPayload({
            scheduledDate: '2026-07-15',
            scheduledTime: '10:00'
          })
        );
      expect(createRes.status).toBe(201);
      const assignedId = createRes.body.booking.id;

      await request(app)
        .patch(`/api/manager/bookings/${assignedId}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: ameliaAuth.user.id });

      const compOnAssigned = await request(app)
        .post(`/api/cleaner/jobs/${assignedId}/reports`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .field('reportType', 'completion')
        .field('title', 'Premature Completion Report');
      expect(compOnAssigned.status).toBe(400);
      expect(compOnAssigned.body.error.code).toBe('INVALID_BOOKING_STATE');

      // 'issue' report on 'assigned' booking is still allowed
      const issueOnAssigned = await request(app)
        .post(`/api/cleaner/jobs/${assignedId}/reports`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .field('reportType', 'issue')
        .field('severity', 'medium')
        .field('title', 'Key Code Missing Prior to Arrival');
      expect(issueOnAssigned.status).toBe(201);

      // Cancel booking -> BOTH 'completion' and 'issue' rejected with 400 INVALID_BOOKING_STATE
      await request(app)
        .post(`/api/manager/bookings/${assignedId}/cancel`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ reason: 'Cancelled before job' });

      const compOnCancelled = await request(app)
        .post(`/api/cleaner/jobs/${assignedId}/reports`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .field('reportType', 'completion')
        .field('title', 'Cancelled Completion Report');
      expect(compOnCancelled.status).toBe(400);
      expect(compOnCancelled.body.error.code).toBe('INVALID_BOOKING_STATE');

      const issueOnCancelled = await request(app)
        .post(`/api/cleaner/jobs/${assignedId}/reports`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .field('reportType', 'issue')
        .field('title', 'Cancelled Issue Report');
      expect(issueOnCancelled.status).toBe(400);
      expect(issueOnCancelled.body.error.code).toBe('INVALID_BOOKING_STATE');

      // 3) assignCleaner on 'pending' booking -> 400 INVALID_BOOKING_STATE
      const aptService = serviceModel.findServiceBySlug('apartment');
      const pendingBooking = bookingModel.createBooking({
        customerId: customerAuth.user.id,
        serviceId: aptService.id,
        status: 'pending',
        bedrooms: 1,
        bathrooms: 1,
        addressLine1: '10 Downing Street',
        postcode: 'SW1A 2AA',
        scheduledDate: '2026-07-16',
        scheduledTime: '11:00',
        estimatedDurationMins: 120,
        subtotalPence: 10000,
        vatPence: 2000,
        totalPricePence: 12000
      });

      const assignPending = await request(app)
        .patch(`/api/manager/bookings/${pendingBooking.id}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: ameliaAuth.user.id });
      expect(assignPending.status).toBe(400);
      expect(assignPending.body.error.code).toBe('INVALID_BOOKING_STATE');

      // 4) assignCleaner on 'off_duty' cleaner -> 409 CLEANER_UNAVAILABLE (unless force: true)
      const confirmedBookingRes = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send(
          buildBookingPayload({
            scheduledDate: '2026-07-16',
            scheduledTime: '14:00'
          })
        );
      expect(confirmedBookingRes.status).toBe(201);
      const confirmedId = confirmedBookingRes.body.booking.id;

      userModel.updateCleanerProfile(ameliaAuth.user.id, {
        employment_status: 'off_duty'
      });

      const assignOffDuty = await request(app)
        .patch(`/api/manager/bookings/${confirmedId}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: ameliaAuth.user.id });
      expect(assignOffDuty.status).toBe(409);
      expect(assignOffDuty.body.error.code).toBe('CLEANER_UNAVAILABLE');

      const forceAssignOffDuty = await request(app)
        .patch(`/api/manager/bookings/${confirmedId}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          cleaner_id: ameliaAuth.user.id,
          force: true,
          override_reason: 'Cleaner agreed to emergency shift'
        });
      expect(forceAssignOffDuty.status).toBe(200);
      expect(forceAssignOffDuty.body.booking.cleaner_id).toBe(ameliaAuth.user.id);
    });

    it('rejects cross-midnight overlapping bookings and enforces travel_buffer_mins in availabilityModel.isCleanerAvailable', () => {
      const amelia = userModel.findByEmail('amelia.clark@thamesmayfair.co.uk');
      const customer = userModel.findByEmail('oliver.bennett@example.co.uk');
      const aptService = serviceModel.findServiceBySlug('apartment');

      // Give Amelia 00:00–23:59 availability on Wed (3) and Thu (4) for cross-midnight testing
      availabilityModel.replaceWeeklyAvailability(amelia.id, [
        { day_of_week: 3, start_time: '00:00', end_time: '23:59', is_available: 1 },
        { day_of_week: 4, start_time: '00:00', end_time: '23:59', is_available: 1 }
      ]);

      // 1) Cross-midnight booking: Wed 2026-07-15 23:00 for 120 mins -> ends Thu 2026-07-16 01:00 BST
      const lateBooking = bookingModel.createBooking({
        customerId: customer.id,
        cleanerId: amelia.id,
        serviceId: aptService.id,
        status: 'assigned',
        bedrooms: 2,
        bathrooms: 1,
        addressLine1: '1 Park Lane',
        postcode: 'W1K 1BE',
        scheduledDate: '2026-07-15',
        scheduledTime: '23:00',
        estimatedDurationMins: 120,
        subtotalPence: 10000,
        vatPence: 2000,
        totalPricePence: 12000
      });
      expect(lateBooking.id).toBeTruthy();

      // Next day 00:30 overlaps [23:00..01:00] -> MUST be rejected!
      const crossMidnightConflict = availabilityModel.isCleanerAvailable(
        amelia.id,
        '2026-07-16',
        '00:30',
        120
      );
      expect(crossMidnightConflict.available).toBe(false);
      expect(crossMidnightConflict.reason).toContain(lateBooking.reference_code);

      // Next day 01:00 starts right when previous finishes (with 0 buffer) -> allowed
      const rightAfterZeroBuf = availabilityModel.isCleanerAvailable(
        amelia.id,
        '2026-07-16',
        '01:00',
        120,
        null,
        { travelBufferMins: 0 }
      );
      expect(rightAfterZeroBuf.available).toBe(true);

      // With explicit 30-min travel buffer, 01:15 is blocked while 01:30 is allowed
      const crossMidnightBufBlocked = availabilityModel.isCleanerAvailable(
        amelia.id,
        '2026-07-16',
        '01:15',
        120,
        null,
        { travelBufferMins: 30 }
      );
      expect(crossMidnightBufBlocked.available).toBe(false);
      expect(crossMidnightBufBlocked.reason).toContain('30-minute travel buffer');

      const crossMidnightBufOk = availabilityModel.isCleanerAvailable(
        amelia.id,
        '2026-07-16',
        '01:30',
        120,
        null,
        { travelBufferMins: 30 }
      );
      expect(crossMidnightBufOk.available).toBe(true);

      // 2) Same-day travel_buffer_mins from business_settings
      const daytimeBooking = bookingModel.createBooking({
        customerId: customer.id,
        cleanerId: amelia.id,
        serviceId: aptService.id,
        status: 'assigned',
        bedrooms: 2,
        bathrooms: 1,
        addressLine1: '50 Berkeley Square',
        postcode: 'W1J 5BA',
        scheduledDate: '2026-07-16',
        scheduledTime: '10:00',
        estimatedDurationMins: 120, // ends 12:00
        subtotalPence: 10000,
        vatPence: 2000,
        totalPricePence: 12000
      });

      serviceModel.upsertSetting('travel_buffer_mins', '30');

      const tooCloseAfter = availabilityModel.isCleanerAvailable(
        amelia.id,
        '2026-07-16',
        '12:15',
        120
      );
      expect(tooCloseAfter.available).toBe(false);
      expect(tooCloseAfter.reason).toContain('30-minute travel buffer');
      expect(tooCloseAfter.reason).toContain(daytimeBooking.reference_code);

      const okAfterBuffer = availabilityModel.isCleanerAvailable(
        amelia.id,
        '2026-07-16',
        '12:30',
        120
      );
      expect(okAfterBuffer.available).toBe(true);
    });

    it('deduplicates 24h reminders per scheduled slot (allowing a fresh reminder after reschedule) and rejects req.body.now outside NODE_ENV=test', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['Date'] });
      // Start at 2026-07-14T10:00:00Z (= 11:00 BST)
      vi.setSystemTime(new Date('2026-07-14T10:00:00.000Z'));

      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');

      // Slot A: 2026-07-15 10:00 BST (= 2026-07-15T09:00:00Z -> 23h ahead)
      const createRes = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send(
          buildBookingPayload({
            scheduledDate: '2026-07-15',
            scheduledTime: '10:00'
          })
        );
      expect(createRes.status).toBe(201);
      const bookingId = createRes.body.booking.id;

      await request(app)
        .patch(`/api/manager/bookings/${bookingId}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: ameliaAuth.user.id });

      // Clear any unrelated seeded bookings from interfering by cancelling them or checking specifically our bookingId
      const slotARun1 = await request(app)
        .post('/api/notifications/reminders/run')
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ now: '2026-07-14T10:00:00.000Z' });
      expect(slotARun1.status).toBe(200);
      const slotAReminders1 = slotARun1.body.reminders.filter(
        (r) => r.bookingId === bookingId
      );
      expect(slotAReminders1).toHaveLength(2); // customer + cleaner
      expect(slotAReminders1.every((r) => r.scheduledSlot === '2026-07-15 10:00')).toBe(
        true
      );

      // Re-run for Slot A -> strictly deduplicated (0 for this booking)
      const slotARun2 = await request(app)
        .post('/api/notifications/reminders/run')
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ now: '2026-07-14T11:00:00.000Z' });
      expect(slotARun2.status).toBe(200);
      expect(
        slotARun2.body.reminders.filter((r) => r.bookingId === bookingId)
      ).toHaveLength(0);

      // Manager reschedules booking to Slot B: 2026-07-18 14:00 BST (= 2026-07-18T13:00:00Z)
      const reschedRes = await request(app)
        .post(`/api/manager/bookings/${bookingId}/reschedule`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          scheduled_date: '2026-07-18',
          scheduled_time: '14:00',
          reason: 'Customer moved to Saturday afternoon'
        });
      expect(reschedRes.status).toBe(200);

      // Run reminders at 2026-07-17T15:00:00Z (22h before Slot B) -> fresh 24h reminders sent for Slot B!
      const slotBRun1 = await request(app)
        .post('/api/notifications/reminders/run')
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ now: '2026-07-17T15:00:00.000Z' });
      expect(slotBRun1.status).toBe(200);
      const slotBReminders1 = slotBRun1.body.reminders.filter(
        (r) => r.bookingId === bookingId
      );
      expect(slotBReminders1).toHaveLength(2);
      expect(slotBReminders1.every((r) => r.scheduledSlot === '2026-07-18 14:00')).toBe(
        true
      );

      // Re-run for Slot B -> deduplicated
      const slotBRun2 = await request(app)
        .post('/api/notifications/reminders/run')
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ now: '2026-07-17T16:00:00.000Z' });
      expect(slotBRun2.status).toBe(200);
      expect(
        slotBRun2.body.reminders.filter((r) => r.bookingId === bookingId)
      ).toHaveLength(0);

      // Verify notifications table persisted distinct scheduled_slot rows
      const dbReminders = queryAll(
        `SELECT scheduled_slot FROM notifications
         WHERE booking_id = ? AND type = 'appointment_reminder'
         ORDER BY id ASC`,
        [bookingId]
      );
      expect(dbReminders).toHaveLength(4);
      expect(dbReminders.filter((r) => r.scheduled_slot === '2026-07-15 10:00')).toHaveLength(2);
      expect(dbReminders.filter((r) => r.scheduled_slot === '2026-07-18 14:00')).toHaveLength(2);

      // req.body.now MUST be rejected with 400 VALIDATION_ERROR outside NODE_ENV === 'test'
      const prevNodeEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'production';
        const prodNowRes = await request(app)
          .post('/api/notifications/reminders/run')
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ now: '2026-07-17T15:00:00.000Z' });
        expect(prodNowRes.status).toBe(400);
        expect(prodNowRes.body.error.code).toBe('VALIDATION_ERROR');
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
      }
    });
  });
});
