process.env.DB_PATH = ':memory:';

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import bcrypt from 'bcryptjs';
import Stripe from 'stripe';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, execute, initDb, queryAll, queryGet } from '../src/config/db.js';
import { validatePaymentConfig } from '../src/config/env.js';
import { runSeed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { COOKIE_NAME, signToken } from '../src/middleware/auth.js';
import * as userModel from '../src/models/userModel.js';
import * as bookingModel from '../src/models/bookingModel.js';
import * as paymentModel from '../src/models/paymentModel.js';
import * as authTokenModel from '../src/models/authTokenModel.js';
import {
  clearCapturedTestEmails,
  getCapturedTestEmails,
  sendGuestClaimOtpEmail,
  sendPasswordResetEmail,
  sendTransactionalEmail,
  sendVerificationOtpEmail,
  setEmailFetchImpl
} from '../src/services/emailService.js';
import {
  SimulatedStripeProvider,
  getPaymentProvider,
  setPaymentProviderForTest
} from '../src/services/paymentService.js';
import {
  getReminderSchedulerState,
  runReminderTick,
  startReminderScheduler,
  stopReminderScheduler
} from '../src/jobs/reminderScheduler.js';
import { createR2Client, signR2Request } from '../src/utils/r2Client.js';
import {
  runVerifyRestoreR2,
  verifyBackupArtifact
} from '../../scripts/verify-restore-r2.mjs';

const TEST_WEBHOOK_SECRET = 'whsec_test_phase4_secret_1234567890abcdef';

async function loginAs(app, email, password = 'LondonClean2026!') {
  const res = await request(app)
    .post('/api/auth/login')
    .send({ email, password });
  expect(res.status).toBe(200);
  return {
    ...res.body,
    setCookie: res.headers['set-cookie'] || []
  };
}

function dateHoursAhead(hoursAhead = 48) {
  const d = new Date(Date.now() + hoursAhead * 60 * 60 * 1000);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return {
    scheduledDate: `${yyyy}-${mm}-${dd}`,
    scheduledTime: '10:30'
  };
}

function extractSixDigitOtp(emailRecord) {
  expect(emailRecord).toBeTruthy();
  const match = String(emailRecord.text || '').match(/\b(\d{6})\b/);
  expect(match).toBeTruthy();
  return match[1];
}

function extractResetToken(emailRecord) {
  expect(emailRecord).toBeTruthy();
  const match = String(emailRecord.text || '').match(/token=([a-f0-9]{64})/i);
  expect(match).toBeTruthy();
  return match[1];
}

function extractAuthCookieValue(setCookieHeaders) {
  const cookieHeader = (setCookieHeaders || []).find((c) =>
    c.startsWith(`${COOKIE_NAME}=`)
  );
  expect(cookieHeader).toBeTruthy();
  return cookieHeader.split(';')[0];
}

function signStripeEvent(eventPayload, secret = TEST_WEBHOOK_SECRET) {
  const payload =
    typeof eventPayload === 'string'
      ? eventPayload
      : JSON.stringify(eventPayload);
  const signature = Stripe.webhooks.generateTestHeaderString({
    payload,
    secret
  });
  return { payload, signature };
}

function buildValidBackupSqliteBuffer() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmc-p4-r2-test-'));
  const dbPath = path.join(tempDir, 'backup.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE schema_migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE);
      CREATE TABLE bookings (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id), status TEXT);
      CREATE TABLE payments (id INTEGER PRIMARY KEY, booking_id INTEGER REFERENCES bookings(id), amount_pence INTEGER);
      INSERT INTO schema_migrations (filename, applied_at) VALUES ('005_payments_auth_tokens_and_ops.sql', '2026-01-01T00:00:00Z');
      INSERT INTO users (id, email) VALUES (1, 'client@example.co.uk');
      INSERT INTO bookings (id, user_id, status) VALUES (1, 1, 'confirmed');
      INSERT INTO payments (id, booking_id, amount_pence) VALUES (1, 1, 14400);
    `);
  } finally {
    db.close();
  }

  try {
    const buffer = fs.readFileSync(dbPath);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    return { buffer, sha256 };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

describe('Phase 4: Auth Recovery, Stripe Checkout/Webhooks, Resend, R2 & Scheduler', () => {
  let app;
  let savedEnv;

  beforeEach(() => {
    savedEnv = {
      NODE_ENV: process.env.NODE_ENV,
      PAYMENT_PROVIDER: process.env.PAYMENT_PROVIDER,
      STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
      STRIPE_PUBLISHABLE_KEY: process.env.STRIPE_PUBLISHABLE_KEY,
      STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET,
      EMAIL_PROVIDER: process.env.EMAIL_PROVIDER,
      RESEND_API_KEY: process.env.RESEND_API_KEY,
      EMAIL_FROM: process.env.EMAIL_FROM,
      EMAIL_REPLY_TO: process.env.EMAIL_REPLY_TO
    };
    clearCapturedTestEmails();
    setEmailFetchImpl(null);
    setPaymentProviderForTest(null);
    stopReminderScheduler();
    initDb(':memory:');
    runSeed();
    app = createApp();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    stopReminderScheduler();
    setPaymentProviderForTest(null);
    setEmailFetchImpl(null);
    clearCapturedTestEmails();
    closeDb();

    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  // =========================================================================
  // Guide Sec. 7 Scenario 5: Auth Recovery, Email Verification & Guest Claim OTP
  // =========================================================================
  describe('Scenario 5: Auth Recovery, Email Verification & Guest Claim OTP', () => {
    it('forgot-password returns uniform 200, sends email only for active accounts, and enforces 60s cooldown', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-06-15T10:00:00.000Z'));

      // Invalid email format rejected with 400
      const badEmailRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'not-an-email' });
      expect(badEmailRes.status).toBe(400);
      expect(badEmailRes.body.error.code).toBe('VALIDATION_ERROR');

      // Non-existent email returns uniform 200 without sending email
      const unknownRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'nobody.at.all@example.co.uk' });
      expect(unknownRes.status).toBe(200);
      expect(unknownRes.body.ok).toBe(true);
      expect(getCapturedTestEmails()).toHaveLength(0);

      // Inactive account returns uniform 200 without sending email
      const inactiveCust = userModel.findByEmail('priya.sharma@example.co.uk');
      userModel.updateUser(inactiveCust.id, { is_active: 0 });
      const inactiveRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'priya.sharma@example.co.uk' });
      expect(inactiveRes.status).toBe(200);
      expect(inactiveRes.body).toEqual(unknownRes.body);
      expect(getCapturedTestEmails()).toHaveLength(0);

      // Active account receives password_reset email with 6-digit OTP (100000-999999); DB stores hash only
      const activeRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'oliver.bennett@example.co.uk' });
      expect(activeRes.status).toBe(200);
      expect(activeRes.body).toEqual(unknownRes.body);

      const firstEmails = getCapturedTestEmails().filter(
        (e) => e.type === 'password_reset'
      );
      expect(firstEmails).toHaveLength(1);
      expect(firstEmails[0].text).not.toContain('mode=reset&token=');
      const firstOtp = extractSixDigitOtp(firstEmails[0]);
      expect(Number(firstOtp)).toBeGreaterThanOrEqual(100_000);
      expect(Number(firstOtp)).toBeLessThanOrEqual(999_999);

      const tokenRow = queryGet(
        "SELECT * FROM auth_tokens WHERE purpose = 'password_reset' AND lower(email) = ?",
        ['oliver.bennett@example.co.uk']
      );
      expect(tokenRow).toBeTruthy();
      expect(tokenRow.token_hash).toBe(authTokenModel.hashToken(firstOtp));
      expect(tokenRow.token_hash).not.toBe(firstOtp);

      // Second request within 60s returns uniform 200 and silently skips email
      vi.advanceTimersByTime(30_000);
      const cooldownRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'oliver.bennett@example.co.uk' });
      expect(cooldownRes.status).toBe(200);
      expect(cooldownRes.body).toEqual(unknownRes.body);
      expect(
        getCapturedTestEmails().filter((e) => e.type === 'password_reset')
      ).toHaveLength(1);

      // After 60s cooldown, a new reset email is sent and old OTP is invalidated
      vi.advanceTimersByTime(31_000);
      const afterCooldownRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'oliver.bennett@example.co.uk' });
      expect(afterCooldownRes.status).toBe(200);
      const secondEmails = getCapturedTestEmails().filter(
        (e) => e.type === 'password_reset'
      );
      expect(secondEmails).toHaveLength(2);
      const secondOtp = extractSixDigitOtp(secondEmails[1]);
      expect(secondOtp).toMatch(/^\d{6}$/);
    });

    it('reset-password rejects invalid, expired (>10m), weak, and reused 6-digit OTPs; valid reset updates password and revokes prior JWTs', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-06-15T10:00:00.000Z'));

      const priorLogin = await loginAs(app, 'oliver.bennett@example.co.uk');
      const priorJwt = priorLogin.token;

      // Request reset 6-digit OTP
      const reqRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'oliver.bennett@example.co.uk' });
      expect(reqRes.status).toBe(200);
      const resetOtp = extractSixDigitOtp(
        getCapturedTestEmails().find((e) => e.type === 'password_reset')
      );

      // Rejects weak password before consuming OTP attempts
      const weakPassRes = await request(app)
        .post('/api/auth/reset-password')
        .send({
          email: 'oliver.bennett@example.co.uk',
          otp: resetOtp,
          new_password: 'short'
        });
      expect(weakPassRes.status).toBe(400);
      expect(weakPassRes.body.error.code).toBe('WEAK_PASSWORD');

      // Rejects invalid OTP
      const wrongOtp = resetOtp === '100000' ? '999999' : '100000';
      const invalidOtpRes = await request(app)
        .post('/api/auth/reset-password')
        .send({
          email: 'oliver.bennett@example.co.uk',
          otp: wrongOtp,
          new_password: 'NewStrongPassword2026!'
        });
      expect(invalidOtpRes.status).toBe(400);
      expect(invalidOtpRes.body.error.code).toBe('INVALID_OR_EXPIRED_OTP');

      // Rejects expired OTP (> 10 minutes)
      vi.advanceTimersByTime(11 * 60 * 1000);
      const expiredRes = await request(app)
        .post('/api/auth/reset-password')
        .send({
          email: 'oliver.bennett@example.co.uk',
          otp: resetOtp,
          new_password: 'NewStrongPassword2026!'
        });
      expect(expiredRes.status).toBe(400);
      expect(expiredRes.body.error.code).toBe('INVALID_OR_EXPIRED_OTP');

      // Request a fresh 6-digit OTP and perform valid reset
      const reqRes2 = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'oliver.bennett@example.co.uk' });
      expect(reqRes2.status).toBe(200);
      const freshOtp = extractSixDigitOtp(
        getCapturedTestEmails()
          .filter((e) => e.type === 'password_reset')
          .pop()
      );

      const newPassword = 'OliverResetStrong2026!';
      const validResetRes = await request(app)
        .post('/api/auth/reset-password')
        .send({
          email: 'oliver.bennett@example.co.uk',
          otp: freshOtp,
          new_password: newPassword
        });
      expect(validResetRes.status).toBe(200);
      expect(validResetRes.body.ok).toBe(true);

      // Prior JWT is immediately revoked via token_version bump
      const staleJwtRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${priorJwt}`);
      expect(staleJwtRes.status).toBe(401);

      // Reusing the same reset OTP fails with 400
      const reuseRes = await request(app)
        .post('/api/auth/reset-password')
        .send({
          email: 'oliver.bennett@example.co.uk',
          otp: freshOtp,
          new_password: 'AnotherStrongPassword2026!'
        });
      expect(reuseRes.status).toBe(400);
      expect(reuseRes.body.error.code).toBe('INVALID_OR_EXPIRED_OTP');

      // Old password fails login, new password succeeds
      const oldPassLogin = await request(app)
        .post('/api/auth/login')
        .send({
          email: 'oliver.bennett@example.co.uk',
          password: 'LondonClean2026!'
        });
      expect(oldPassLogin.status).toBe(401);

      const newPassLogin = await loginAs(
        app,
        'oliver.bennett@example.co.uk',
        newPassword
      );
      expect(newPassLogin.token).toBeTruthy();
    });

    it('change-password works across customer, cleaner, and manager; rejects wrong current password; bumps token_version and returns working refreshed JWT/cookie', async () => {
      const accounts = [
        {
          role: 'customer',
          email: 'oliver.bennett@example.co.uk',
          newPassword: 'CustomerChanged2026!'
        },
        {
          role: 'cleaner',
          email: 'amelia.clark@thamesmayfair.co.uk',
          newPassword: 'CleanerChanged2026!'
        },
        {
          role: 'manager',
          email: 'manager@thamesmayfair.co.uk',
          newPassword: 'ManagerChanged2026!'
        }
      ];

      for (const acct of accounts) {
        const login = await loginAs(app, acct.email);
        const oldToken = login.token;

        // Wrong current password rejected with 401
        const wrongCurrentRes = await request(app)
          .post('/api/auth/change-password')
          .set('Authorization', `Bearer ${oldToken}`)
          .send({
            currentPassword: 'WrongCurrentPassword2026!',
            newPassword: acct.newPassword
          });
        expect(wrongCurrentRes.status).toBe(401);
        expect(wrongCurrentRes.body.error.code).toBe('INVALID_CREDENTIALS');

        // Reusing current password rejected with 400 PASSWORD_REUSE
        const reuseCurrentRes = await request(app)
          .post('/api/auth/change-password')
          .set('Authorization', `Bearer ${oldToken}`)
          .send({
            currentPassword: 'LondonClean2026!',
            newPassword: 'LondonClean2026!'
          });
        expect(reuseCurrentRes.status).toBe(400);
        expect(reuseCurrentRes.body.error.code).toBe('PASSWORD_REUSE');

        // Valid change-password succeeds
        const changeRes = await request(app)
          .post('/api/auth/change-password')
          .set('Authorization', `Bearer ${oldToken}`)
          .send({
            currentPassword: 'LondonClean2026!',
            newPassword: acct.newPassword
          });
        expect(changeRes.status).toBe(200);
        expect(changeRes.body.ok).toBe(true);
        expect(changeRes.body.user.role).toBe(acct.role);
        expect(changeRes.body.token).toBeTruthy();

        // Old JWT immediately returns 401
        const oldJwtMe = await request(app)
          .get('/api/auth/me')
          .set('Authorization', `Bearer ${oldToken}`);
        expect(oldJwtMe.status).toBe(401);

        // Returned Bearer token works
        const newJwtMe = await request(app)
          .get('/api/auth/me')
          .set('Authorization', `Bearer ${changeRes.body.token}`);
        expect(newJwtMe.status).toBe(200);
        expect(newJwtMe.body.user.email).toBe(acct.email);

        // Returned Set-Cookie works
        const cookiePair = extractAuthCookieValue(changeRes.headers['set-cookie']);
        const cookieMe = await request(app)
          .get('/api/auth/me')
          .set('Cookie', cookiePair);
        expect(cookieMe.status).toBe(200);
        expect(cookieMe.body.user.email).toBe(acct.email);

        // New password works for login
        await loginAs(app, acct.email, acct.newPassword);
      }
    });

    it('verify-email/request + confirm enforces 60s cooldown, burns OTP after 5 wrong attempts, rejects expired/reused OTP, and sets users.email_verified_at & is_verified', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-06-15T12:00:00.000Z'));

      const email = 'verify.customer@example.co.uk';
      const unverifiedUser = userModel.createUser({
        email,
        passwordHash: bcrypt.hashSync('VerifyStrongPass2026!', 10),
        role: 'customer',
        fullName: 'Verify Customer',
        emailVerifiedAt: null,
        isVerified: false
      });
      expect(unverifiedUser.email_verified_at).toBeNull();
      expect(unverifiedUser.is_verified).toBe(0);
      const token = signToken(unverifiedUser);

      // 1. Request OTP -> sends email_verify email
      const req1 = await request(app)
        .post('/api/auth/verify-email/request')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(req1.status).toBe(200);
      expect(req1.body.ok).toBe(true);
      const otp1 = extractSixDigitOtp(
        getCapturedTestEmails().find((e) => e.type === 'email_verify')
      );

      // 2. Cooldown within 60s -> 429 COOLDOWN_ACTIVE
      vi.advanceTimersByTime(15_000);
      const reqCooldown = await request(app)
        .post('/api/auth/verify-email/request')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(reqCooldown.status).toBe(429);
      expect(reqCooldown.body.error.code).toBe('COOLDOWN_ACTIVE');
      expect(Number(reqCooldown.headers['retry-after'])).toBeGreaterThan(0);

      // 3. Wrong OTP increments attempts and burns token on 5th failure
      const wrongCode = otp1 === '000000' ? '111111' : '000000';
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        const badRes = await request(app)
          .post('/api/auth/verify-email/confirm')
          .set('Authorization', `Bearer ${token}`)
          .send({ otp: wrongCode });
        expect(badRes.status).toBe(400);
        expect(badRes.body.error.code).toBe('INVALID_OR_EXPIRED_OTP');
      }

      const fifthBadRes = await request(app)
        .post('/api/auth/verify-email/confirm')
        .set('Authorization', `Bearer ${token}`)
        .send({ otp: wrongCode });
      expect(fifthBadRes.status).toBe(400);
      expect(fifthBadRes.body.error.code).toBe('OTP_ATTEMPTS_EXCEEDED');

      // Token is burned: even the original valid otp1 is now rejected
      const burnedRes = await request(app)
        .post('/api/auth/verify-email/confirm')
        .set('Authorization', `Bearer ${token}`)
        .send({ otp: otp1 });
      expect(burnedRes.status).toBe(400);
      expect(burnedRes.body.error.code).toBe('INVALID_OR_EXPIRED_OTP');

      // 4. Advance > 60s, request fresh OTP, let it expire (> 15m)
      vi.advanceTimersByTime(50_000);
      const req2 = await request(app)
        .post('/api/auth/verify-email/request')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(req2.status).toBe(200);
      const otp2 = extractSixDigitOtp(
        getCapturedTestEmails()
          .filter((e) => e.type === 'email_verify')
          .pop()
      );

      vi.advanceTimersByTime(16 * 60 * 1000);
      const expiredRes = await request(app)
        .post('/api/auth/verify-email/confirm')
        .set('Authorization', `Bearer ${token}`)
        .send({ otp: otp2 });
      expect(expiredRes.status).toBe(400);
      expect(expiredRes.body.error.code).toBe('INVALID_OR_EXPIRED_OTP');

      // 5. Request fresh OTP and confirm -> sets users.email_verified_at
      const req3 = await request(app)
        .post('/api/auth/verify-email/request')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(req3.status).toBe(200);
      const otp3 = extractSixDigitOtp(
        getCapturedTestEmails()
          .filter((e) => e.type === 'email_verify')
          .pop()
      );

      const confirmRes = await request(app)
        .post('/api/auth/verify-email/confirm')
        .set('Authorization', `Bearer ${token}`)
        .send({ otp: otp3 });
      expect(confirmRes.status).toBe(200);
      expect(confirmRes.body.ok).toBe(true);
      expect(confirmRes.body.user.email_verified_at).toBeTruthy();

      const dbUser = userModel.findByEmail(email);
      expect(dbUser.email_verified_at).toBeTruthy();
      expect(dbUser.is_verified).toBe(1);

      // Reusing otp3 is rejected
      const reuseRes = await request(app)
        .post('/api/auth/verify-email/confirm')
        .set('Authorization', `Bearer ${token}`)
        .send({ otp: otp3 });
      expect(reuseRes.status).toBe(400);
      expect(reuseRes.body.error.code).toBe('INVALID_OR_EXPIRED_OTP');

      // Requesting verification again returns alreadyVerified: true
      const alreadyRes = await request(app)
        .post('/api/auth/verify-email/request')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(alreadyRes.status).toBe(200);
      expect(alreadyRes.body.alreadyVerified).toBe(true);
    });

    it('claim-guest rejects missing, wrong/exhausted, expired, reused, and mismatched-reference OTPs, and succeeds with valid guest_claim_otp', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-06-15T14:00:00.000Z'));

      const guestEmail = 'charlotte.hughes@example.co.uk';
      const refCode = 'TMC-2026-1008';

      // Create a second guest booking for the same email to verify reference scoping
      const slot = dateHoursAhead(72);
      const secondGuestRes = await request(app).post('/api/public/bookings').send({
        serviceSlug: 'house',
        bedrooms: 2,
        bathrooms: 1,
        addressLine1: '22 Eaton Square',
        postcode: 'SW1W 9DH',
        scheduledDate: slot.scheduledDate,
        scheduledTime: slot.scheduledTime,
        guestName: 'Charlotte Hughes',
        guestEmail,
        guestPhone: '+44 7700 900888',
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvc: '424'
      });
      expect(secondGuestRes.status).toBe(201);
      const otherRefCode = secondGuestRes.body.booking.reference_code;

      const regRes = await request(app).post('/api/auth/register').send({
        email: guestEmail,
        password: 'CharlotteStrong2026!',
        full_name: 'Charlotte Hughes'
      });
      expect(regRes.status).toBe(201);
      expect(regRes.body.requiresVerification).toBe(true);
      const verifyOtp = extractSixDigitOtp(
        getCapturedTestEmails()
          .filter((e) => e.type === 'email_verify' && e.to === guestEmail)
          .pop()
      );
      const verifyRes = await request(app)
        .post('/api/auth/verify-email')
        .send({ email: guestEmail, otp: verifyOtp });
      expect(verifyRes.status).toBe(200);
      const token = verifyRes.body.token;

      // Missing OTP -> 400 OTP_REQUIRED
      const missingOtpRes = await request(app)
        .post('/api/auth/claim-guest')
        .set('Authorization', `Bearer ${token}`)
        .send({ reference_code: refCode, email: guestEmail });
      expect(missingOtpRes.status).toBe(400);
      expect(missingOtpRes.body.error.code).toBe('OTP_REQUIRED');

      // Request OTP for refCode
      const req1 = await request(app)
        .post('/api/auth/claim-guest/request-otp')
        .set('Authorization', `Bearer ${token}`)
        .send({ reference_code: refCode, email: guestEmail });
      expect(req1.status).toBe(200);
      const otp1 = extractSixDigitOtp(
        getCapturedTestEmails().find((e) => e.type === 'guest_claim_otp')
      );

      // Mismatched reference code -> cannot use refCode's OTP for otherRefCode
      const mismatchRefRes = await request(app)
        .post('/api/auth/claim-guest')
        .set('Authorization', `Bearer ${token}`)
        .send({ reference_code: otherRefCode, email: guestEmail, otp: otp1 });
      expect(mismatchRefRes.status).toBe(400);
      expect(mismatchRefRes.body.error.code).toBe('INVALID_OR_EXPIRED_OTP');

      // Exhaust 5 wrong attempts -> burns OTP
      const badOtp = otp1 === '000000' ? '999999' : '000000';
      for (let i = 1; i <= 4; i += 1) {
        const r = await request(app)
          .post('/api/auth/claim-guest')
          .set('Authorization', `Bearer ${token}`)
          .send({ reference_code: refCode, email: guestEmail, otp: badOtp });
        expect(r.status).toBe(400);
        expect(r.body.error.code).toBe('INVALID_OR_EXPIRED_OTP');
      }
      const fifth = await request(app)
        .post('/api/auth/claim-guest')
        .set('Authorization', `Bearer ${token}`)
        .send({ reference_code: refCode, email: guestEmail, otp: badOtp });
      expect(fifth.status).toBe(400);
      expect(fifth.body.error.code).toBe('OTP_ATTEMPTS_EXCEEDED');

      // Advance > 60s -> request OTP -> expire (> 15m) -> rejected
      vi.advanceTimersByTime(61_000);
      const req2 = await request(app)
        .post('/api/auth/claim-guest/request-otp')
        .set('Authorization', `Bearer ${token}`)
        .send({ reference_code: refCode });
      expect(req2.status).toBe(200);
      const otp2 = extractSixDigitOtp(
        getCapturedTestEmails()
          .filter((e) => e.type === 'guest_claim_otp')
          .pop()
      );

      vi.advanceTimersByTime(16 * 60 * 1000);
      const expiredClaimRes = await request(app)
        .post('/api/auth/claim-guest')
        .set('Authorization', `Bearer ${token}`)
        .send({ reference_code: refCode, otp: otp2 });
      expect(expiredClaimRes.status).toBe(400);
      expect(expiredClaimRes.body.error.code).toBe('INVALID_OR_EXPIRED_OTP');

      // Request valid OTP and claim booking
      const req3 = await request(app)
        .post('/api/auth/claim-guest/request-otp')
        .set('Authorization', `Bearer ${token}`)
        .send({ reference_code: refCode });
      expect(req3.status).toBe(200);
      const otp3 = extractSixDigitOtp(
        getCapturedTestEmails()
          .filter((e) => e.type === 'guest_claim_otp')
          .pop()
      );

      const claimRes = await request(app)
        .post('/api/auth/claim-guest')
        .set('Authorization', `Bearer ${token}`)
        .send({ reference_code: refCode, email: guestEmail, otp: otp3 });
      expect(claimRes.status).toBe(200);
      expect(claimRes.body.claimedCount).toBe(1);
      expect(claimRes.body.bookings[0].reference_code).toBe(refCode);
      expect(claimRes.body.bookings[0].customer_id).toBe(regRes.body.user.id);
      expect(claimRes.body.bookings[0].is_guest).toBe(false);

      // Reusing otp3 is rejected
      const reuseRes = await request(app)
        .post('/api/auth/claim-guest')
        .set('Authorization', `Bearer ${token}`)
        .send({ reference_code: refCode, otp: otp3 });
      expect(reuseRes.status).toBe(400);
      expect(reuseRes.body.error.code).toBe('INVALID_OR_EXPIRED_OTP');
    });

    it('blocks disposable emails on signup, blocks unverified login (403), verifies via 6-digit OTP, then allows login and 6-digit OTP password reset', async () => {
      // 1. Disposable / burner domains rejected on signup
      for (const badDomain of [
        'mailinator.com',
        'tempmail.com',
        'guerrillamail.com',
        '10minutemail.com'
      ]) {
        const badReg = await request(app).post('/api/auth/register').send({
          email: `burner@${badDomain}`,
          password: 'ValidStrongPassword2026!',
          full_name: 'Burner User'
        });
        expect(badReg.status).toBe(400);
        expect(badReg.body.error.code).toBe('DISPOSABLE_EMAIL_NOT_ALLOWED');
      }

      // 2. Valid signup creates unverified user (is_verified = 0), sends 6-digit OTP, returns NO token/cookie
      const userEmail = 'real.customer@example.co.uk';
      const initialPassword = 'InitialStrongPassword2026!';
      const regRes = await request(app).post('/api/auth/register').send({
        email: userEmail,
        password: initialPassword,
        full_name: 'Real Customer'
      });
      expect(regRes.status).toBe(201);
      expect(regRes.body.requiresVerification).toBe(true);
      expect(regRes.body.token).toBeUndefined();
      expect(regRes.headers['set-cookie']).toBeUndefined();
      expect(regRes.body.user.is_verified).toBe(0);
      expect(regRes.body.user.email_verified_at).toBeNull();

      const signupOtp = extractSixDigitOtp(
        getCapturedTestEmails()
          .filter((e) => e.type === 'email_verify' && e.to === userEmail)
          .pop()
      );
      expect(Number(signupOtp)).toBeGreaterThanOrEqual(100_000);
      expect(Number(signupOtp)).toBeLessThanOrEqual(999_999);

      // 3. Unverified user login blocked with 403 EMAIL_NOT_VERIFIED and sends a fresh 6-digit OTP
      const blockedLoginRes = await request(app).post('/api/auth/login').send({
        email: userEmail,
        password: initialPassword
      });
      expect(blockedLoginRes.status).toBe(403);
      expect(blockedLoginRes.body.error.code).toBe('EMAIL_NOT_VERIFIED');
      expect(blockedLoginRes.body.error.details.detail).toBe('EMAIL_NOT_VERIFIED');
      expect(blockedLoginRes.body.error.details.requiresVerification).toBe(true);
      expect(blockedLoginRes.headers['set-cookie']).toBeUndefined();

      const verifyEmailsAfterBlockedLogin = getCapturedTestEmails().filter(
        (e) => e.type === 'email_verify' && e.to === userEmail
      );
      expect(verifyEmailsAfterBlockedLogin).toHaveLength(2);
      const freshLoginOtp = extractSixDigitOtp(verifyEmailsAfterBlockedLogin[1]);

      // 4. Verify email with the fresh 6-digit OTP -> marks is_verified = 1 and issues HTTP-only cookie + token
      const verifyRes = await request(app)
        .post('/api/auth/verify-email')
        .send({ email: userEmail, otp: freshLoginOtp });
      expect(verifyRes.status).toBe(200);
      expect(verifyRes.body.ok).toBe(true);
      expect(verifyRes.body.token).toBeTruthy();
      expect(verifyRes.body.user.is_verified).toBe(1);
      expect(verifyRes.body.user.email_verified_at).toBeTruthy();
      extractAuthCookieValue(verifyRes.headers['set-cookie']);

      // 5. Login now succeeds (200)
      const verifiedLogin = await loginAs(app, userEmail, initialPassword);
      expect(verifiedLogin.token).toBeTruthy();
      extractAuthCookieValue(verifiedLogin.setCookie);

      // 6. Forgot-password sends 6-digit OTP -> reset-password succeeds -> login with new password succeeds
      const forgotRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: userEmail });
      expect(forgotRes.status).toBe(200);

      const resetEmail = getCapturedTestEmails()
        .filter((e) => e.type === 'password_reset' && e.to === userEmail)
        .pop();
      expect(resetEmail).toBeTruthy();
      expect(resetEmail.text).not.toContain('mode=reset&token=');
      const resetOtp = extractSixDigitOtp(resetEmail);

      const updatedPassword = 'UpdatedStrongPassword2026!';
      const resetRes = await request(app)
        .post('/api/auth/reset-password')
        .send({
          email: userEmail,
          otp: resetOtp,
          new_password: updatedPassword
        });
      expect(resetRes.status).toBe(200);
      expect(resetRes.body.ok).toBe(true);

      const oldLoginAfterReset = await request(app).post('/api/auth/login').send({
        email: userEmail,
        password: initialPassword
      });
      expect(oldLoginAfterReset.status).toBe(401);

      const newLoginAfterReset = await loginAs(app, userEmail, updatedPassword);
      expect(newLoginAfterReset.token).toBeTruthy();
    });
  });

  // =========================================================================
  // Guide Sec. 7 Scenario 6: Stripe Checkout, Webhooks & Reconciliation
  // =========================================================================
  describe('Scenario 6: Stripe Checkout, Webhook Verification & Replay Idempotency', () => {
    function installMockStripeProvider(overrides = {}) {
      let seq = 0;
      const provider = {
        mode: 'stripe',
        async createCheckoutSession({ booking, amountPence, currency }) {
          seq += 1;
          return {
            provider: 'stripe',
            checkoutSessionId: `cs_test_session_${seq}`,
            checkoutUrl: `https://checkout.stripe.com/c/pay/cs_test_session_${seq}`,
            paymentIntentId: null,
            paymentIntentStatus: 'unpaid',
            amountPence,
            currency: String(currency || 'gbp').toUpperCase()
          };
        },
        async refundPayment({ payment, amountPence, reason }) {
          const refundedAmountPence =
            Number(payment.refunded_amount_pence || 0) + Number(amountPence);
          return {
            providerRefundId: `re_test_api_${Date.now()}`,
            refundIncrementPence: Number(amountPence),
            refundedAmountPence,
            status:
              refundedAmountPence >= Number(payment.amount_pence)
                ? 'refunded'
                : 'partially_refunded',
            refundReason: reason,
            refundedAt: new Date().toISOString()
          };
        },
        async retrieveCheckoutSession(sessionId) {
          return {
            id: sessionId,
            status: 'open',
            payment_status: 'unpaid',
            payment_intent: null
          };
        },
        async retrievePaymentIntent(piId) {
          return {
            id: piId,
            status: 'requires_payment_method'
          };
        },
        ...overrides
      };
      setPaymentProviderForTest(provider);
      return provider;
    }

    it('validatePaymentConfig and SimulatedStripeProvider fail fast in staging and production', () => {
      for (const deployedEnv of ['staging', 'production']) {
        expect(() =>
          validatePaymentConfig({ PAYMENT_PROVIDER: 'simulated' }, deployedEnv)
        ).toThrow(/forbidden/i);

        expect(() =>
          validatePaymentConfig(
            {
              PAYMENT_PROVIDER: 'stripe',
              STRIPE_SECRET_KEY: 'sk_test_replace_me',
              STRIPE_WEBHOOK_SECRET: 'whsec_test_real_123456'
            },
            deployedEnv
          )
        ).toThrow(/STRIPE_SECRET_KEY/i);

        expect(() =>
          validatePaymentConfig(
            {
              PAYMENT_PROVIDER: 'stripe',
              STRIPE_SECRET_KEY: 'sk_live_valid_key_123456',
              STRIPE_WEBHOOK_SECRET: 'whsec_replace_me'
            },
            deployedEnv
          )
        ).toThrow(/STRIPE_WEBHOOK_SECRET/i);

        const validCfg = validatePaymentConfig(
          {
            PAYMENT_PROVIDER: 'stripe',
            STRIPE_SECRET_KEY: 'sk_live_valid_key_123456',
            STRIPE_PUBLISHABLE_KEY: 'pk_live_valid_key_123456',
            STRIPE_WEBHOOK_SECRET: 'whsec_live_valid_key_123456'
          },
          deployedEnv
        );
        expect(validCfg.paymentProvider).toBe('stripe');

        process.env.NODE_ENV = deployedEnv;
        try {
          expect(() => new SimulatedStripeProvider()).toThrow(
            /SimulatedStripeProvider is forbidden/i
          );
          expect(() => getPaymentProvider()).toThrow(/STRIPE_SECRET_KEY|forbidden/i);
        } finally {
          process.env.NODE_ENV = 'test';
        }
      }
    });

    it('Stripe Checkout keeps booking pending until signed webhook settles, rejects bad signatures, and enforces replay idempotency', async () => {
      process.env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
      process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_phase4_publishable_123';
      installMockStripeProvider();

      // Catalog reports stripe mode
      const catalogRes = await request(app).get('/api/public/catalog');
      expect(catalogRes.status).toBe(200);
      expect(catalogRes.body.paymentMode).toBe('stripe');
      expect(catalogRes.body.stripePublishableKey).toBe(
        'pk_test_phase4_publishable_123'
      );

      const oliver = await loginAs(app, 'oliver.bennett@example.co.uk');
      const slot = dateHoursAhead(60);

      // 1. Create booking without card inputs -> returns checkoutUrl & pending booking
      const createRes = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${oliver.token}`)
        .send({
          serviceSlug: 'deep',
          bedrooms: 2,
          bathrooms: 2,
          addressLine1: '14 Grosvenor Square',
          postcode: 'W1K 6LE',
          scheduledDate: slot.scheduledDate,
          scheduledTime: slot.scheduledTime
        });

      expect(createRes.status).toBe(201);
      expect(createRes.body.requiresPaymentRedirect).toBe(true);
      expect(createRes.body.checkoutSessionId).toBe('cs_test_session_1');
      expect(createRes.body.checkoutUrl).toContain('cs_test_session_1');
      expect(createRes.body.booking.status).toBe('pending');
      expect(createRes.body.payment.status).toBe('pending');
      expect(createRes.body.payment.provider).toBe('stripe');
      expect(createRes.body.payment.provider_checkout_session_id).toBe(
        'cs_test_session_1'
      );

      const bookingId = createRes.body.booking.id;
      const paymentId = createRes.body.payment.id;

      // Zero confirmation emails dispatched before webhook settles!
      expect(
        getCapturedTestEmails().filter((e) => e.type === 'booking_confirmed')
      ).toHaveLength(0);

      // Checkout status endpoint reports unsettled
      const preStatusRes = await request(app).get(
        '/api/public/bookings/checkout-status?session_id=cs_test_session_1'
      );
      expect(preStatusRes.status).toBe(200);
      expect(preStatusRes.body).toEqual({
        reference_code: createRes.body.booking.reference_code,
        booking_status: 'pending',
        payment_status: 'pending',
        settled: false
      });

      const checkoutCompletedEvent = {
        id: 'evt_checkout_completed_1',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_test_session_1',
            payment_status: 'paid',
            payment_intent: 'pi_test_settled_1',
            metadata: {
              booking_id: String(bookingId),
              reference_code: createRes.body.booking.reference_code
            }
          }
        }
      };

      // 2. Reject missing, malformed, and tampered stripe-signature
      const rawBody = JSON.stringify(checkoutCompletedEvent);

      const missingSigRes = await request(app)
        .post('/api/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .send(rawBody);
      expect(missingSigRes.status).toBe(400);
      expect(missingSigRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

      const malformedSigRes = await request(app)
        .post('/api/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', 't=12345,v1=bad_signature')
        .send(rawBody);
      expect(malformedSigRes.status).toBe(400);
      expect(malformedSigRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

      const { signature: validSigForOtherPayload } = signStripeEvent({
        ...checkoutCompletedEvent,
        id: 'evt_tampered_payload'
      });
      const tamperedSigRes = await request(app)
        .post('/api/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', validSigForOtherPayload)
        .send(rawBody);
      expect(tamperedSigRes.status).toBe(400);
      expect(tamperedSigRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

      const wrongSecretSigned = signStripeEvent(
        checkoutCompletedEvent,
        'whsec_wrong_secret_000'
      );
      const wrongSecretRes = await request(app)
        .post('/api/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', wrongSecretSigned.signature)
        .send(wrongSecretSigned.payload);
      expect(wrongSecretRes.status).toBe(400);
      expect(wrongSecretRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

      // Booking is still pending after failed webhook signature attempts
      expect(bookingModel.findBookingById(bookingId).status).toBe('pending');

      // 3. Valid signed checkout.session.completed settles booking & payment
      const validSigned = signStripeEvent(checkoutCompletedEvent);
      const webhookRes = await request(app)
        .post('/api/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', validSigned.signature)
        .send(validSigned.payload);

      expect(webhookRes.status).toBe(200);
      expect(webhookRes.body).toEqual({ received: true });

      const settledBooking = bookingModel.findBookingById(bookingId);
      const settledPayment = paymentModel.findPaymentById(paymentId);
      expect(settledBooking.status).toBe('confirmed');
      expect(settledPayment.status).toBe('succeeded');
      expect(settledPayment.provider_payment_id).toBe('pi_test_settled_1');
      expect(settledPayment.payment_intent_status).toBe('succeeded');
      expect(settledPayment.settled_at).toBeTruthy();

      const webhookEventRow = queryGet(
        'SELECT * FROM payment_webhook_events WHERE provider_event_id = ?',
        ['evt_checkout_completed_1']
      );
      expect(webhookEventRow).toBeTruthy();
      expect(webhookEventRow.status).toBe('processed');
      expect(webhookEventRow.booking_id).toBe(bookingId);
      expect(webhookEventRow.payment_id).toBe(paymentId);

      const bookingEventsAfterFirst = bookingModel.listBookingEvents(bookingId);
      expect(
        bookingEventsAfterFirst.some((ev) => ev.event_type === 'payment_confirmed')
      ).toBe(true);

      const auditAfterFirst = queryAll(
        "SELECT * FROM audit_logs WHERE action = 'payment.webhook_confirmed' AND target_id = ?",
        [String(paymentId)]
      );
      expect(auditAfterFirst).toHaveLength(1);

      const confirmedEmailsAfterFirst = getCapturedTestEmails().filter(
        (e) => e.type === 'booking_confirmed' && e.bookingId === bookingId
      );
      expect(confirmedEmailsAfterFirst).toHaveLength(1);

      const postStatusRes = await request(app).get(
        '/api/public/bookings/checkout-status?session_id=cs_test_session_1'
      );
      expect(postStatusRes.status).toBe(200);
      expect(postStatusRes.body.settled).toBe(true);
      expect(postStatusRes.body.booking_status).toBe('confirmed');
      expect(postStatusRes.body.payment_status).toBe('succeeded');

      // 4. Replay identical provider_event_id -> duplicate: true, zero extra mutations/emails
      const replaySigned = signStripeEvent(checkoutCompletedEvent);
      const replayRes = await request(app)
        .post('/api/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', replaySigned.signature)
        .send(replaySigned.payload);

      expect(replayRes.status).toBe(200);
      expect(replayRes.body).toEqual({ received: true, duplicate: true });
      expect(bookingModel.listBookingEvents(bookingId)).toHaveLength(
        bookingEventsAfterFirst.length
      );
      expect(paymentModel.findPaymentById(paymentId).version).toBe(
        settledPayment.version
      );
      expect(
        queryAll(
          "SELECT * FROM audit_logs WHERE action = 'payment.webhook_confirmed' AND target_id = ?",
          [String(paymentId)]
        )
      ).toHaveLength(1);
      expect(
        getCapturedTestEmails().filter(
          (e) => e.type === 'booking_confirmed' && e.bookingId === bookingId
        )
      ).toHaveLength(1);

      // 5. Unhandled signed event type marks ignored cleanly
      const ignoredSigned = signStripeEvent({
        id: 'evt_unhandled_1',
        type: 'customer.created',
        data: { object: { id: 'cus_123' } }
      });
      const ignoredRes = await request(app)
        .post('/api/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', ignoredSigned.signature)
        .send(ignoredSigned.payload);
      expect(ignoredRes.status).toBe(200);
      expect(ignoredRes.body).toEqual({ received: true, ignored: true });
      expect(
        queryGet(
          'SELECT status FROM payment_webhook_events WHERE provider_event_id = ?',
          ['evt_unhandled_1']
        ).status
      ).toBe('ignored');
    });

    it('handles payment_intent.payment_failed and idempotent charge.refunded webhooks', async () => {
      process.env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
      installMockStripeProvider();

      const priya = await loginAs(app, 'priya.sharma@example.co.uk');
      const slot1 = dateHoursAhead(72);
      const slot2 = dateHoursAhead(96);

      // Booking A: payment_intent.payment_failed
      const failBookingRes = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${priya.token}`)
        .send({
          serviceSlug: 'house',
          bedrooms: 1,
          bathrooms: 1,
          addressLine1: '5 Curzon Street',
          postcode: 'W1J 5HD',
          scheduledDate: slot1.scheduledDate,
          scheduledTime: slot1.scheduledTime
        });
      expect(failBookingRes.status).toBe(201);
      const failBookingId = failBookingRes.body.booking.id;
      const failPaymentId = failBookingRes.body.payment.id;

      // Simulate PaymentIntent ID linked on payment (or matched via metadata)
      const failedSigned = signStripeEvent({
        id: 'evt_pi_failed_1',
        type: 'payment_intent.payment_failed',
        data: {
          object: {
            id: 'pi_failed_test_1',
            metadata: { booking_id: String(failBookingId) },
            last_payment_error: {
              code: 'card_declined',
              message: 'Your card was declined.'
            }
          }
        }
      });

      const failWhRes = await request(app)
        .post('/api/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', failedSigned.signature)
        .send(failedSigned.payload);
      expect(failWhRes.status).toBe(200);
      expect(failWhRes.body).toEqual({ received: true });

      const failedPayment = paymentModel.findPaymentById(failPaymentId);
      const pendingBooking = bookingModel.findBookingById(failBookingId);
      expect(failedPayment.status).toBe('failed');
      expect(failedPayment.payment_intent_status).toBe('failed');
      expect(pendingBooking.status).toBe('pending');
      expect(
        bookingModel
          .listBookingEvents(failBookingId)
          .some((e) => e.event_type === 'payment_failed')
      ).toBe(true);

      // Booking B: settled then charge.refunded (partial -> full -> duplicate replay)
      const refundBookingRes = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${priya.token}`)
        .send({
          serviceSlug: 'house',
          bedrooms: 2,
          bathrooms: 1,
          addressLine1: '9 Mount Street',
          postcode: 'W1K 2TH',
          scheduledDate: slot2.scheduledDate,
          scheduledTime: slot2.scheduledTime
        });
      expect(refundBookingRes.status).toBe(201);
      const refundBookingId = refundBookingRes.body.booking.id;
      const refundPaymentId = refundBookingRes.body.payment.id;
      const session2 = refundBookingRes.body.checkoutSessionId;
      const totalAmount = refundBookingRes.body.payment.amount_pence;

      const settleSigned = signStripeEvent({
        id: 'evt_settle_for_refund_1',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: session2,
            payment_status: 'paid',
            payment_intent: 'pi_for_refund_1',
            metadata: { booking_id: String(refundBookingId) }
          }
        }
      });
      const settleWh = await request(app)
        .post('/api/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', settleSigned.signature)
        .send(settleSigned.payload);
      expect(settleWh.status).toBe(200);

      const partialAmount = Math.floor(totalAmount / 2);
      const remainderAmount = totalAmount - partialAmount;

      const partialRefundEvent = {
        id: 'evt_charge_refunded_partial_1',
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_test_1',
            payment_intent: 'pi_for_refund_1',
            currency: 'gbp',
            amount_refunded: partialAmount,
            refunds: {
              data: [
                {
                  id: 're_stripe_partial_1',
                  amount: partialAmount,
                  currency: 'gbp',
                  status: 'succeeded',
                  reason: 'requested_by_customer'
                }
              ]
            }
          }
        }
      };

      const partialSigned = signStripeEvent(partialRefundEvent);
      const partialRes = await request(app)
        .post('/api/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', partialSigned.signature)
        .send(partialSigned.payload);
      expect(partialRes.status).toBe(200);
      expect(partialRes.body).toEqual({ received: true });

      const afterPartialPayment = paymentModel.findPaymentById(refundPaymentId);
      expect(afterPartialPayment.status).toBe('partially_refunded');
      expect(afterPartialPayment.refunded_amount_pence).toBe(partialAmount);
      expect(paymentModel.listRefundsForPayment(refundPaymentId)).toHaveLength(1);

      // Replay exact same charge.refunded event -> duplicate: true
      const partialReplaySigned = signStripeEvent(partialRefundEvent);
      const partialReplayRes = await request(app)
        .post('/api/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', partialReplaySigned.signature)
        .send(partialReplaySigned.payload);
      expect(partialReplayRes.status).toBe(200);
      expect(partialReplayRes.body).toEqual({ received: true, duplicate: true });
      expect(paymentModel.listRefundsForPayment(refundPaymentId)).toHaveLength(1);

      // Second charge.refunded event containing BOTH old + new refund IDs reconciles idempotently
      const fullRefundSigned = signStripeEvent({
        id: 'evt_charge_refunded_full_2',
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_test_1',
            payment_intent: 'pi_for_refund_1',
            currency: 'gbp',
            amount_refunded: totalAmount,
            refunds: {
              data: [
                {
                  id: 're_stripe_partial_1',
                  amount: partialAmount,
                  currency: 'gbp',
                  status: 'succeeded'
                },
                {
                  id: 're_stripe_final_2',
                  amount: remainderAmount,
                  currency: 'gbp',
                  status: 'succeeded'
                }
              ]
            }
          }
        }
      });
      const fullRefundRes = await request(app)
        .post('/api/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', fullRefundSigned.signature)
        .send(fullRefundSigned.payload);
      expect(fullRefundRes.status).toBe(200);

      const finalPayment = paymentModel.findPaymentById(refundPaymentId);
      expect(finalPayment.status).toBe('refunded');
      expect(finalPayment.refunded_amount_pence).toBe(totalAmount);
      expect(paymentModel.listRefundsForPayment(refundPaymentId)).toHaveLength(2);
    });

    it('POST /api/manager/payments/reconcile reconciles stale pending Stripe payments and rejects non-managers (403)', async () => {
      installMockStripeProvider({
        async retrieveCheckoutSession(sessionId) {
          if (sessionId === 'cs_test_session_1') {
            return {
              id: sessionId,
              status: 'complete',
              payment_status: 'paid',
              payment_intent: {
                id: 'pi_reconciled_paid_1',
                status: 'succeeded'
              }
            };
          }
          return {
            id: sessionId,
            status: 'expired',
            payment_status: 'unpaid',
            payment_intent: null
          };
        }
      });

      const oliver = await loginAs(app, 'oliver.bennett@example.co.uk');
      const amelia = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');
      const manager = await loginAs(app, 'manager@thamesmayfair.co.uk');

      // Non-managers rejected with 403
      for (const nonMgrToken of [oliver.token, amelia.token]) {
        const forbiddenRes = await request(app)
          .post('/api/manager/payments/reconcile')
          .set('Authorization', `Bearer ${nonMgrToken}`)
          .send({});
        expect(forbiddenRes.status).toBe(403);
        expect(forbiddenRes.body.error.code).toBe('FORBIDDEN');
      }

      const slot1 = dateHoursAhead(65);
      const slot2 = dateHoursAhead(85);

      const res1 = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${oliver.token}`)
        .send({
          serviceSlug: 'house',
          bedrooms: 2,
          bathrooms: 1,
          addressLine1: '10 Berkeley Square',
          postcode: 'W1J 6AA',
          scheduledDate: slot1.scheduledDate,
          scheduledTime: slot1.scheduledTime
        });
      expect(res1.status).toBe(201);

      const res2 = await request(app)
        .post('/api/public/bookings')
        .set('Authorization', `Bearer ${oliver.token}`)
        .send({
          serviceSlug: 'house',
          bedrooms: 1,
          bathrooms: 1,
          addressLine1: '12 Berkeley Square',
          postcode: 'W1J 6AA',
          scheduledDate: slot2.scheduledDate,
          scheduledTime: slot2.scheduledTime
        });
      expect(res2.status).toBe(201);

      // Backdate both payments by 20 minutes so default olderThanMinutes=15 picks them up
      execute(
        "UPDATE payments SET created_at = datetime('now', '-20 minutes') WHERE id IN (?, ?)",
        [res1.body.payment.id, res2.body.payment.id]
      );

      const reconcileRes = await request(app)
        .post('/api/manager/payments/reconcile')
        .set('Authorization', `Bearer ${manager.token}`)
        .send({ olderThanMinutes: 15 });

      expect(reconcileRes.status).toBe(200);
      expect(reconcileRes.body.scannedCount).toBe(2);
      expect(reconcileRes.body.settledCount).toBe(1);
      expect(reconcileRes.body.failedCount).toBe(1);
      expect(reconcileRes.body.errorCount).toBe(0);

      const p1 = paymentModel.findPaymentById(res1.body.payment.id);
      const b1 = bookingModel.findBookingById(res1.body.booking.id);
      expect(p1.status).toBe('succeeded');
      expect(p1.provider_payment_id).toBe('pi_reconciled_paid_1');
      expect(p1.reconciled_at).toBeTruthy();
      expect(b1.status).toBe('confirmed');

      const p2 = paymentModel.findPaymentById(res2.body.payment.id);
      const b2 = bookingModel.findBookingById(res2.body.booking.id);
      expect(p2.status).toBe('failed');
      expect(p2.reconciled_at).toBeTruthy();
      expect(b2.status).toBe('pending');
    });
  });

  // =========================================================================
  // Resend Email Service, Cloudflare R2 Client & Reminder Scheduler
  // =========================================================================
  describe('Resend Email, Cloudflare R2 & Reminder Scheduler', () => {
    it('emailService retries transient 5xx/429 responses via setEmailFetchImpl, persists email_deliveries, and never logs raw tokens/OTPs', async () => {
      process.env.EMAIL_PROVIDER = 'resend';
      process.env.RESEND_API_KEY = 're_test_valid_api_key_987654';
      process.env.EMAIL_FROM = 'Thames & Mayfair <onboarding@resend.dev>';

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const observedFetchCalls = [];

      // 1. Retries 429 and 503 then succeeds on attempt 3
      let calls = 0;
      setEmailFetchImpl(async (url, init) => {
        observedFetchCalls.push({ url, init });
        calls += 1;
        if (calls === 1) {
          return new Response('rate limited', { status: 429 });
        }
        if (calls === 2) {
          return new Response('upstream error', { status: 503 });
        }
        return new Response(JSON.stringify({ id: 're_msg_12345' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      });

      const okRes = await sendTransactionalEmail({
        to: 'client@example.co.uk',
        type: 'transactional',
        subject: 'Retry Test',
        text: 'Hello client'
      });
      expect(okRes.ok).toBe(true);
      expect(okRes.status).toBe('sent');
      expect(okRes.attempts).toBe(3);
      expect(okRes.messageId).toBe('re_msg_12345');
      expect(observedFetchCalls[0].url).toBe('https://api.resend.com/emails');
      expect(observedFetchCalls[0].init.headers.Authorization).toBe(
        'Bearer re_test_valid_api_key_987654'
      );
      expect(JSON.parse(observedFetchCalls[0].init.body).from).toBe(
        'Thames & Mayfair <onboarding@resend.dev>'
      );

      const sentRow = queryGet(
        "SELECT * FROM email_deliveries WHERE provider_message_id = 're_msg_12345'"
      );
      expect(sentRow).toBeTruthy();
      expect(sentRow.status).toBe('sent');
      expect(sentRow.attempts).toBe(3);

      // 2. Exhausting retries persists status='failed' and logs [RESEND-ERROR] to console.error
      setEmailFetchImpl(async () => new Response('down', { status: 500 }));
      const failRes = await sendTransactionalEmail({
        to: 'fail@example.co.uk',
        type: 'transactional',
        subject: 'Failure Test',
        text: 'Will fail'
      });
      expect(failRes.ok).toBe(false);
      expect(failRes.status).toBe('failed');
      expect(failRes.attempts).toBe(3);

      const errorText = errorSpy.mock.calls.flat().join('\n');
      expect(errorText).toContain('[RESEND-ERROR]');
      expect(errorText).toContain('Resend HTTP 500: down');
      expect(errorText).not.toContain('re_test_valid_api_key_987654');

      const failedRow = queryGet(
        "SELECT * FROM email_deliveries WHERE recipient_email = 'fail@example.co.uk'"
      );
      expect(failedRow.status).toBe('failed');
      expect(failedRow.attempts).toBe(3);
      expect(failedRow.error_message).toContain('500');

      // 3. Raw reset tokens & OTPs are NEVER logged to console or email_deliveries
      process.env.EMAIL_PROVIDER = 'mock';
      delete process.env.RESEND_API_KEY;
      delete process.env.EMAIL_FROM;
      const secretResetOtp = '482913';
      const secretVerifyOtp = '654321';
      const secretClaimOtp = '918273';

      await sendPasswordResetEmail({
        to: 'secret.check@example.co.uk',
        otp: secretResetOtp
      });
      await sendVerificationOtpEmail({
        to: 'secret.check@example.co.uk',
        otp: secretVerifyOtp
      });
      await sendGuestClaimOtpEmail({
        to: 'secret.check@example.co.uk',
        referenceCode: 'TMC-2026-1008',
        otp: secretClaimOtp
      });

      const loggedText = [
        ...logSpy.mock.calls.flat(),
        ...errorSpy.mock.calls.flat()
      ].join('\n');
      const dbDeliveriesText = JSON.stringify(
        queryAll('SELECT * FROM email_deliveries')
      );
      for (const secretVal of [
        secretResetOtp,
        secretVerifyOtp,
        secretClaimOtp
      ]) {
        expect(loggedText).not.toContain(secretVal);
        expect(dbDeliveriesText).not.toContain(secretVal);
      }
    });

    it('verifies Resend env normalization, custom domain EMAIL_FROM switching without hardcoded reply_to, [RESEND-ERROR] status+body logging, and non-silent forgot-password failure recovery', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      // 1. Railway quote-wrapped / Bearer-prefixed RESEND_API_KEY + EMAIL_FROM without EMAIL_REPLY_TO
      process.env.EMAIL_PROVIDER = '"resend"';
      process.env.RESEND_API_KEY = '"Bearer re_live_invalid_or_quoted_key_12345"';
      process.env.EMAIL_FROM = '"London Cleaning Service <onboarding@resend.dev>"';
      delete process.env.EMAIL_REPLY_TO;

      // Simulate Resend 401 {"message":"API key is invalid","name":"validation_error","statusCode":401}
      const resend401Payload = {
        message: 'API key is invalid',
        name: 'validation_error',
        statusCode: 401
      };
      setEmailFetchImpl(async () =>
        new Response(JSON.stringify(resend401Payload), {
          status: 401,
          headers: { 'Content-Type': 'application/json' }
        })
      );

      // Forgot-password MUST NOT fail silently when Resend rejects the email
      const failedForgotRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'oliver.bennett@example.co.uk' });
      expect(failedForgotRes.status).toBe(502);
      expect(failedForgotRes.body.error.code).toBe('EMAIL_DELIVERY_FAILED');

      // Console error logs exact statusCode + responseBody without leaking the API key
      const errLogs = errorSpy.mock.calls.flat().join('\n');
      expect(errLogs).toContain('[RESEND-ERROR]');
      expect(errLogs).toContain('"statusCode":401');
      expect(errLogs).toContain('API key is invalid');
      expect(errLogs).not.toContain('re_live_invalid_or_quoted_key_12345');

      // Failed delivery invalidated the unsent token so immediate retry after fixing key + switching EMAIL_FROM to custom domain succeeds (no 60s cooldown lock!)
      const sentPayloads = [];
      process.env.RESEND_API_KEY = 're_live_valid_custom_domain_key_67890';
      process.env.EMAIL_FROM =
        'Thames & Mayfair Cleaning <no-reply@thamesmayfair.co.uk>';

      setEmailFetchImpl(async (_url, init) => {
        sentPayloads.push({
          headers: init.headers,
          body: JSON.parse(init.body)
        });
        return new Response(JSON.stringify({ id: 're_msg_custom_domain_1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      });

      const okForgotRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'oliver.bennett@example.co.uk' });
      expect(okForgotRes.status).toBe(200);
      expect(okForgotRes.body.ok).toBe(true);
      expect(okForgotRes.body.message).toContain(
        '6-digit password reset code has been sent'
      );

      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0].headers.Authorization).toBe(
        'Bearer re_live_valid_custom_domain_key_67890'
      );
      expect(sentPayloads[0].body.from).toBe(
        'Thames & Mayfair Cleaning <no-reply@thamesmayfair.co.uk>'
      );
      // reply_to must NOT be hardcoded to support@example.com when EMAIL_REPLY_TO is unset
      expect(sentPayloads[0].body.reply_to).toBeUndefined();

      // Missing or @example.com EMAIL_FROM while EMAIL_PROVIDER=resend fails fast instead of silently mocking or sending from example.com
      process.env.EMAIL_FROM = 'Thames & Mayfair Cleaning <no-reply@example.com>';
      await expect(
        sendPasswordResetEmail({
          to: 'oliver.bennett@example.co.uk',
          otp: '123456'
        })
      ).rejects.toMatchObject({
        statusCode: 502,
        code: 'EMAIL_DELIVERY_FAILED'
      });

      logSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it('r2Client signs AWS SigV4 requests, supports put/get/list/delete with mocked fetch, and verifies SQLite backup checksum & integrity', async () => {
      const signed = signR2Request({
        method: 'PUT',
        url: 'https://acc123.r2.cloudflarestorage.com/london-cleaning-backups/backups/db/test.db',
        body: Buffer.from('hello-r2'),
        accessKeyId: 'AKIA_TEST_KEY',
        secretAccessKey: 'SECRET_TEST_KEY_12345',
        date: new Date('2026-06-15T12:34:56.000Z')
      });

      expect(signed.headers.Authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIA_TEST_KEY\/20260615\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[a-f0-9]{64}$/
      );
      expect(signed.headers['x-amz-date']).toBe('20260615T123456Z');
      expect(signed.headers['x-amz-content-sha256']).toBe(
        crypto.createHash('sha256').update('hello-r2').digest('hex')
      );

      // Mock R2 store with fetchImpl
      const store = new Map();
      const observedRequests = [];
      const mockR2Fetch = async (url, init = {}) => {
        observedRequests.push({ url, method: init.method, headers: init.headers });
        expect(init.headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 /);
        expect(init.headers['x-amz-date']).toMatch(/^\d{8}T\d{6}Z$/);
        expect(init.headers['x-amz-content-sha256']).toMatch(/^[a-f0-9]{64}$/);

        const parsed = new URL(url);
        const key = parsed.pathname.replace(/^\/london-cleaning-backups\/?/, '');

        if (init.method === 'PUT') {
          const bodyBuf = Buffer.isBuffer(init.body)
            ? init.body
            : Buffer.from(init.body || '');
          store.set(key, {
            body: bodyBuf,
            contentType:
              init.headers['Content-Type'] || 'application/octet-stream',
            etag: crypto.createHash('md5').update(bodyBuf).digest('hex')
          });
          return new Response(null, {
            status: 200,
            headers: { ETag: `"${store.get(key).etag}"` }
          });
        }

        if (init.method === 'GET' && parsed.searchParams.get('list-type') === '2') {
          const prefix = parsed.searchParams.get('prefix') || '';
          const items = Array.from(store.entries())
            .filter(([k]) => k.startsWith(prefix))
            .map(
              ([k, v]) => `
              <Contents>
                <Key>${k}</Key>
                <LastModified>2026-06-15T12:00:00.000Z</LastModified>
                <ETag>"${v.etag}"</ETag>
                <Size>${v.body.length}</Size>
              </Contents>`
            )
            .join('');
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>${items}</ListBucketResult>`,
            { status: 200, headers: { 'Content-Type': 'application/xml' } }
          );
        }

        if (init.method === 'GET') {
          const entry = store.get(key);
          if (!entry) return new Response('Not Found', { status: 404 });
          return new Response(entry.body, {
            status: 200,
            headers: {
              'Content-Type': entry.contentType,
              ETag: `"${entry.etag}"`
            }
          });
        }

        if (init.method === 'DELETE') {
          store.delete(key);
          return new Response(null, { status: 204 });
        }

        return new Response('Method Not Allowed', { status: 405 });
      };

      const r2 = createR2Client({
        accountId: 'acc123',
        accessKeyId: 'AKIA_TEST_KEY',
        secretAccessKey: 'SECRET_TEST_KEY_12345',
        bucket: 'london-cleaning-backups',
        fetchImpl: mockR2Fetch
      });

      const { buffer: sqliteBuffer, sha256 } = buildValidBackupSqliteBuffer();
      const dbKey = 'backups/db/cleaning-2026-06-15.db';

      const putRes = await r2.putObject({
        key: dbKey,
        body: sqliteBuffer,
        contentType: 'application/x-sqlite3'
      });
      expect(putRes.status).toBe(200);

      await r2.putObject({
        key: `${dbKey}.sha256`,
        body: `${sha256}  cleaning-2026-06-15.db\n`,
        contentType: 'text/plain'
      });

      const listed = await r2.listObjects({ prefix: 'backups/db/' });
      expect(listed.map((o) => o.key)).toContain(dbKey);

      const got = await r2.getObject({ key: dbKey });
      expect(got.body.equals(sqliteBuffer)).toBe(true);

      // SQLite restore verification checksum & integrity behavior
      const verified = verifyBackupArtifact({
        buffer: sqliteBuffer,
        expectedSha256: sha256
      });
      expect(verified.ok).toBe(true);
      expect(verified.integrity).toBe('ok');
      expect(verified.foreignKeyViolations).toBe(0);
      expect(verified.counts.users).toBe(1);
      expect(verified.counts.bookings).toBe(1);
      expect(verified.counts.payments).toBe(1);

      const r2VerifyResult = await runVerifyRestoreR2({
        r2Client: r2,
        backupPrefix: 'backups'
      });
      expect(r2VerifyResult.ok).toBe(true);
      expect(r2VerifyResult.checksumVerified).toBe(true);
      expect(r2VerifyResult.key).toBe(dbKey);

      // Rejects checksum mismatch
      expect(() =>
        verifyBackupArtifact({
          buffer: sqliteBuffer,
          expectedSha256: '0'.repeat(64)
        })
      ).toThrow(/checksum mismatch/i);

      // Rejects corrupted SQLite bytes
      expect(() =>
        verifyBackupArtifact({
          buffer: Buffer.from('not-a-valid-sqlite-database-file')
        })
      ).toThrow();

      // deleteObject cleans up object
      const delRes = await r2.deleteObject({ key: dbKey });
      expect(delRes.deleted).toBe(true);
      const afterDeleteList = await r2.listObjects({ prefix: 'backups/db/' });
      expect(afterDeleteList.some((o) => o.key === dbKey)).toBe(false);
      expect(observedRequests.length).toBeGreaterThanOrEqual(5);
    });

    it('reminderScheduler manages start/stop lifecycle, re-entrancy guard, and error isolation', async () => {
      expect(getReminderSchedulerState()).toEqual({
        active: false,
        running: false
      });

      // Start and duplicate-start guard
      const started = startReminderScheduler({
        intervalMs: 60_000,
        runFn: async () => ({ sent: 0 }),
        runImmediately: false
      });
      expect(started.started).toBe(true);
      expect(started.alreadyActive).toBe(false);
      expect(getReminderSchedulerState().active).toBe(true);

      const secondStart = startReminderScheduler({ intervalMs: 60_000 });
      expect(secondStart.started).toBe(false);
      expect(secondStart.alreadyActive).toBe(true);

      expect(stopReminderScheduler()).toBe(true);
      expect(stopReminderScheduler()).toBe(false);
      expect(getReminderSchedulerState().active).toBe(false);

      // Re-entrancy guard skips overlapping ticks
      let releaseFirstTick;
      const firstTickGate = new Promise((resolve) => {
        releaseFirstTick = resolve;
      });
      let invocations = 0;
      const tick1Promise = runReminderTick({
        runFn: async () => {
          invocations += 1;
          await firstTickGate;
          return { remindersCreated: 2 };
        }
      });

      expect(getReminderSchedulerState().running).toBe(true);
      const overlappingTick = await runReminderTick({
        runFn: async () => {
          invocations += 1;
          return { remindersCreated: 99 };
        }
      });
      expect(overlappingTick).toEqual({
        skipped: true,
        reason: 'already_running'
      });

      releaseFirstTick();
      const firstTickResult = await tick1Promise;
      expect(firstTickResult).toEqual({
        skipped: false,
        ok: true,
        result: { remindersCreated: 2 }
      });
      expect(invocations).toBe(1);
      expect(getReminderSchedulerState().running).toBe(false);

      // Error isolation: failed tick catches error, logs, and keeps scheduler healthy
      const errorLogger = { error: vi.fn() };
      const failedTick = await runReminderTick({
        runFn: async () => {
          throw new Error('Transient DB lock');
        },
        logger: errorLogger
      });
      expect(failedTick).toEqual({
        skipped: false,
        ok: false,
        error: 'Transient DB lock'
      });
      expect(errorLogger.error).toHaveBeenCalledTimes(1);
      expect(getReminderSchedulerState().running).toBe(false);

      const recoveryTick = await runReminderTick({
        runFn: async () => ({ recovered: true })
      });
      expect(recoveryTick).toEqual({
        skipped: false,
        ok: true,
        result: { recovered: true }
      });
    });
  });
});
