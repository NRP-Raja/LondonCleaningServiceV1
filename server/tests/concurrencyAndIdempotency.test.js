process.env.DB_PATH = ':memory:';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeDb,
  execute,
  initDb,
  queryAll,
  queryGet,
  withTransaction
} from '../src/config/db.js';
import { runSeed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import * as bookingModel from '../src/models/bookingModel.js';
import * as paymentModel from '../src/models/paymentModel.js';
import * as userModel from '../src/models/userModel.js';
import * as assignmentModel from '../src/models/assignmentModel.js';
import * as auditModel from '../src/models/auditModel.js';
import * as availabilityModel from '../src/models/availabilityModel.js';
import { parseLondonDateTime } from '../src/utils/londonTime.js';
import { createOnlineBackup } from '../../scripts/backup-db.mjs';

async function loginAs(app, email, password = 'LondonClean2026!') {
  const res = await request(app)
    .post('/api/auth/login')
    .send({ email, password });
  expect(res.status).toBe(200);
  return res.body;
}

function formatLocalDate(d) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function getNextDateForDayOfWeek(targetDow, minDaysAhead = 7) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + minDaysAhead);
  while (d.getDay() !== targetDow) {
    d.setDate(d.getDate() + 1);
  }
  return formatLocalDate(d);
}

function getNextWorkingDayStr(minDaysAhead = 7) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + minDaysAhead);
  if (d.getDay() === 0) {
    d.setDate(d.getDate() + 1);
  }
  return formatLocalDate(d);
}

function buildBookingPayload(overrides = {}) {
  return {
    serviceSlug: 'apartment',
    bedrooms: 2,
    bathrooms: 1,
    squareFootage: 900,
    addressLine1: '14 Belgrave Square',
    postcode: 'SW1X 8HT',
    scheduledDate: getNextWorkingDayStr(10),
    scheduledTime: '10:00',
    cardNumber: '4242 4242 4242 4242',
    expiryMonth: 12,
    expiryYear: 2028,
    cvc: '424',
    ...overrides
  };
}

async function createCustomerBooking(app, token, overrides = {}, headers = {}) {
  let req = request(app)
    .post('/api/public/bookings')
    .set('Authorization', `Bearer ${token}`);
  for (const [k, v] of Object.entries(headers)) {
    req = req.set(k, v);
  }
  return req.send(buildBookingPayload(overrides));
}

describe('Phase 1: Data Integrity, Concurrency Protection & Idempotency', () => {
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

  describe('Scenario 1 — Repeated & simultaneous cleaner assignments (DI-2, DI-6)', () => {
    it('keeps in-flight status, on_job state, assignment row, and events intact on repeated same-cleaner assign', async () => {
      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      let managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      let ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');

      const wednesday = getNextDateForDayOfWeek(3, 8);
      const createRes = await createCustomerBooking(app, customerAuth.token, {
        scheduledDate: wednesday,
        scheduledTime: '10:00'
      });
      expect(createRes.status).toBe(201);
      const bookingId = createRes.body.booking.id;

      // Initial assignment
      const assign1 = await request(app)
        .patch(`/api/manager/bookings/${bookingId}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: ameliaAuth.user.id });
      expect(assign1.status).toBe(200);
      expect(assign1.body.booking.status).toBe('assigned');

      // Cleaner acknowledges and advances to on_the_way -> in_progress
      const ackRes = await request(app)
        .post(`/api/cleaner/jobs/${bookingId}/acknowledge`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`);
      expect(ackRes.status).toBe(200);

      const scheduledAt = parseLondonDateTime(wednesday, '10:00');
      vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date(scheduledAt.getTime() - 30 * 60 * 1000));
        managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
        ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');

        const onWayRes = await request(app)
          .patch(`/api/cleaner/jobs/${bookingId}/status`)
          .set('Authorization', `Bearer ${ameliaAuth.token}`)
          .send({ status: 'on_the_way' });
        expect(onWayRes.status).toBe(200);
        expect(onWayRes.body.job.status).toBe('on_the_way');

        // Re-assign same cleaner while on_the_way -> idempotent no-op
        const eventsBeforeOnWayRepeat = bookingModel.listBookingEvents(bookingId).length;
        const notifsBeforeOnWayRepeat = queryGet(
          'SELECT COUNT(*) AS count FROM notifications WHERE booking_id = ?',
          [bookingId]
        ).count;

        const repeatOnWay = await request(app)
          .patch(`/api/manager/bookings/${bookingId}/assign`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ cleaner_id: ameliaAuth.user.id });
        expect(repeatOnWay.status).toBe(200);
        expect(repeatOnWay.body.booking.status).toBe('on_the_way');
        expect(repeatOnWay.body.booking.cleaner_acknowledged).toBe(true);
        expect(
          userModel.findCleanerWithProfile(ameliaAuth.user.id).employment_status
        ).toBe('on_job');
        expect(bookingModel.listBookingEvents(bookingId).length).toBe(
          eventsBeforeOnWayRepeat
        );
        expect(
          queryGet(
            'SELECT COUNT(*) AS count FROM notifications WHERE booking_id = ?',
            [bookingId]
          ).count
        ).toBe(notifsBeforeOnWayRepeat);

        // Advance to in_progress and repeat same-cleaner assign again
        vi.setSystemTime(scheduledAt);

        const inProgRes = await request(app)
          .patch(`/api/cleaner/jobs/${bookingId}/status`)
          .set('Authorization', `Bearer ${ameliaAuth.token}`)
          .send({ status: 'in_progress' });
        expect(inProgRes.status).toBe(200);
        expect(inProgRes.body.job.status).toBe('in_progress');

        const eventsBeforeInProgRepeat = bookingModel.listBookingEvents(bookingId).length;
        const notifsBeforeInProgRepeat = queryGet(
          'SELECT COUNT(*) AS count FROM notifications WHERE booking_id = ?',
          [bookingId]
        ).count;

        const repeatInProg = await request(app)
          .patch(`/api/manager/bookings/${bookingId}/assign`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ cleaner_id: ameliaAuth.user.id });
        expect(repeatInProg.status).toBe(200);
        expect(repeatInProg.body.booking.status).toBe('in_progress');
        expect(repeatInProg.body.booking.cleaner_acknowledged).toBe(true);
        expect(
          userModel.findCleanerWithProfile(ameliaAuth.user.id).employment_status
        ).toBe('on_job');
        expect(bookingModel.listBookingEvents(bookingId).length).toBe(
          eventsBeforeInProgRepeat
        );
        expect(
          queryGet(
            'SELECT COUNT(*) AS count FROM notifications WHERE booking_id = ?',
            [bookingId]
          ).count
        ).toBe(notifsBeforeInProgRepeat);

        // Strictly 1 active row in booking_assignments
        const assignments = assignmentModel.listAssignmentsForBooking(bookingId);
        const activeAssignments = assignments.filter((a) => a.is_active === 1);
        expect(activeAssignments).toHaveLength(1);
        expect(assignments).toHaveLength(1);
        expect(activeAssignments[0].cleaner_id).toBe(ameliaAuth.user.id);

        // Complete job -> deactivates active booking_assignments row with 'completed'
        vi.setSystemTime(new Date(scheduledAt.getTime() + 15 * 60 * 1000));

        const completeRes = await request(app)
          .patch(`/api/cleaner/jobs/${bookingId}/status`)
          .set('Authorization', `Bearer ${ameliaAuth.token}`)
          .send({ status: 'completed' });
        expect(completeRes.status).toBe(200);
        const finalAssignments = assignmentModel.listAssignmentsForBooking(bookingId);
        expect(finalAssignments.filter((a) => a.is_active === 1)).toHaveLength(0);
        expect(finalAssignments[0].unassigned_reason).toBe('completed');
      } finally {
        vi.useRealTimers();
      }
    });

    it('prevents double-booking when Promise.all assigns the same cleaner to two overlapping bookings', async () => {
      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const amelia = userModel.findByEmail('amelia.clark@thamesmayfair.co.uk');

      const thursday = getNextDateForDayOfWeek(4, 10);
      const b1 = await createCustomerBooking(app, customerAuth.token, {
        scheduledDate: thursday,
        scheduledTime: '10:00'
      });
      const b2 = await createCustomerBooking(app, customerAuth.token, {
        scheduledDate: thursday,
        scheduledTime: '10:30'
      });
      expect(b1.status).toBe(201);
      expect(b2.status).toBe(201);

      const [res1, res2] = await Promise.all([
        request(app)
          .patch(`/api/manager/bookings/${b1.body.booking.id}/assign`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ cleaner_id: amelia.id }),
        request(app)
          .patch(`/api/manager/bookings/${b2.body.booking.id}/assign`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ cleaner_id: amelia.id })
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);

      const failed = res1.status === 409 ? res1 : res2;
      expect(failed.body.error.code).toBe('CLEANER_UNAVAILABLE');

      const assignedCount = queryGet(
        `SELECT COUNT(*) AS count FROM bookings
         WHERE cleaner_id = ? AND scheduled_date = ? AND status = 'assigned'`,
        [amelia.id, thursday]
      ).count;
      expect(assignedCount).toBe(1);
    });

    it('keeps strictly 1 active booking_assignments row on simultaneous multi-cleaner assign and enforces expected_version optimistic locking', async () => {
      const customerAuth = await loginAs(app, 'priya.sharma@example.co.uk');
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const amelia = userModel.findByEmail('amelia.clark@thamesmayfair.co.uk');
      const marcus = userModel.findByEmail('marcus.okafor@thamesmayfair.co.uk');

      const friday = getNextDateForDayOfWeek(5, 11);
      const b = await createCustomerBooking(app, customerAuth.token, {
        scheduledDate: friday,
        scheduledTime: '11:00'
      });
      expect(b.status).toBe(201);
      const bookingId = b.body.booking.id;
      const initialVersion = b.body.booking.version;

      // Simultaneous without expected_version -> both serialize, strictly 1 active row matching bookings.cleaner_id
      const [r1, r2] = await Promise.all([
        request(app)
          .patch(`/api/manager/bookings/${bookingId}/assign`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ cleaner_id: amelia.id }),
        request(app)
          .patch(`/api/manager/bookings/${bookingId}/assign`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ cleaner_id: marcus.id })
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);

      const dbBooking = bookingModel.findBookingById(bookingId);
      const activeRows = queryAll(
        'SELECT * FROM booking_assignments WHERE booking_id = ? AND is_active = 1',
        [bookingId]
      );
      expect(activeRows).toHaveLength(1);
      expect(activeRows[0].cleaner_id).toBe(dbBooking.cleaner_id);

      // Stale expected_version must return 409 CONCURRENT_MODIFICATION
      const staleRes = await request(app)
        .patch(`/api/manager/bookings/${bookingId}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          cleaner_id: amelia.id,
          expected_version: initialVersion
        });
      expect(staleRes.status).toBe(409);
      expect(staleRes.body.error.code).toBe('CONCURRENT_MODIFICATION');

      // Simultaneous WITH same expected_version -> strictly one 200 and one 409
      const b2 = await createCustomerBooking(app, customerAuth.token, {
        scheduledDate: friday,
        scheduledTime: '14:00'
      });
      expect(b2.status).toBe(201);
      const b2Id = b2.body.booking.id;
      const b2Version = b2.body.booking.version;

      const [c1, c2] = await Promise.all([
        request(app)
          .patch(`/api/manager/bookings/${b2Id}/assign`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ cleaner_id: amelia.id, expected_version: b2Version }),
        request(app)
          .patch(`/api/manager/bookings/${b2Id}/assign`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ cleaner_id: marcus.id, expected_version: b2Version })
      ]);

      expect([c1.status, c2.status].sort((a, b) => a - b)).toEqual([200, 409]);
      const conflictResp = c1.status === 409 ? c1 : c2;
      expect(conflictResp.body.error.code).toBe('CONCURRENT_MODIFICATION');

      const b2Active = queryAll(
        'SELECT * FROM booking_assignments WHERE booking_id = ? AND is_active = 1',
        [b2Id]
      );
      expect(b2Active).toHaveLength(1);
      expect(b2Active[0].cleaner_id).toBe(
        bookingModel.findBookingById(b2Id).cleaner_id
      );
    });
  });

  describe('Scenario 7 — Overlapping cancellation, reassignment, rescheduling & availability conflicts (DI-3)', () => {
    it('rejects manager reschedule onto a cleaner day-off/conflict (409), supports force override with audit log, and unassigns on customer reschedule conflict', async () => {
      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const amelia = userModel.findByEmail('amelia.clark@thamesmayfair.co.uk');

      const monday = getNextDateForDayOfWeek(1, 9);
      const sunday = getNextDateForDayOfWeek(0, 12); // Amelia does not work Sundays

      const createRes = await createCustomerBooking(app, customerAuth.token, {
        scheduledDate: monday,
        scheduledTime: '10:00'
      });
      expect(createRes.status).toBe(201);
      const bookingId = createRes.body.booking.id;

      const assignRes = await request(app)
        .patch(`/api/manager/bookings/${bookingId}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: amelia.id });
      expect(assignRes.status).toBe(200);

      // 1. Manager reschedule onto Amelia's day off -> 409 CLEANER_UNAVAILABLE
      const mgrConflictRes = await request(app)
        .post(`/api/manager/bookings/${bookingId}/reschedule`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          scheduled_date: sunday,
          scheduled_time: '11:00',
          reason: 'Attempted Sunday move'
        });
      expect(mgrConflictRes.status).toBe(409);
      expect(mgrConflictRes.body.error.code).toBe('CLEANER_UNAVAILABLE');

      // Booking schedule remained untouched
      const unchanged = bookingModel.findBookingById(bookingId);
      expect(unchanged.scheduled_date).toBe(monday);
      expect(unchanged.cleaner_id).toBe(amelia.id);

      // 2. Customer reschedule onto Sunday -> succeeds (200), unassigns cleaner, deactivates assignment
      const custResched = await request(app)
        .post(`/api/customer/bookings/${bookingId}/reschedule`)
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .send({
          scheduledDate: sunday,
          scheduledTime: '11:00',
          reason: 'Sunday works better for family'
        });
      expect(custResched.status).toBe(200);
      expect(custResched.body.booking.status).toBe('rescheduled');
      expect(custResched.body.booking.cleaner_id).toBeNull();
      expect(custResched.body.booking.scheduled_date).toBe(sunday);
      expect(custResched.body.booking.original_scheduled_date).toBe(monday);
      expect(custResched.body.booking.original_scheduled_time).toBe('10:00');
      expect(custResched.body.booking.reschedule_count).toBe(1);

      const assignments = assignmentModel.listAssignmentsForBooking(bookingId);
      expect(assignments).toHaveLength(1);
      expect(assignments[0].is_active).toBe(0);
      expect(assignments[0].unassigned_reason).toBe('reschedule_conflict');

      const auditEntries = auditModel.listAuditLogs({
        targetType: 'booking',
        targetId: String(bookingId),
        action: 'booking.reschedule_unassigned_conflict'
      });
      expect(auditEntries.length).toBeGreaterThanOrEqual(1);

      // 3. Manager force override keeps cleaner assigned and logs audit entry
      const b2Res = await createCustomerBooking(app, customerAuth.token, {
        scheduledDate: monday,
        scheduledTime: '14:00'
      });
      const b2Id = b2Res.body.booking.id;
      await request(app)
        .patch(`/api/manager/bookings/${b2Id}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: amelia.id });

      const forcedResched = await request(app)
        .post(`/api/manager/bookings/${b2Id}/reschedule`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          scheduled_date: sunday,
          scheduled_time: '13:00',
          reason: 'VIP Sunday overtime agreed',
          force: true
        });
      expect(forcedResched.status).toBe(200);
      expect(forcedResched.body.booking.cleaner_id).toBe(amelia.id);

      const forcedAudit = auditModel.listAuditLogs({
        targetType: 'booking',
        targetId: String(b2Id),
        action: 'booking.reschedule_forced'
      });
      expect(forcedAudit).toHaveLength(1);

      // 4. Manager reschedule onto a slot overlapping cleaner's OTHER booking -> 409,
      //    then succeeds when manager passes unassign_on_conflict: true
      const thursday = getNextDateForDayOfWeek(4, 15);
      const jobA = await createCustomerBooking(app, customerAuth.token, {
        scheduledDate: thursday,
        scheduledTime: '09:00'
      });
      const jobB = await createCustomerBooking(app, customerAuth.token, {
        scheduledDate: thursday,
        scheduledTime: '14:00'
      });
      await request(app)
        .patch(`/api/manager/bookings/${jobA.body.booking.id}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: amelia.id });
      await request(app)
        .patch(`/api/manager/bookings/${jobB.body.booking.id}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: amelia.id });

      const overlapConflictRes = await request(app)
        .post(`/api/manager/bookings/${jobB.body.booking.id}/reschedule`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          scheduled_date: thursday,
          scheduled_time: '09:30',
          reason: 'Overlaps jobA'
        });
      expect(overlapConflictRes.status).toBe(409);
      expect(overlapConflictRes.body.error.code).toBe('CLEANER_UNAVAILABLE');

      const unassignRes = await request(app)
        .post(`/api/manager/bookings/${jobB.body.booking.id}/reschedule`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          scheduled_date: thursday,
          scheduled_time: '09:30',
          reason: 'Move time and return to dispatch queue',
          unassign_on_conflict: true
        });
      expect(unassignRes.status).toBe(200);
      expect(unassignRes.body.booking.cleaner_id).toBeNull();
      expect(unassignRes.body.unassigned_cleaner_id).toBe(amelia.id);
      const jobBAssignments = assignmentModel.listAssignmentsForBooking(
        jobB.body.booking.id
      );
      expect(jobBAssignments[0].is_active).toBe(0);
      expect(jobBAssignments[0].unassigned_reason).toBe('reschedule_conflict');
    });

    it('keeps consistent final state under simultaneous cancel + reschedule and cancel + assign', async () => {
      const customerAuth = await loginAs(app, 'james.thorne@example.co.uk');
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const amelia = userModel.findByEmail('amelia.clark@thamesmayfair.co.uk');
      const marcus = userModel.findByEmail('marcus.okafor@thamesmayfair.co.uk');

      const tuesday = getNextDateForDayOfWeek(2, 12);
      const wednesday = getNextDateForDayOfWeek(3, 13);

      // Case A: simultaneous cancel + reschedule on an assigned booking
      const b1Res = await createCustomerBooking(app, customerAuth.token, {
        scheduledDate: tuesday,
        scheduledTime: '10:00'
      });
      const b1Id = b1Res.body.booking.id;
      const assign1 = await request(app)
        .patch(`/api/manager/bookings/${b1Id}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: amelia.id });
      const b1Version = assign1.body.booking.version;

      const [cancelA, reschedA] = await Promise.all([
        request(app)
          .post(`/api/manager/bookings/${b1Id}/cancel`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ reason: 'Client cancelled', expected_version: b1Version }),
        request(app)
          .post(`/api/manager/bookings/${b1Id}/reschedule`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({
            scheduled_date: wednesday,
            scheduled_time: '11:00',
            reason: 'Simultaneous reschedule',
            expected_version: b1Version
          })
      ]);

      expect([cancelA.status, reschedA.status].sort((a, b) => a - b)).toEqual([
        200,
        409
      ]);
      const finalB1 = bookingModel.findBookingById(b1Id);
      const activeB1Assignments = queryAll(
        'SELECT * FROM booking_assignments WHERE booking_id = ? AND is_active = 1',
        [b1Id]
      );
      if (finalB1.status === 'cancelled') {
        expect(activeB1Assignments).toHaveLength(0);
      } else {
        expect(finalB1.status).toBe('rescheduled');
        expect(activeB1Assignments).toHaveLength(1);
      }

      // Case B: simultaneous cancel + assign (even without expected_version)
      // Booking can NEVER end up both cancelled and actively assigned!
      const b2Res = await createCustomerBooking(app, customerAuth.token, {
        scheduledDate: tuesday,
        scheduledTime: '14:00'
      });
      const b2Id = b2Res.body.booking.id;

      await Promise.all([
        request(app)
          .post(`/api/manager/bookings/${b2Id}/cancel`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ reason: 'Simultaneous cancel' }),
        request(app)
          .patch(`/api/manager/bookings/${b2Id}/assign`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ cleaner_id: marcus.id })
      ]);

      const finalB2 = bookingModel.findBookingById(b2Id);
      expect(finalB2.status).toBe('cancelled');
      const activeB2Assignments = queryAll(
        'SELECT * FROM booking_assignments WHERE booking_id = ? AND is_active = 1',
        [b2Id]
      );
      expect(activeB2Assignments).toHaveLength(0);
    });

    it('blocks cleaner/manager availability edits that conflict with active assigned bookings (409) unless manager forces with audit log', async () => {
      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');

      const wednesday = getNextDateForDayOfWeek(3, 14);
      const createRes = await createCustomerBooking(app, customerAuth.token, {
        scheduledDate: wednesday,
        scheduledTime: '10:00'
      });
      const booking = createRes.body.booking;

      const assignRes = await request(app)
        .patch(`/api/manager/bookings/${booking.id}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: ameliaAuth.user.id });
      expect(assignRes.status).toBe(200);

      // 1. Cleaner tries replacing weekly slots dropping Wednesday (day_of_week=3)
      const cleanerWeeklyRes = await request(app)
        .put('/api/cleaner/availability')
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .send({
          weeklySlots: [1, 2, 4, 5, 6].map((day) => ({
            day_of_week: day,
            start_time: '08:00',
            end_time: '18:00',
            is_available: true
          }))
        });
      expect(cleanerWeeklyRes.status).toBe(409);
      expect(cleanerWeeklyRes.body.error.code).toBe('AVAILABILITY_CONFLICT');
      expect(cleanerWeeklyRes.body.error.details.booking_references).toContain(
        booking.reference_code
      );

      // 2. Cleaner tries adding a blocked override covering that Wednesday
      const cleanerOverrideRes = await request(app)
        .put('/api/cleaner/availability')
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .send({
          addOverride: {
            specific_date: wednesday,
            start_time: '09:00',
            end_time: '15:00',
            is_available: false,
            notes: 'Doctor appointment'
          }
        });
      expect(cleanerOverrideRes.status).toBe(409);
      expect(cleanerOverrideRes.body.error.code).toBe('AVAILABILITY_CONFLICT');
      expect(cleanerOverrideRes.body.error.details.booking_references).toContain(
        booking.reference_code
      );

      // 3. Cleaner tries deleting Wednesday weekly slot
      const wednesdaySlot = availabilityModel
        .listAvailabilityForCleaner(ameliaAuth.user.id)
        .find((s) => s.specific_date === null && s.day_of_week === 3);
      expect(wednesdaySlot).toBeTruthy();

      const cleanerDeleteRes = await request(app)
        .put('/api/cleaner/availability')
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .send({ deleteSlotId: wednesdaySlot.id });
      expect(cleanerDeleteRes.status).toBe(409);
      expect(cleanerDeleteRes.body.error.code).toBe('AVAILABILITY_CONFLICT');

      // 4. Manager blocked override without force -> 409 AVAILABILITY_CONFLICT
      const mgrConflictRes = await request(app)
        .put(`/api/manager/cleaners/${ameliaAuth.user.id}/availability`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          action: 'add_override',
          specific_date: wednesday,
          start_time: '08:00',
          end_time: '18:00',
          is_available: false,
          notes: 'Emergency sick leave'
        });
      expect(mgrConflictRes.status).toBe(409);
      expect(mgrConflictRes.body.error.code).toBe('AVAILABILITY_CONFLICT');
      expect(mgrConflictRes.body.error.details.booking_references).toContain(
        booking.reference_code
      );

      // 5. Manager blocked override WITH force: true -> succeeds (200) and logs to audit_logs
      const mgrForceRes = await request(app)
        .put(`/api/manager/cleaners/${ameliaAuth.user.id}/availability`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          action: 'add_override',
          specific_date: wednesday,
          start_time: '08:00',
          end_time: '18:00',
          is_available: false,
          notes: 'Emergency sick leave',
          force: true,
          override_reason: 'Cleaner called in sick; dispatch will reassign'
        });
      expect(mgrForceRes.status).toBe(200);

      const availAudit = auditModel.listAuditLogs({
        targetType: 'cleaner',
        targetId: String(ameliaAuth.user.id),
        action: 'cleaner.availability_forced'
      });
      expect(availAudit).toHaveLength(1);
      expect(availAudit[0].reason).toContain('called in sick');
    });
  });

  describe('Idempotency (DI-1)', () => {
    it('deduplicates sequential and Promise.all POST /api/public/bookings, rejects payload mismatch, rolls back on decline, and never stores raw PAN/CVC', async () => {
      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      const slotDate = getNextWorkingDayStr(15);

      const beforeBookings = queryGet('SELECT COUNT(*) AS count FROM bookings').count;
      const beforePayments = queryGet('SELECT COUNT(*) AS count FROM payments').count;
      const beforeNotifs = queryGet('SELECT COUNT(*) AS count FROM notifications').count;

      // Blank Idempotency-Key rejected with 400
      const blankKeyRes = await createCustomerBooking(
        app,
        customerAuth.token,
        { scheduledDate: slotDate },
        { 'Idempotency-Key': '   ' }
      );
      expect(blankKeyRes.status).toBe(400);
      expect(blankKeyRes.body.error.code).toBe('INVALID_IDEMPOTENCY_KEY');

      // Sequential duplicate with same key & payload
      const seqKey = 'idem-booking-seq-001';
      const payload = buildBookingPayload({ scheduledDate: slotDate });

      const first = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .set('Idempotency-Key', seqKey)
        .send(payload);
      expect(first.status).toBe(201);
      expect(first.headers['x-idempotency-replayed']).toBeUndefined();

      const notifsAfterFirst = queryGet(
        'SELECT COUNT(*) AS count FROM notifications'
      ).count;
      expect(notifsAfterFirst).toBeGreaterThan(beforeNotifs);

      const replay = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .set('Idempotency-Key', seqKey)
        .send(payload);
      expect(replay.status).toBe(201);
      expect(replay.headers['x-idempotency-replayed']).toBe('true');
      expect(replay.body.booking.reference_code).toBe(
        first.body.booking.reference_code
      );
      expect(replay.body.payment.id).toBe(first.body.payment.id);

      // Strictly 1 booking, 1 payment, zero duplicate notifications
      expect(queryGet('SELECT COUNT(*) AS count FROM bookings').count).toBe(
        beforeBookings + 1
      );
      expect(queryGet('SELECT COUNT(*) AS count FROM payments').count).toBe(
        beforePayments + 1
      );
      expect(queryGet('SELECT COUNT(*) AS count FROM notifications').count).toBe(
        notifsAfterFirst
      );

      // Reusing key with different payload -> 409 IDEMPOTENCY_KEY_CONFLICT
      const conflict = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .set('Idempotency-Key', seqKey)
        .send({ ...payload, bedrooms: 4 });
      expect(conflict.status).toBe(409);
      expect(conflict.body.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

      // Concurrent Promise.all with same Idempotency-Key -> strictly 1 booking + 1 payment
      const concurrentKey = 'idem-booking-concurrent-002';
      const concurrentPayload = buildBookingPayload({
        scheduledDate: slotDate,
        scheduledTime: '14:00'
      });

      const results = await Promise.all([
        request(app)
          .post('/api/public/bookings')
          .set('Authorization', `Bearer ${customerAuth.token}`)
          .set('Idempotency-Key', concurrentKey)
          .send(concurrentPayload),
        request(app)
          .post('/api/public/bookings')
          .set('Authorization', `Bearer ${customerAuth.token}`)
          .set('Idempotency-Key', concurrentKey)
          .send(concurrentPayload),
        request(app)
          .post('/api/public/bookings')
          .set('Authorization', `Bearer ${customerAuth.token}`)
          .set('Idempotency-Key', concurrentKey)
          .send(concurrentPayload)
      ]);

      expect(results.every((r) => r.status === 201)).toBe(true);
      const uniqueRefs = new Set(results.map((r) => r.body.booking.reference_code));
      expect(uniqueRefs.size).toBe(1);
      const replayedHeaders = results.filter(
        (r) => r.headers['x-idempotency-replayed'] === 'true'
      );
      expect(replayedHeaders.length).toBe(2);
      expect(queryGet('SELECT COUNT(*) AS count FROM bookings').count).toBe(
        beforeBookings + 2
      );
      expect(queryGet('SELECT COUNT(*) AS count FROM payments').count).toBe(
        beforePayments + 2
      );

      // Declined card rolls back idempotency_keys cleanly so retry can succeed
      const declinedKey = 'idem-booking-declined-003';
      const declinedRes = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .set('Idempotency-Key', declinedKey)
        .send(
          buildBookingPayload({
            scheduledDate: slotDate,
            scheduledTime: '16:00',
            cardNumber: '4000000000000002'
          })
        );
      expect(declinedRes.status).toBe(402);
      expect(
        queryGet('SELECT * FROM idempotency_keys WHERE idempotency_key = ?', [
          declinedKey
        ])
      ).toBeNull();

      // Verify NO raw PAN or CVC exists anywhere in idempotency_keys table
      const allIdemRows = queryAll('SELECT * FROM idempotency_keys');
      const dump = JSON.stringify(allIdemRows);
      expect(dump).not.toContain('4242424242424242');
      expect(dump).not.toContain('4242 4242 4242 4242');
      expect(dump).not.toContain('"cvc"');
    });

    it('deduplicates manager refunds with Idempotency-Key and rejects mismatched payloads or stale expected_version', async () => {
      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');

      const createRes = await createCustomerBooking(app, customerAuth.token);
      expect(createRes.status).toBe(201);
      const paymentId = createRes.body.payment.id;

      const refundKey = 'idem-refund-001';
      const [r1, r2] = await Promise.all([
        request(app)
          .post(`/api/manager/payments/${paymentId}/refund`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .set('Idempotency-Key', refundKey)
          .send({ amount_pence: 2000, reason: 'Duplicate click guard' }),
        request(app)
          .post(`/api/manager/payments/${paymentId}/refund`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .set('Idempotency-Key', refundKey)
          .send({ amount_pence: 2000, reason: 'Duplicate click guard' })
      ]);

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(
        [
          r1.headers['x-idempotency-replayed'],
          r2.headers['x-idempotency-replayed']
        ].filter((h) => h === 'true')
      ).toHaveLength(1);
      expect(r1.body.refund.providerRefundId).toBe(
        r2.body.refund.providerRefundId
      );

      // Strictly 1 refund row and no double-refund
      const refundRows = paymentModel.listRefundsForPayment(paymentId);
      expect(refundRows).toHaveLength(1);
      expect(refundRows[0].amount_pence).toBe(2000);
      expect(paymentModel.findPaymentById(paymentId).refunded_amount_pence).toBe(
        2000
      );

      // Mismatched amount with same Idempotency-Key -> 409 IDEMPOTENCY_KEY_CONFLICT
      const mismatchRes = await request(app)
        .post(`/api/manager/payments/${paymentId}/refund`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .set('Idempotency-Key', refundKey)
        .send({ amount_pence: 3000, reason: 'Duplicate click guard' });
      expect(mismatchRes.status).toBe(409);
      expect(mismatchRes.body.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

      // Stale expected_version -> 409 CONCURRENT_MODIFICATION
      const staleRes = await request(app)
        .post(`/api/manager/payments/${paymentId}/refund`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ amount_pence: 500, reason: 'Stale tab', expected_version: 1 });
      expect(staleRes.status).toBe(409);
      expect(staleRes.body.error.code).toBe('CONCURRENT_MODIFICATION');
    });

    it('replays duplicate cancel requests cleanly across customer, guest, and manager endpoints without double-refunding', async () => {
      const customerAuth = await loginAs(app, 'priya.sharma@example.co.uk');
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');

      // 1. Customer cancel idempotency
      const custBookingRes = await createCustomerBooking(app, customerAuth.token);
      const custBookingId = custBookingRes.body.booking.id;
      const custCancelKey = 'idem-cancel-cust-001';

      const c1 = await request(app)
        .post(`/api/customer/bookings/${custBookingId}/cancel`)
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .set('Idempotency-Key', custCancelKey)
        .send({ reason: 'Schedule change' });
      expect(c1.status).toBe(200);
      expect(c1.body.booking.status).toBe('cancelled');
      expect(c1.headers['x-idempotency-replayed']).toBeUndefined();

      const c2 = await request(app)
        .post(`/api/customer/bookings/${custBookingId}/cancel`)
        .set('Authorization', `Bearer ${customerAuth.token}`)
        .set('Idempotency-Key', custCancelKey)
        .send({ reason: 'Schedule change' });
      expect(c2.status).toBe(200);
      expect(c2.headers['x-idempotency-replayed']).toBe('true');
      expect(c2.body.refund.providerRefundId).toBe(c1.body.refund.providerRefundId);
      expect(paymentModel.listRefundsForBooking(custBookingId)).toHaveLength(1);

      // 2. Guest cancel idempotency
      const guestEmail = 'guest.idem@example.co.uk';
      const guestCreate = await request(app)
        .post('/api/public/bookings')
        .send(
          buildBookingPayload({
            guestName: 'Guest Idem',
            guestEmail,
            guestPhone: '+44 7700 900444'
          })
        );
      expect(guestCreate.status).toBe(201);
      const guestRef = guestCreate.body.booking.reference_code;
      const guestBookingId = guestCreate.body.booking.id;
      const guestCancelKey = 'idem-cancel-guest-001';

      const [g1, g2] = await Promise.all([
        request(app)
          .post(`/api/public/guest-bookings/${guestRef}/cancel`)
          .set('Idempotency-Key', guestCancelKey)
          .send({ email: guestEmail, reason: 'Plans changed' }),
        request(app)
          .post(`/api/public/guest-bookings/${guestRef}/cancel`)
          .set('Idempotency-Key', guestCancelKey)
          .send({ email: guestEmail, reason: 'Plans changed' })
      ]);
      expect(g1.status).toBe(200);
      expect(g2.status).toBe(200);
      expect(
        [
          g1.headers['x-idempotency-replayed'],
          g2.headers['x-idempotency-replayed']
        ].filter((h) => h === 'true')
      ).toHaveLength(1);
      expect(paymentModel.listRefundsForBooking(guestBookingId)).toHaveLength(1);

      // 3. Manager cancel idempotency WITH expected_version (retry replays cleanly even though version incremented!)
      const mgrBookingRes = await createCustomerBooking(app, customerAuth.token);
      const mgrBookingId = mgrBookingRes.body.booking.id;
      const mgrVersion = mgrBookingRes.body.booking.version;
      const mgrCancelKey = 'idem-cancel-mgr-001';

      const m1 = await request(app)
        .post(`/api/manager/bookings/${mgrBookingId}/cancel`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .set('Idempotency-Key', mgrCancelKey)
        .send({
          reason: 'Manager concierge cancellation',
          override_refund_percent: 75,
          expected_version: mgrVersion
        });
      expect(m1.status).toBe(200);
      expect(m1.body.refund.refundPercent).toBe(75);

      const m2 = await request(app)
        .post(`/api/manager/bookings/${mgrBookingId}/cancel`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .set('Idempotency-Key', mgrCancelKey)
        .send({
          reason: 'Manager concierge cancellation',
          override_refund_percent: 75,
          expected_version: mgrVersion
        });
      expect(m2.status).toBe(200);
      expect(m2.headers['x-idempotency-replayed']).toBe('true');
      expect(m2.body.refund.providerRefundId).toBe(m1.body.refund.providerRefundId);
      expect(paymentModel.listRefundsForBooking(mgrBookingId)).toHaveLength(1);

      // Reusing manager cancel key with different override percent -> 409
      const mMismatch = await request(app)
        .post(`/api/manager/bookings/${mgrBookingId}/cancel`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .set('Idempotency-Key', mgrCancelKey)
        .send({
          reason: 'Manager concierge cancellation',
          override_refund_percent: 100,
          expected_version: mgrVersion
        });
      expect(mMismatch.status).toBe(409);
      expect(mMismatch.body.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    });
  });

  describe('Financial, Schema, Transaction & Backup Integrity (DI-2, DI-4, DI-5, DI-7)', () => {
    it('preserves multiple partial refunds in refunds ledger, exposes refunds & assignments in booking detail, and blocks over-refund at both app and SQLite levels', async () => {
      const customerAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const amelia = userModel.findByEmail('amelia.clark@thamesmayfair.co.uk');

      const createRes = await createCustomerBooking(app, customerAuth.token);
      const bookingId = createRes.body.booking.id;
      const payment = createRes.body.payment;

      await request(app)
        .patch(`/api/manager/bookings/${bookingId}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ cleaner_id: amelia.id });

      const ref1 = await request(app)
        .post(`/api/manager/payments/${payment.id}/refund`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ amount_pence: 1500, reason: 'Late arrival goodwill' });
      expect(ref1.status).toBe(200);

      const ref2 = await request(app)
        .post(`/api/manager/payments/${payment.id}/refund`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ amount_pence: 2500, reason: 'Missed balcony windows' });
      expect(ref2.status).toBe(200);

      // Booking detail exposes additive refunds & assignments arrays
      const detailRes = await request(app)
        .get(`/api/manager/bookings/${bookingId}`)
        .set('Authorization', `Bearer ${managerAuth.token}`);
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.refunds).toHaveLength(2);
      expect(detailRes.body.refunds.map((r) => r.reason)).toEqual([
        'Late arrival goodwill',
        'Missed balcony windows'
      ]);
      expect(detailRes.body.refunds[0].provider_refund_id).toBe(
        ref1.body.refund.providerRefundId
      );
      expect(detailRes.body.refunds[1].provider_refund_id).toBe(
        ref2.body.refund.providerRefundId
      );
      expect(detailRes.body.assignments).toHaveLength(1);
      expect(detailRes.body.assignments[0].cleaner_id).toBe(amelia.id);

      // App-level over-refund rejected (400)
      const remaining = payment.amount_pence - 4000;
      const overAppRes = await request(app)
        .post(`/api/manager/payments/${payment.id}/refund`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ amount_pence: remaining + 1, reason: 'Excess refund' });
      expect(overAppRes.status).toBe(400);
      expect(overAppRes.body.error.code).toBe('INVALID_REFUND_AMOUNT');

      // Direct SQLite CHECK constraint blocks payments.refunded_amount_pence > amount_pence
      expect(() =>
        execute(
          'UPDATE payments SET refunded_amount_pence = amount_pence + 1 WHERE id = ?',
          [payment.id]
        )
      ).toThrow(/CHECK constraint/i);

      // Direct SQLite trigger blocks inserting refund row pushing sum > payment.amount_pence
      expect(() =>
        execute(
          `INSERT INTO refunds (payment_id, booking_id, provider_refund_id, amount_pence, currency, reason)
           VALUES (?, ?, 'sim_re_direct_over', ?, 'GBP', 'Trigger test')`,
          [payment.id, bookingId, remaining + 1]
        )
      ).toThrow(/Refund exceeds payment amount/i);
    });

    it('enforces ON DELETE RESTRICT on bookings referenced by payments/events/reports', () => {
      const bookingWithPayment = bookingModel.findBookingByReference(
        'TMC-2026-1003'
      );
      expect(bookingWithPayment).toBeTruthy();

      expect(() =>
        execute('DELETE FROM bookings WHERE id = ?', [bookingWithPayment.id])
      ).toThrow(/FOREIGN KEY constraint/i);
    });

    it('enforces append-only triggers on audit_logs (blocks UPDATE and DELETE)', () => {
      const entry = auditModel.recordAuditLog({
        actorUserId: null,
        actorRole: 'system',
        action: 'test.append_only_check',
        targetType: 'booking',
        targetId: '1',
        reason: 'Immutability test'
      });
      expect(entry?.id).toBeTruthy();

      expect(() =>
        execute('UPDATE audit_logs SET reason = ? WHERE id = ?', [
          'tampered',
          entry.id
        ])
      ).toThrow(/append-only/i);

      expect(() =>
        execute('DELETE FROM audit_logs WHERE id = ?', [entry.id])
      ).toThrow(/append-only/i);
    });

    it('rejects async/Promise callbacks in withTransaction synchronously and rolls back writes (DI-5)', () => {
      const beforeCount = queryGet('SELECT COUNT(*) AS count FROM audit_logs').count;

      expect(() =>
        withTransaction(async () => {
          auditModel.recordAuditLog({
            actorRole: 'system',
            action: 'test.async_tx_rollback',
            targetType: 'system',
            targetId: '0'
          });
          await Promise.resolve();
        })
      ).toThrow(/only supports synchronous callbacks/i);

      // Write before await must have been rolled back
      expect(queryGet('SELECT COUNT(*) AS count FROM audit_logs').count).toBe(
        beforeCount
      );

      // Subsequent synchronous transaction still succeeds cleanly (txDepth restored)
      const ok = withTransaction(() => 'tx_ok');
      expect(ok).toBe('tx_ok');
    });

    it('creates a valid verified online SQLite snapshot via scripts/backup-db.mjs', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmc-backup-test-'));
      const sourceDbPath = path.join(tmpDir, 'source.db');
      const backupDbPath = path.join(tmpDir, 'snapshot.db');

      try {
        initDb(sourceDbPath);
        runSeed();
        const sourceBookingCount = queryGet(
          'SELECT COUNT(*) AS count FROM bookings'
        ).count;
        expect(sourceBookingCount).toBeGreaterThanOrEqual(8);

        // Create online backup while DB handle is still open in WAL mode
        const backupResult = createOnlineBackup({
          dbPath: sourceDbPath,
          outputPath: backupDbPath
        });
        expect(backupResult.integrity).toBe('ok');
        expect(backupResult.sizeBytes).toBeGreaterThan(0);
        expect(fs.existsSync(backupDbPath)).toBe(true);

        // Independently open snapshot read-only and verify integrity + row count
        const verifyDb = new DatabaseSync(backupDbPath, { readOnly: true });
        try {
          const check = verifyDb.prepare('PRAGMA integrity_check').all();
          expect(check).toEqual([{ integrity_check: 'ok' }]);
          const snapCount = verifyDb
            .prepare('SELECT COUNT(*) AS count FROM bookings')
            .get().count;
          expect(snapCount).toBe(sourceBookingCount);
        } finally {
          verifyDb.close();
        }
      } finally {
        closeDb();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
