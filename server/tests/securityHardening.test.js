process.env.DB_PATH = ':memory:';

import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, initDb, queryAll, queryGet } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { runSeed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import * as bookingModel from '../src/models/bookingModel.js';
import * as paymentModel from '../src/models/paymentModel.js';
import * as userModel from '../src/models/userModel.js';
import * as auditModel from '../src/models/auditModel.js';
import { COOKIE_NAME, parseDurationMs } from '../src/middleware/auth.js';
import {
  createKeyedRateLimiter,
  createKeyedTracker,
  createRateLimiter
} from '../src/middleware/rateLimit.js';
import { detectImageFormat } from '../src/middleware/upload.js';
import { sanitizeSpreadsheetCell } from '../src/services/exportService.js';
import { signUploadUrl } from '../src/utils/uploadUrls.js';
import {
  clearCapturedTestEmails,
  getCapturedTestEmails
} from '../src/services/emailService.js';

const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

function buildPngChunk(type, payloadBuf) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(payloadBuf.length, 0);
  const crcBuf = Buffer.alloc(4);
  return Buffer.concat([lenBuf, typeBuf, payloadBuf, crcBuf]);
}

function buildPngWithMetadata() {
  const beforeIend = TINY_PNG_BUFFER.subarray(0, TINY_PNG_BUFFER.length - 12);
  const iendChunk = TINY_PNG_BUFFER.subarray(TINY_PNG_BUFFER.length - 12);
  const textChunk = buildPngChunk(
    'tEXt',
    Buffer.from('Comment\0GPS=51.5074,-0.1278;SecretMayfairDoorCode', 'latin1')
  );
  const exifChunk = buildPngChunk(
    'eXIf',
    Buffer.from('Exif\0\0SensitivePngExifGpsData', 'latin1')
  );
  return Buffer.concat([beforeIend, textChunk, exifChunk, iendChunk]);
}

function buildJpegWithExifApp1() {
  const soi = Buffer.from([0xff, 0xd8]);
  // APP0 JFIF segment (kept)
  const app0Data = Buffer.from([
    0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01,
    0x00, 0x00
  ]);
  const app0Len = Buffer.alloc(2);
  app0Len.writeUInt16BE(app0Data.length + 2, 0);
  const app0 = Buffer.concat([Buffer.from([0xff, 0xe0]), app0Len, app0Data]);

  // APP1 EXIF segment (must be stripped)
  const app1Data = Buffer.from('Exif\0\0SecretJpegGpsTag51.5074', 'latin1');
  const app1Len = Buffer.alloc(2);
  app1Len.writeUInt16BE(app1Data.length + 2, 0);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), app1Len, app1Data]);

  // COM segment (must be stripped)
  const comData = Buffer.from('PrivateCameraSerialComment', 'latin1');
  const comLen = Buffer.alloc(2);
  comLen.writeUInt16BE(comData.length + 2, 0);
  const com = Buffer.concat([Buffer.from([0xff, 0xfe]), comLen, comData]);

  // Minimal SOS + scan payload + EOI (kept)
  const sosAndEoi = Buffer.from([
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x11, 0x22,
    0x33, 0xff, 0xd9
  ]);

  return Buffer.concat([soi, app0, app1, com, sosAndEoi]);
}

function futureDateStr(daysAhead = 6) {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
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

function parseCsvRows(csvText) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i += 1) {
    const ch = csvText[i];
    if (inQuotes) {
      if (ch === '"' && csvText[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' && csvText[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  const [headerRow = [], ...dataRows] = rows;
  return dataRows.map((values) => {
    const obj = {};
    headerRow.forEach((h, idx) => {
      obj[h] = values[idx] ?? '';
    });
    return obj;
  });
}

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

async function requestGuestClaimOtpCode(app, token, referenceCode, email) {
  const beforeCount = getCapturedTestEmails().length;
  const otpReqRes = await request(app)
    .post('/api/auth/claim-guest/request-otp')
    .set('Authorization', `Bearer ${token}`)
    .send({
      referenceCode,
      ...(email ? { email } : {})
    });
  expect(otpReqRes.status).toBe(200);

  const captured = getCapturedTestEmails().slice(beforeCount);
  const otpEmail = captured.find((e) => e.type === 'guest_claim_otp');
  expect(otpEmail).toBeTruthy();
  const match = otpEmail.text.match(/\b(\d{6})\b/);
  expect(match).toBeTruthy();
  return match[1];
}

describe('Phase 2 Security Hardening (SEC-1, SEC-2, SEC-4, SEC-6, SEC-7, SEC-8, SEC-9)', () => {
  let app;
  let uploadsBefore;

  beforeEach(() => {
    clearCapturedTestEmails();
    uploadsBefore = new Set(fs.readdirSync(env.uploadsDir));
    initDb(':memory:');
    runSeed();
    app = createApp({ corsOrigins: ['https://londonclean.up.railway.app'] });
  });

  afterEach(() => {
    clearCapturedTestEmails();
    closeDb();
    const currentUploads = fs.readdirSync(env.uploadsDir);
    for (const file of currentUploads) {
      if (file !== '.gitkeep' && !uploadsBefore.has(file)) {
        try {
          fs.unlinkSync(path.join(env.uploadsDir, file));
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  });

  // =========================================================================
  // SEC-2: Photo Auth & Upload Security
  // =========================================================================
  describe('Photo Auth, Ownership Matrix, Magic-Byte Validation & Metadata Stripping (SEC-2)', () => {
    it('enforces signed URL validation, disables /uploads, and enforces full role/ownership matrix on /api/uploads/:filename', async () => {
      const priyaAuth = await loginAs(app, 'priya.sharma@example.co.uk'); // Customer A (owner of TMC-2026-1002)
      const oliverAuth = await loginAs(app, 'oliver.bennett@example.co.uk'); // Customer B
      const ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk'); // Assigned Cleaner
      const marcusAuth = await loginAs(app, 'marcus.okafor@thamesmayfair.co.uk'); // Other Cleaner
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk'); // Manager

      const job = bookingModel.findBookingByReference('TMC-2026-1002');
      expect(job.customer_id).toBe(priyaAuth.user.id);
      expect(job.cleaner_id).toBe(ameliaAuth.user.id);

      // Transition booking to in_progress so completion report satisfies COR-5 state guard
      bookingModel.updateBooking(job.id, { status: 'in_progress' });

      // Upload a completion photo and an internal issue photo for TMC-2026-1002
      const completionRes = await request(app)
        .post(`/api/cleaner/jobs/${job.id}/reports`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .field('reportType', 'completion')
        .field('severity', 'low')
        .field('title', 'Marylebone Completion Proof')
        .attach('photo', TINY_PNG_BUFFER, {
          filename: 'completion.png',
          contentType: 'image/png'
        });
      expect(completionRes.status).toBe(201);

      const issueRes = await request(app)
        .post(`/api/cleaner/jobs/${job.id}/reports`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .field('reportType', 'issue')
        .field('severity', 'high')
        .field('title', 'Internal Security Door Hinge Issue')
        .attach('photo', TINY_PNG_BUFFER, {
          filename: 'issue.png',
          contentType: 'image/png'
        });
      expect(issueRes.status).toBe(201);

      const signedCompletionUrl = completionRes.body.report.photo_url;
      const signedIssueUrl = issueRes.body.report.photo_url;
      expect(signedCompletionUrl).toMatch(
        /^\/api\/uploads\/.+\.png\?exp=\d+&sig=[a-f0-9]{64}$/
      );
      expect(signedIssueUrl).toMatch(
        /^\/api\/uploads\/.+\.png\?exp=\d+&sig=[a-f0-9]{64}$/
      );

      const completionPathname = new URL(
        signedCompletionUrl,
        'http://localhost'
      ).pathname;
      const issuePathname = new URL(signedIssueUrl, 'http://localhost').pathname;
      const completionFilename = path.basename(completionPathname);
      const issueFilename = path.basename(issuePathname);

      // 1. Direct unauthenticated /uploads/<file> -> 404
      const directRes = await request(app).get(`/uploads/${completionFilename}`);
      expect(directRes.status).toBe(404);
      expect(directRes.body.error.code).toBe('FILE_NOT_FOUND');

      // 2. Unsigned unauthenticated /api/uploads/<file> -> 401
      const unauthRes = await request(app).get(completionPathname);
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.body.error.code).toBe('UNAUTHORIZED');

      // 3. Tampered signature -> 403 INVALID_UPLOAD_SIGNATURE
      const tamperedSigUrl = signedCompletionUrl.replace(
        /sig=[a-f0-9]{64}/,
        `sig=${'0'.repeat(64)}`
      );
      const tamperedRes = await request(app).get(tamperedSigUrl);
      expect(tamperedRes.status).toBe(403);
      expect(tamperedRes.body.error.code).toBe('INVALID_UPLOAD_SIGNATURE');

      // 4. Expired signature -> 403 INVALID_UPLOAD_SIGNATURE
      const expiredUrl = signUploadUrl(completionFilename, {
        ttlSeconds: 10,
        nowSec: Math.floor(Date.now() / 1000) - 60
      });
      const expiredRes = await request(app).get(expiredUrl);
      expect(expiredRes.status).toBe(403);
      expect(expiredRes.body.error.code).toBe('INVALID_UPLOAD_SIGNATURE');

      // 5. Invalid filename / path traversal -> 400 INVALID_FILENAME
      const traversalRes = await request(app).get(
        '/api/uploads/..%2Fpackage.json'
      );
      expect(traversalRes.status).toBe(400);
      expect(traversalRes.body.error.code).toBe('INVALID_FILENAME');

      // 6. Valid signed URL succeeds -> 200 with nosniff + private cache
      const signedOkRes = await request(app).get(signedCompletionUrl);
      expect(signedOkRes.status).toBe(200);
      expect(signedOkRes.headers['x-content-type-options']).toBe('nosniff');
      expect(signedOkRes.headers['cache-control']).toContain('private');

      // 7. Authenticated ownership matrix on unsigned /api/uploads/<file>
      // Customer B -> 403 on Customer A's completion & issue photos
      expect(
        (
          await request(app)
            .get(completionPathname)
            .set('Authorization', `Bearer ${oliverAuth.token}`)
        ).status
      ).toBe(403);
      expect(
        (
          await request(app)
            .get(issuePathname)
            .set('Authorization', `Bearer ${oliverAuth.token}`)
        ).status
      ).toBe(403);

      // Customer A -> 403 on internal 'issue' photo for own booking
      const custIssueRes = await request(app)
        .get(issuePathname)
        .set('Authorization', `Bearer ${priyaAuth.token}`);
      expect(custIssueRes.status).toBe(403);
      expect(custIssueRes.body.error.code).toBe('FORBIDDEN');

      // Customer A -> 200 on own 'completion' photo
      const custCompRes = await request(app)
        .get(completionPathname)
        .set('Authorization', `Bearer ${priyaAuth.token}`);
      expect(custCompRes.status).toBe(200);
      expect(custCompRes.headers['x-content-type-options']).toBe('nosniff');
      expect(custCompRes.headers['content-type']).toContain('image/png');

      // Assigned Cleaner (Amelia) -> 200 on both completion & issue photos
      expect(
        (
          await request(app)
            .get(completionPathname)
            .set('Authorization', `Bearer ${ameliaAuth.token}`)
        ).status
      ).toBe(200);
      expect(
        (
          await request(app)
            .get(issuePathname)
            .set('Authorization', `Bearer ${ameliaAuth.token}`)
        ).status
      ).toBe(200);

      // Other Cleaner (Marcus) -> 403 on both completion & issue photos
      expect(
        (
          await request(app)
            .get(completionPathname)
            .set('Authorization', `Bearer ${marcusAuth.token}`)
        ).status
      ).toBe(403);
      expect(
        (
          await request(app)
            .get(issuePathname)
            .set('Authorization', `Bearer ${marcusAuth.token}`)
        ).status
      ).toBe(403);

      // Manager -> 200 on both completion & issue photos
      expect(
        (
          await request(app)
            .get(completionPathname)
            .set('Authorization', `Bearer ${managerAuth.token}`)
        ).status
      ).toBe(200);
      expect(
        (
          await request(app)
            .get(issuePathname)
            .set('Authorization', `Bearer ${managerAuth.token}`)
        ).status
      ).toBe(200);

      // Customer detail API exposes signed completion photo only, never issue filename
      const priyaDetail = await request(app)
        .get(`/api/customer/bookings/${job.id}`)
        .set('Authorization', `Bearer ${priyaAuth.token}`);
      expect(priyaDetail.status).toBe(200);
      expect(priyaDetail.body.booking.reports).toHaveLength(1);
      expect(priyaDetail.body.booking.reports[0].photo_url).toContain(
        completionFilename
      );
      expect(JSON.stringify(priyaDetail.body)).not.toContain(issueFilename);
    });

    it('rejects magic-byte spoofed uploads (plain text, HTML, mismatched MIME) with 400 INVALID_FILE_TYPE and leaves zero orphan files', async () => {
      const ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');
      const job = bookingModel.findBookingByReference('TMC-2026-1002');

      const spoofedPayloads = [
        {
          label: 'plain text disguised as PNG',
          buffer: Buffer.from('This is plain text, not a PNG file.'),
          filename: 'spoof-text.png',
          contentType: 'image/png'
        },
        {
          label: 'HTML/XSS payload disguised as PNG',
          buffer: Buffer.from('<!doctype html><html><body><script>alert(1)</script></body></html>'),
          filename: 'spoof-xss.png',
          contentType: 'image/png'
        },
        {
          label: 'JPEG bytes claiming image/png',
          buffer: buildJpegWithExifApp1(),
          filename: 'mismatch.png',
          contentType: 'image/png'
        }
      ];

      for (const payload of spoofedPayloads) {
        const res = await request(app)
          .post(`/api/cleaner/jobs/${job.id}/reports`)
          .set('Authorization', `Bearer ${ameliaAuth.token}`)
          .field('reportType', 'completion')
          .field('title', `Spoof Check: ${payload.label}`)
          .attach('photo', payload.buffer, {
            filename: payload.filename,
            contentType: payload.contentType
          });

        expect(res.status, payload.label).toBe(400);
        expect(res.body.error.code, payload.label).toBe('INVALID_FILE_TYPE');
      }

      const orphanFiles = fs
        .readdirSync(env.uploadsDir)
        .filter((f) => f !== '.gitkeep' && !uploadsBefore.has(f));
      expect(orphanFiles).toEqual([]);
    });

    it('strips PNG tEXt/eXIf metadata chunks and JPEG APP1 EXIF/COM segments on upload while preserving valid image headers', async () => {
      const ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');
      const job = bookingModel.findBookingByReference('TMC-2026-1002');
      bookingModel.updateBooking(job.id, { status: 'in_progress' });

      // 1. PNG with tEXt and eXIf chunks
      const pngWithMeta = buildPngWithMetadata();
      expect(pngWithMeta.includes(Buffer.from('tEXt'))).toBe(true);
      expect(pngWithMeta.includes(Buffer.from('eXIf'))).toBe(true);
      expect(pngWithMeta.includes(Buffer.from('GPS=51.5074'))).toBe(true);
      expect(pngWithMeta.includes(Buffer.from('SensitivePngExifGpsData'))).toBe(
        true
      );

      const pngUploadRes = await request(app)
        .post(`/api/cleaner/jobs/${job.id}/reports`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .field('reportType', 'completion')
        .field('title', 'PNG EXIF Strip Check')
        .attach('photo', pngWithMeta, {
          filename: 'with-metadata.png',
          contentType: 'image/png'
        });
      expect(pngUploadRes.status).toBe(201);

      const pngFilename = path.basename(
        new URL(pngUploadRes.body.report.photo_url, 'http://localhost').pathname
      );
      const savedPng = fs.readFileSync(path.join(env.uploadsDir, pngFilename));
      expect(detectImageFormat(savedPng)).toBe('image/png');
      expect(savedPng.subarray(0, 8).equals(TINY_PNG_BUFFER.subarray(0, 8))).toBe(
        true
      );
      expect(savedPng.includes(Buffer.from('IHDR'))).toBe(true);
      expect(savedPng.includes(Buffer.from('IEND'))).toBe(true);
      expect(savedPng.includes(Buffer.from('tEXt'))).toBe(false);
      expect(savedPng.includes(Buffer.from('eXIf'))).toBe(false);
      expect(savedPng.includes(Buffer.from('GPS=51.5074'))).toBe(false);
      expect(savedPng.includes(Buffer.from('SensitivePngExifGpsData'))).toBe(
        false
      );

      // 2. JPEG with APP1 EXIF & COM segments
      const jpegWithExif = buildJpegWithExifApp1();
      expect(jpegWithExif.includes(Buffer.from([0xff, 0xe1]))).toBe(true);
      expect(
        jpegWithExif.includes(Buffer.from('SecretJpegGpsTag51.5074'))
      ).toBe(true);

      const jpegUploadRes = await request(app)
        .post(`/api/cleaner/jobs/${job.id}/reports`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`)
        .field('reportType', 'completion')
        .field('title', 'JPEG EXIF Strip Check')
        .attach('photo', jpegWithExif, {
          filename: 'with-exif.jpg',
          contentType: 'image/jpeg'
        });
      expect(jpegUploadRes.status).toBe(201);

      const jpegFilename = path.basename(
        new URL(jpegUploadRes.body.report.photo_url, 'http://localhost')
          .pathname
      );
      const savedJpeg = fs.readFileSync(
        path.join(env.uploadsDir, jpegFilename)
      );
      expect(detectImageFormat(savedJpeg)).toBe('image/jpeg');
      expect(savedJpeg[0]).toBe(0xff);
      expect(savedJpeg[1]).toBe(0xd8);
      expect(savedJpeg[2]).toBe(0xff);
      expect(savedJpeg.subarray(savedJpeg.length - 2)).toEqual(
        Buffer.from([0xff, 0xd9])
      );
      expect(savedJpeg.includes(Buffer.from('JFIF'))).toBe(true);
      expect(savedJpeg.includes(Buffer.from([0xff, 0xe1]))).toBe(false);
      expect(
        savedJpeg.includes(Buffer.from('SecretJpegGpsTag51.5074'))
      ).toBe(false);
      expect(
        savedJpeg.includes(Buffer.from('PrivateCameraSerialComment'))
      ).toBe(false);
    });
  });

  // =========================================================================
  // SEC-1 & SEC-4: Guest Isolation & Claim-Guest
  // =========================================================================
  describe('Guest Booking Isolation & Strict Claim-Guest Ownership (SEC-1, SEC-4)', () => {
    it('blocks guest lookup, cancel, and reschedule on registered customer bookings (404)', async () => {
      // TMC-2026-1001 belongs to registered customer Oliver Bennett
      const nextDate = futureDateStr(10);

      const lookupRes = await request(app)
        .post('/api/public/guest-lookup')
        .send({
          referenceCode: 'TMC-2026-1001',
          email: 'oliver.bennett@example.co.uk'
        });
      expect(lookupRes.status).toBe(404);
      expect(lookupRes.body.error.code).toBe('BOOKING_NOT_FOUND');

      const cancelRes = await request(app)
        .post('/api/public/guest-bookings/TMC-2026-1001/cancel')
        .send({
          email: 'oliver.bennett@example.co.uk',
          reason: 'Guest endpoint abuse attempt'
        });
      expect(cancelRes.status).toBe(404);
      expect(cancelRes.body.error.code).toBe('BOOKING_NOT_FOUND');

      const reschedRes = await request(app)
        .post('/api/public/guest-bookings/TMC-2026-1001/reschedule')
        .send({
          email: 'oliver.bennett@example.co.uk',
          scheduledDate: nextDate,
          scheduledTime: '14:00'
        });
      expect(reschedRes.status).toBe(404);
      expect(reschedRes.body.error.code).toBe('BOOKING_NOT_FOUND');

      // Confirm registered booking was completely untouched
      const unchanged = bookingModel.findBookingByReference('TMC-2026-1001');
      expect(unchanged.status).toBe('confirmed');
    });

    it('permanently closes guest lookup/cancel/reschedule once a guest booking is claimed by its matching customer', async () => {
      const guestEmail = 'charlotte.hughes@example.co.uk';
      const refCode = 'TMC-2026-1008';
      const nextDate = futureDateStr(11);

      // Works while still a guest booking
      const preLookup = await request(app)
        .post('/api/public/guest-lookup')
        .send({ referenceCode: refCode, email: guestEmail });
      expect(preLookup.status).toBe(200);
      expect(preLookup.body.booking.is_guest).toBe(true);

      // Charlotte registers, verifies email OTP, and claims her guest booking
      const regRes = await request(app).post('/api/auth/register').send({
        email: guestEmail,
        password: 'CharlotteStrong2026!',
        full_name: 'Charlotte Hughes'
      });
      expect(regRes.status).toBe(201);
      const verifyOtpEmail = getCapturedTestEmails()
        .filter((e) => e.type === 'email_verify' && e.to === guestEmail)
        .pop();
      expect(verifyOtpEmail).toBeTruthy();
      const verifyRes = await request(app)
        .post('/api/auth/verify-email')
        .send({ email: guestEmail, otp: verifyOtpEmail.text.match(/\b(\d{6})\b/)[1] });
      expect(verifyRes.status).toBe(200);

      const claimOtp = await requestGuestClaimOtpCode(
        app,
        verifyRes.body.token,
        refCode,
        guestEmail
      );

      const claimRes = await request(app)
        .post('/api/auth/claim-guest')
        .set('Authorization', `Bearer ${verifyRes.body.token}`)
        .send({ referenceCode: refCode, email: guestEmail, otp: claimOtp });
      expect(claimRes.status).toBe(200);
      expect(claimRes.body.claimedCount).toBe(1);

      // DB clears guest_email and is_guest
      const dbRow = queryGet(
        'SELECT customer_id, is_guest, guest_email FROM bookings WHERE reference_code = ?',
        [refCode]
      );
      expect(dbRow.customer_id).toBe(regRes.body.user.id);
      expect(dbRow.is_guest).toBe(0);
      expect(dbRow.guest_email).toBeNull();

      // All three guest endpoints must now permanently return 404
      expect(
        (
          await request(app)
            .post('/api/public/guest-lookup')
            .send({ referenceCode: refCode, email: guestEmail })
        ).status
      ).toBe(404);

      expect(
        (
          await request(app)
            .post(`/api/public/guest-bookings/${refCode}/cancel`)
            .send({ email: guestEmail, reason: 'Post-claim guest cancel' })
        ).status
      ).toBe(404);

      expect(
        (
          await request(app)
            .post(`/api/public/guest-bookings/${refCode}/reschedule`)
            .send({
              email: guestEmail,
              scheduledDate: nextDate,
              scheduledTime: '15:00'
            })
        ).status
      ).toBe(404);
    });

    it('rejects missing referenceCode (400 REFERENCE_REQUIRED) and cross-email claiming (403 FORBIDDEN) on POST /api/auth/claim-guest', async () => {
      const oliverAuth = await loginAs(app, 'oliver.bennett@example.co.uk');

      // Missing referenceCode
      const missingRefRes = await request(app)
        .post('/api/auth/claim-guest')
        .set('Authorization', `Bearer ${oliverAuth.token}`)
        .send({ email: 'oliver.bennett@example.co.uk' });
      expect(missingRefRes.status).toBe(400);
      expect(missingRefRes.body.error.code).toBe('REFERENCE_REQUIRED');

      // Whitespace-only referenceCode
      const blankRefRes = await request(app)
        .post('/api/auth/claim-guest')
        .set('Authorization', `Bearer ${oliverAuth.token}`)
        .send({ referenceCode: '   ' });
      expect(blankRefRes.status).toBe(400);
      expect(blankRefRes.body.error.code).toBe('REFERENCE_REQUIRED');

      // Cross-email claim attempt (Oliver tries to pass Charlotte's email)
      const crossEmailRes = await request(app)
        .post('/api/auth/claim-guest')
        .set('Authorization', `Bearer ${oliverAuth.token}`)
        .send({
          referenceCode: 'TMC-2026-1008',
          email: 'charlotte.hughes@example.co.uk'
        });
      expect(crossEmailRes.status).toBe(403);
      expect(crossEmailRes.body.error.code).toBe('FORBIDDEN');

      // Cross-email attempt omitting email cannot hijack Charlotte's booking either
      const missingOtpHijackRes = await request(app)
        .post('/api/auth/claim-guest')
        .set('Authorization', `Bearer ${oliverAuth.token}`)
        .send({ referenceCode: 'TMC-2026-1008' });
      expect(missingOtpHijackRes.status).toBe(400);
      expect(missingOtpHijackRes.body.error.code).toBe('OTP_REQUIRED');

      const emailsBeforeHijack = getCapturedTestEmails().length;
      const otpHijackReqRes = await request(app)
        .post('/api/auth/claim-guest/request-otp')
        .set('Authorization', `Bearer ${oliverAuth.token}`)
        .send({ referenceCode: 'TMC-2026-1008' });
      expect(otpHijackReqRes.status).toBe(200);
      expect(getCapturedTestEmails().slice(emailsBeforeHijack)).toHaveLength(0);

      const silentHijackRes = await request(app)
        .post('/api/auth/claim-guest')
        .set('Authorization', `Bearer ${oliverAuth.token}`)
        .send({ referenceCode: 'TMC-2026-1008', otp: '000000' });
      expect(silentHijackRes.status).toBe(400);
      expect(silentHijackRes.body.error.code).toBe('INVALID_OR_EXPIRED_OTP');

      const stillGuest = bookingModel.findBookingByReference('TMC-2026-1008');
      expect(stillGuest.is_guest).toBe(1);
      expect(stillGuest.customer_id).toBeNull();
    });
  });

  // =========================================================================
  // SEC-6: Cookie Auth, Server-Side JWT Revocation, CSRF & Password Policy
  // =========================================================================
  describe('Cookie Auth, JWT Revocation, CSRF Protection & Password Policy (SEC-6)', () => {
    it('sets HttpOnly/SameSite=Lax/Max-Age cookie, enforces CSRF on cookie mutations, and revokes JWT jti on logout', async () => {
      const loginRes = await request(app).post('/api/auth/login').send({
        email: 'oliver.bennett@example.co.uk',
        password: 'LondonClean2026!'
      });
      expect(loginRes.status).toBe(200);

      const rawCookies = loginRes.headers['set-cookie'] || [];
      const authCookieHeader = rawCookies.find((c) =>
        c.startsWith(`${COOKIE_NAME}=`)
      );
      expect(authCookieHeader).toBeTruthy();
      expect(authCookieHeader).toMatch(/HttpOnly/i);
      expect(authCookieHeader).toMatch(/SameSite=Lax/i);

      const expectedMaxAgeSec = Math.floor(
        parseDurationMs(env.jwtExpiresIn) / 1000
      );
      expect(authCookieHeader).toContain(`Max-Age=${expectedMaxAgeSec}`);

      const cookiePair = authCookieHeader.split(';')[0];
      const jwtToken = cookiePair.slice(`${COOKIE_NAME}=`.length);
      expect(jwtToken).toBe(loginRes.body.token);

      // GET /api/auth/session returns authenticated user with cookie
      const sessionRes = await request(app)
        .get('/api/auth/session')
        .set('Cookie', cookiePair);
      expect(sessionRes.status).toBe(200);
      expect(sessionRes.body.authenticated).toBe(true);
      expect(sessionRes.body.user.email).toBe('oliver.bennett@example.co.uk');

      // Cookie mutation WITHOUT X-Requested-With -> 403 CSRF_REJECTED
      const missingHeaderRes = await request(app)
        .patch('/api/notifications/read-all')
        .set('Cookie', cookiePair);
      expect(missingHeaderRes.status).toBe(403);
      expect(missingHeaderRes.body.error.code).toBe('CSRF_REJECTED');

      // Cookie mutation WITH X-Requested-With but disallowed Origin -> 403 CSRF_REJECTED
      const badOriginRes = await request(app)
        .patch('/api/notifications/read-all')
        .set('Cookie', cookiePair)
        .set('X-Requested-With', 'XMLHttpRequest')
        .set('Origin', 'https://evil-attacker.example.com');
      expect(badOriginRes.status).toBe(403);
      expect(badOriginRes.body.error.code).toBe('CSRF_REJECTED');

      // Cookie mutation WITH X-Requested-With and allowed Origin -> 200
      const validCookieMutation = await request(app)
        .patch('/api/notifications/read-all')
        .set('Cookie', cookiePair)
        .set('X-Requested-With', 'XMLHttpRequest')
        .set('Origin', 'https://londonclean.up.railway.app');
      expect(validCookieMutation.status).toBe(200);
      expect(validCookieMutation.body.unreadCount).toBe(0);

      // Logout revokes JWT jti server-side
      const logoutRes = await request(app)
        .post('/api/auth/logout')
        .set('Cookie', cookiePair)
        .set('X-Requested-With', 'XMLHttpRequest');
      expect(logoutRes.status).toBe(200);
      expect(logoutRes.body.ok).toBe(true);

      // Replaying exact revoked cookie -> 401 on /me and unauthenticated on /session
      const replayCookieMe = await request(app)
        .get('/api/auth/me')
        .set('Cookie', cookiePair);
      expect(replayCookieMe.status).toBe(401);
      expect(replayCookieMe.body.error.code).toBe('INVALID_TOKEN');

      const replayCookieSession = await request(app)
        .get('/api/auth/session')
        .set('Cookie', cookiePair);
      expect(replayCookieSession.status).toBe(200);
      expect(replayCookieSession.body).toEqual({
        authenticated: false,
        user: null
      });

      // Replaying exact revoked JWT as Bearer -> 401
      const replayBearerMe = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${jwtToken}`);
      expect(replayBearerMe.status).toBe(401);
      expect(replayBearerMe.body.error.code).toBe('INVALID_TOKEN');
    });

    it('immediately invalidates previously issued tokens via token_version bump on manager password reset or deactivation', async () => {
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const oliverAuth1 = await loginAs(app, 'oliver.bennett@example.co.uk');

      expect(
        (
          await request(app)
            .get('/api/auth/me')
            .set('Authorization', `Bearer ${oliverAuth1.token}`)
        ).status
      ).toBe(200);

      // 1. Manager resets Oliver's password -> bumps token_version
      const resetRes = await request(app)
        .patch(`/api/manager/customers/${oliverAuth1.user.id}`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ password: 'OliverNewPassword2026!' });
      expect(resetRes.status).toBe(200);

      const staleAfterReset = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${oliverAuth1.token}`);
      expect(staleAfterReset.status).toBe(401);
      expect(staleAfterReset.body.error.code).toBe('INVALID_TOKEN');

      // Fresh login with new password works
      const oliverAuth2 = await loginAs(
        app,
        'oliver.bennett@example.co.uk',
        'OliverNewPassword2026!'
      );
      expect(
        (
          await request(app)
            .get('/api/auth/me')
            .set('Authorization', `Bearer ${oliverAuth2.token}`)
        ).status
      ).toBe(200);

      // 2. Manager deactivates Oliver -> bumps token_version
      const deactivateRes = await request(app)
        .patch(`/api/manager/customers/${oliverAuth2.user.id}`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ is_active: false });
      expect(deactivateRes.status).toBe(200);

      const staleAfterDeactivate = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${oliverAuth2.token}`);
      expect(staleAfterDeactivate.status).toBe(401);

      // Even after re-activation, pre-deactivation token stays permanently invalid
      const reactivateRes = await request(app)
        .patch(`/api/manager/customers/${oliverAuth2.user.id}`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ is_active: true });
      expect(reactivateRes.status).toBe(200);

      const stillInvalid = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${oliverAuth2.token}`);
      expect(stillInvalid.status).toBe(401);
      expect(stillInvalid.body.error.code).toBe('INVALID_TOKEN');
    });

    it('rejects passwords <12 chars or >72 UTF-8 bytes (400 WEAK_PASSWORD) on register and manager create/update', async () => {
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const oliver = userModel.findByEmail('oliver.bennett@example.co.uk');
      const amelia = userModel.findByEmail('amelia.clark@thamesmayfair.co.uk');

      const badPasswords = [
        'Short123!', // 9 chars (<12)
        'a'.repeat(73), // 73 ASCII bytes (>72)
        '£'.repeat(37) // 37 chars = 74 UTF-8 bytes (>72)
      ];

      for (const badPassword of badPasswords) {
        const regRes = await request(app).post('/api/auth/register').send({
          email: `weak.${Math.random().toString(36).slice(2)}@example.co.uk`,
          password: badPassword,
          full_name: 'Weak Password User'
        });
        expect(regRes.status).toBe(400);
        expect(regRes.body.error.code).toBe('WEAK_PASSWORD');

        const createCustRes = await request(app)
          .post('/api/manager/customers')
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({
            email: `weakcust.${Math.random().toString(36).slice(2)}@example.co.uk`,
            full_name: 'Weak Customer',
            password: badPassword
          });
        expect(createCustRes.status).toBe(400);
        expect(createCustRes.body.error.code).toBe('WEAK_PASSWORD');

        const updateCustRes = await request(app)
          .patch(`/api/manager/customers/${oliver.id}`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ password: badPassword });
        expect(updateCustRes.status).toBe(400);
        expect(updateCustRes.body.error.code).toBe('WEAK_PASSWORD');

        const createClnRes = await request(app)
          .post('/api/manager/cleaners')
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({
            email: `weakcln.${Math.random().toString(36).slice(2)}@example.co.uk`,
            full_name: 'Weak Cleaner',
            password: badPassword
          });
        expect(createClnRes.status).toBe(400);
        expect(createClnRes.body.error.code).toBe('WEAK_PASSWORD');

        const updateClnRes = await request(app)
          .patch(`/api/manager/cleaners/${amelia.id}`)
          .set('Authorization', `Bearer ${managerAuth.token}`)
          .send({ password: badPassword });
        expect(updateClnRes.status).toBe(400);
        expect(updateClnRes.body.error.code).toBe('WEAK_PASSWORD');
      }
    });

    it('returns identical 401 INVALID_CREDENTIALS for unknown email vs wrong password, and 403 ACCOUNT_INACTIVE only after valid password', async () => {
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const priya = userModel.findByEmail('priya.sharma@example.co.uk');

      const unknownRes = await request(app).post('/api/auth/login').send({
        email: 'nonexistent.user@example.co.uk',
        password: 'WrongPassword2026!'
      });
      const wrongPassRes = await request(app).post('/api/auth/login').send({
        email: 'priya.sharma@example.co.uk',
        password: 'WrongPassword2026!'
      });

      expect(unknownRes.status).toBe(401);
      expect(wrongPassRes.status).toBe(401);
      expect(unknownRes.body).toEqual(wrongPassRes.body);
      expect(unknownRes.body.error.code).toBe('INVALID_CREDENTIALS');

      // Deactivate Priya
      const deactRes = await request(app)
        .patch(`/api/manager/customers/${priya.id}`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ is_active: false });
      expect(deactRes.status).toBe(200);

      // Inactive account with WRONG password -> still 401 INVALID_CREDENTIALS (no status oracle)
      const inactiveWrongPass = await request(app).post('/api/auth/login').send({
        email: 'priya.sharma@example.co.uk',
        password: 'WrongPassword2026!'
      });
      expect(inactiveWrongPass.status).toBe(401);
      expect(inactiveWrongPass.body).toEqual(unknownRes.body);

      // Inactive account with CORRECT password -> 403 ACCOUNT_INACTIVE
      const inactiveValidPass = await request(app).post('/api/auth/login').send({
        email: 'priya.sharma@example.co.uk',
        password: 'LondonClean2026!'
      });
      expect(inactiveValidPass.status).toBe(403);
      expect(inactiveValidPass.body.error.code).toBe('ACCOUNT_INACTIVE');
    });
  });

  // =========================================================================
  // SEC-7: CSV & XLSX Formula Injection Neutralization
  // =========================================================================
  describe('CSV & XLSX Spreadsheet Formula Injection Neutralization (SEC-7)', () => {
    it('neutralizes leading =, +, -, @, tab, and CR payloads in sanitizeSpreadsheetCell while keeping numbers numeric', () => {
      expect(sanitizeSpreadsheetCell("=CMD|' /C calc'!A0")).toBe(
        "'=CMD|' /C calc'!A0"
      );
      expect(sanitizeSpreadsheetCell('+1+1')).toBe("'+1+1");
      expect(sanitizeSpreadsheetCell('-2+3')).toBe("'-2+3");
      expect(sanitizeSpreadsheetCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
      expect(sanitizeSpreadsheetCell('\t=1+1')).toBe("'\t=1+1");
      expect(sanitizeSpreadsheetCell('\r=1+1')).toBe("'\r=1+1");
      expect(sanitizeSpreadsheetCell('Normal Name')).toBe('Normal Name');
      expect(sanitizeSpreadsheetCell(145.5)).toBe(145.5);
      expect(sanitizeSpreadsheetCell(-12.5)).toBe(-12.5);
    });

    it('neutralizes formula payloads across guest name, address, and refund reason in BOTH CSV and ExcelJS XLSX exports while keeping GBP columns numeric', async () => {
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const slotDate = futureDateStr(8);

      const booking1Res = await request(app).post('/api/public/bookings').send({
        serviceSlug: 'house',
        bedrooms: 2,
        bathrooms: 1,
        addressLine1: '+1+1 Mayfair Lane',
        addressLine2: 'Flat 2',
        postcode: 'W1K 4HP',
        scheduledDate: slotDate,
        scheduledTime: '10:00',
        guestName: "=CMD|' /C calc'!A0",
        guestEmail: 'formula1@example.co.uk',
        guestPhone: '+44 7700 900601',
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvc: '424'
      });
      expect(booking1Res.status).toBe(201);
      const ref1 = booking1Res.body.booking.reference_code;
      const pay1Id = booking1Res.body.payment.id;

      const booking2Res = await request(app).post('/api/public/bookings').send({
        serviceSlug: 'apartment',
        bedrooms: 1,
        bathrooms: 1,
        addressLine1: '@SUM(A1:A2) Kensington Gate',
        postcode: 'W8 5LS',
        scheduledDate: slotDate,
        scheduledTime: '14:00',
        guestName: '-2+3 Client',
        guestEmail: 'formula2@example.co.uk',
        guestPhone: '+44 7700 900602',
        cardNumber: '4242424242424242',
        expiryMonth: 12,
        expiryYear: 2028,
        cvc: '424'
      });
      expect(booking2Res.status).toBe(201);
      const ref2 = booking2Res.body.booking.reference_code;
      const pay2Id = booking2Res.body.payment.id;

      // Issue partial refunds carrying formula payloads in refund reason
      const ref1Refund = await request(app)
        .post(`/api/manager/payments/${pay1Id}/refund`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ amount_pence: 1500, reason: '@SUM(A1:A2)' });
      expect(ref1Refund.status).toBe(200);

      const ref2Refund = await request(app)
        .post(`/api/manager/payments/${pay2Id}/refund`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ amount_pence: 1000, reason: "=CMD|' /C calc'!A0" });
      expect(ref2Refund.status).toBe(200);

      // 1. Bookings CSV
      const bookingsCsvRes = await request(app)
        .get('/api/manager/exports/bookings?format=csv')
        .set('Authorization', `Bearer ${managerAuth.token}`);
      expect(bookingsCsvRes.status).toBe(200);
      const bookingsCsvRows = parseCsvRows(bookingsCsvRes.text);
      const csvB1 = bookingsCsvRows.find((r) => r.Reference === ref1);
      const csvB2 = bookingsCsvRows.find((r) => r.Reference === ref2);
      expect(csvB1.Customer).toBe("'=CMD|' /C calc'!A0");
      expect(csvB1.Address.startsWith("'+1+1 Mayfair Lane")).toBe(true);
      expect(csvB2.Customer).toBe("'-2+3 Client");
      expect(csvB2.Address.startsWith("'@SUM(A1:A2) Kensington Gate")).toBe(
        true
      );

      // 2. Bookings XLSX (ExcelJS)
      const bookingsXlsxRes = await request(app)
        .get('/api/manager/exports/bookings?format=xlsx')
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .buffer(true)
        .parse(binaryParser);
      expect(bookingsXlsxRes.status).toBe(200);
      const bookingsWb = await loadExcelWorkbook(bookingsXlsxRes.body);
      const { rows: xlsxBookingRows } = sheetToObjects(
        bookingsWb.getWorksheet('Bookings')
      );
      const xlsxB1 = xlsxBookingRows.find((r) => r.Reference === ref1);
      const xlsxB2 = xlsxBookingRows.find((r) => r.Reference === ref2);
      expect(xlsxB1.Customer).toBe("'=CMD|' /C calc'!A0");
      expect(String(xlsxB1.Address).startsWith("'+1+1 Mayfair Lane")).toBe(true);
      expect(xlsxB2.Customer).toBe("'-2+3 Client");
      expect(
        String(xlsxB2.Address).startsWith("'@SUM(A1:A2) Kensington Gate")
      ).toBe(true);
      expect(typeof xlsxB1['Subtotal (£)']).toBe('number');
      expect(typeof xlsxB1['VAT (£)']).toBe('number');
      expect(typeof xlsxB1['Total (£)']).toBe('number');
      expect(typeof xlsxB1['Refunded (£)']).toBe('number');
      expect(xlsxB1['Refunded (£)']).toBe(15);

      // 3. Financials CSV
      const finCsvRes = await request(app)
        .get('/api/manager/exports/financials?format=csv')
        .set('Authorization', `Bearer ${managerAuth.token}`);
      expect(finCsvRes.status).toBe(200);
      const finCsvRows = parseCsvRows(finCsvRes.text);
      const csvF1 = finCsvRows.find((r) => r['Booking Ref'] === ref1);
      const csvF2 = finCsvRows.find((r) => r['Booking Ref'] === ref2);
      expect(csvF1.Customer).toBe("'=CMD|' /C calc'!A0");
      expect(csvF1['Refund Reason']).toBe("'@SUM(A1:A2)");
      expect(csvF2.Customer).toBe("'-2+3 Client");
      expect(csvF2['Refund Reason']).toBe("'=CMD|' /C calc'!A0");

      // 4. Financials XLSX (ExcelJS)
      const finXlsxRes = await request(app)
        .get('/api/manager/exports/financials?format=xlsx')
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .buffer(true)
        .parse(binaryParser);
      expect(finXlsxRes.status).toBe(200);
      const finWb = await loadExcelWorkbook(finXlsxRes.body);
      const { rows: xlsxFinRows } = sheetToObjects(
        finWb.getWorksheet('Financials')
      );
      const xlsxF1 = xlsxFinRows.find((r) => r['Booking Ref'] === ref1);
      const xlsxF2 = xlsxFinRows.find((r) => r['Booking Ref'] === ref2);
      expect(xlsxF1.Customer).toBe("'=CMD|' /C calc'!A0");
      expect(xlsxF1['Refund Reason']).toBe("'@SUM(A1:A2)");
      expect(xlsxF2.Customer).toBe("'-2+3 Client");
      expect(xlsxF2['Refund Reason']).toBe("'=CMD|' /C calc'!A0");
      expect(typeof xlsxF1['Amount (£)']).toBe('number');
      expect(typeof xlsxF1['Refunded (£)']).toBe('number');
      expect(typeof xlsxF1['Net (£)']).toBe('number');
      expect(xlsxF1['Refunded (£)']).toBe(15);
      expect(xlsxF1['Net (£)']).toBeCloseTo(
        xlsxF1['Amount (£)'] - xlsxF1['Refunded (£)'],
        2
      );

      const { rows: summaryRows } = sheetToObjects(
        finWb.getWorksheet('Summary')
      );
      const netSummary = summaryRows.find(
        (r) => r.Metric === 'Net Revenue (£)'
      );
      expect(typeof netSummary.Value).toBe('number');
    });
  });

  // =========================================================================
  // SEC-8: Bounded LRU Rate Limiting & Lockouts
  // =========================================================================
  describe('Bounded LRU Rate Limiting & HTTP 429 Lockouts (SEC-8)', () => {
    it('evicts oldest LRU buckets in createRateLimiter without wiping active hot buckets', () => {
      const mw = createRateLimiter({
        windowMs: 60_000,
        max: 2,
        maxBuckets: 3,
        keyPrefix: 'lru_unit',
        skipInTest: false
      });
      const limiter = mw.limiter;
      const now = 1_700_000_000_000;

      // Insert 3 buckets: hot, cold-1, cold-2
      expect(limiter.consume('hot', now).allowed).toBe(true);
      expect(limiter.consume('cold-1', now + 1).allowed).toBe(true);
      expect(limiter.consume('cold-2', now + 2).allowed).toBe(true);
      expect(limiter.size()).toBe(3);

      // Touch 'hot' -> moves 'hot' to MRU; 'cold-1' is now oldest (LRU)
      const hotSecond = limiter.consume('hot', now + 3);
      expect(hotSecond.allowed).toBe(true);
      expect(hotSecond.count).toBe(2);

      // Adding a 4th key evicts ONLY 'cold-1', NOT 'hot' or 'cold-2'
      expect(limiter.consume('new-client', now + 4).allowed).toBe(true);
      expect(limiter.size()).toBe(3);

      // 'hot' is still tracked and immediately blocked on its 3rd hit
      const hotThird = limiter.consume('hot', now + 5);
      expect(hotThird.allowed).toBe(false);
      expect(hotThird.limited).toBe(true);
      expect(hotThird.count).toBe(3);

      // 'cold-2' is still tracked (now on hit 2)
      const cold2Second = limiter.consume('cold-2', now + 6);
      expect(cold2Second.allowed).toBe(true);
      expect(cold2Second.count).toBe(2);

      // 'cold-1' was evicted so it starts fresh at count 1
      const cold1Fresh = limiter.consume('cold-1', now + 7);
      expect(cold1Fresh.allowed).toBe(true);
      expect(cold1Fresh.count).toBe(1);
      expect(limiter.size()).toBe(3);

      // Also verify direct createKeyedRateLimiter expiration cleanup before LRU eviction
      const expLimiter = createKeyedRateLimiter({
        windowMs: 1_000,
        max: 2,
        maxBuckets: 2,
        keyPrefix: 'exp_unit',
        skipInTest: false
      });
      expLimiter.consume('expired-a', now);
      expLimiter.consume('active-b', now + 500);
      expect(expLimiter.consume('new-c', now + 1_100).allowed).toBe(true);
      expect(expLimiter.size()).toBe(2);
      // active-b was NOT evicted because expired-a expired first
      expect(expLimiter.check('active-b', now + 1_100).count).toBe(1);
    });

    it('returns real HTTP 429 RATE_LIMITED with Retry-After from createRateLimiter and createKeyedTracker', async () => {
      const testExpress = express();
      testExpress.use(express.json());

      const httpLimiter = createRateLimiter({
        windowMs: 60_000,
        max: 2,
        maxBuckets: 10,
        keyPrefix: 'http_rl',
        skipInTest: false,
        keyGenerator: (req) => req.get('x-client-key') || 'default'
      });

      const lockoutTracker = createKeyedTracker({
        windowMs: 60_000,
        max: 2,
        maxBuckets: 10,
        keyPrefix: 'http_lock',
        skipInTest: false
      });

      testExpress.get('/rl-ping', httpLimiter, (_req, res) => {
        res.json({ ok: true });
      });

      testExpress.post('/lock-check', (req, res) => {
        const key = String(req.body?.account || '');
        const status = lockoutTracker.check(key);
        if (!status.allowed) {
          res.setHeader('Retry-After', String(status.retryAfterSec));
          return res.status(429).json({
            error: {
              code: 'RATE_LIMITED',
              message: 'Locked due to failed attempts.'
            }
          });
        }
        if (req.body?.secret !== 'valid-secret') {
          lockoutTracker.recordFailure(key);
          return res.status(401).json({
            error: { code: 'INVALID_CREDENTIALS', message: 'Denied.' }
          });
        }
        lockoutTracker.reset(key);
        return res.json({ ok: true });
      });

      // 1. HTTP 429 from createRateLimiter
      const rl1 = await request(testExpress)
        .get('/rl-ping')
        .set('x-client-key', 'client-a');
      const rl2 = await request(testExpress)
        .get('/rl-ping')
        .set('x-client-key', 'client-a');
      const rl3 = await request(testExpress)
        .get('/rl-ping')
        .set('x-client-key', 'client-a');

      expect(rl1.status).toBe(200);
      expect(rl2.status).toBe(200);
      expect(rl3.status).toBe(429);
      expect(rl3.body.error.code).toBe('RATE_LIMITED');
      expect(Number(rl3.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(rl3.headers['x-ratelimit-remaining']).toBe('0');

      // Separate client bucket is unaffected
      const otherClient = await request(testExpress)
        .get('/rl-ping')
        .set('x-client-key', 'client-b');
      expect(otherClient.status).toBe(200);

      // 2. HTTP 429 from createKeyedTracker lockout
      expect(
        (
          await request(testExpress)
            .post('/lock-check')
            .send({ account: 'victim@example.co.uk', secret: 'wrong-1' })
        ).status
      ).toBe(401);
      expect(
        (
          await request(testExpress)
            .post('/lock-check')
            .send({ account: 'victim@example.co.uk', secret: 'wrong-2' })
        ).status
      ).toBe(401);

      const lockedRes = await request(testExpress)
        .post('/lock-check')
        .send({ account: 'victim@example.co.uk', secret: 'valid-secret' });
      expect(lockedRes.status).toBe(429);
      expect(lockedRes.body.error.code).toBe('RATE_LIMITED');
      expect(Number(lockedRes.headers['retry-after'])).toBeGreaterThanOrEqual(
        1
      );

      // Reset clears lockout
      lockoutTracker.reset('victim@example.co.uk');
      const unlockedRes = await request(testExpress)
        .post('/lock-check')
        .send({ account: 'victim@example.co.uk', secret: 'valid-secret' });
      expect(unlockedRes.status).toBe(200);
    });
  });

  // =========================================================================
  // SEC-9: Audit Logs & Privacy Redaction
  // =========================================================================
  describe('Audit Logging Coverage & Privacy Redaction (SEC-9)', () => {
    it('records audit_logs across auth, manager admin actions, exports, and reminders without ever storing passwords', async () => {
      const registerPassword = 'AuditRegisterSecret2026!';
      const wrongPassword = 'WrongLoginSecret2026!';
      const custResetPass = 'ManagerResetCustomer2026!';
      const cleanerResetPass = 'ManagerResetCleaner2026!';

      // 1. auth.register + auth.email_verified
      const regRes = await request(app).post('/api/auth/register').send({
        email: 'charlotte.hughes@example.co.uk',
        password: registerPassword,
        full_name: 'Charlotte Hughes'
      });
      expect(regRes.status).toBe(201);
      const regVerifyEmail = getCapturedTestEmails()
        .filter((e) => e.type === 'email_verify' && e.to === 'charlotte.hughes@example.co.uk')
        .pop();
      expect(regVerifyEmail).toBeTruthy();
      const regVerifyRes = await request(app)
        .post('/api/auth/verify-email')
        .send({
          email: 'charlotte.hughes@example.co.uk',
          otp: regVerifyEmail.text.match(/\b(\d{6})\b/)[1]
        });
      expect(regVerifyRes.status).toBe(200);

      // 2. auth.claim_guest (with enforced 2-step guest_claim_otp)
      const auditClaimOtp = await requestGuestClaimOtpCode(
        app,
        regVerifyRes.body.token,
        'TMC-2026-1008',
        'charlotte.hughes@example.co.uk'
      );
      const claimRes = await request(app)
        .post('/api/auth/claim-guest')
        .set('Authorization', `Bearer ${regVerifyRes.body.token}`)
        .send({
          referenceCode: 'TMC-2026-1008',
          email: 'charlotte.hughes@example.co.uk',
          otp: auditClaimOtp
        });
      expect(claimRes.status).toBe(200);

      // 3. auth.login_failed (wrong password + unknown email)
      expect(
        (
          await request(app).post('/api/auth/login').send({
            email: 'charlotte.hughes@example.co.uk',
            password: wrongPassword
          })
        ).status
      ).toBe(401);
      expect(
        (
          await request(app).post('/api/auth/login').send({
            email: 'ghost@example.co.uk',
            password: wrongPassword
          })
        ).status
      ).toBe(401);

      // 4. auth.login_succeeded + auth.logout
      const custLogin = await loginAs(
        app,
        'charlotte.hughes@example.co.uk',
        registerPassword
      );
      expect(
        (
          await request(app)
            .post('/api/auth/logout')
            .set('Authorization', `Bearer ${custLogin.token}`)
        ).status
      ).toBe(200);

      // 5. Manager actions
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');

      const createdCustRes = await request(app)
        .post('/api/manager/customers')
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          email: 'audit.customer@example.co.uk',
          full_name: 'Audit Customer'
        });
      expect(createdCustRes.status).toBe(201);

      const updatedCustRes = await request(app)
        .patch(`/api/manager/customers/${createdCustRes.body.customer.id}`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          full_name: 'Audit Customer Updated',
          password: custResetPass
        });
      expect(updatedCustRes.status).toBe(200);

      const createdCleanerRes = await request(app)
        .post('/api/manager/cleaners')
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          email: 'audit.cleaner@thamesmayfair.co.uk',
          full_name: 'Audit Cleaner',
          hourly_rate_pence: 2100
        });
      expect(createdCleanerRes.status).toBe(201);

      const updatedCleanerRes = await request(app)
        .patch(`/api/manager/cleaners/${createdCleanerRes.body.cleaner.id}`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          hourly_rate_pence: 2250,
          password: cleanerResetPass
        });
      expect(updatedCleanerRes.status).toBe(200);

      const svcUpdateRes = await request(app)
        .patch('/api/manager/services/1')
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ base_price_pence: 8000 });
      expect(svcUpdateRes.status).toBe(200);

      const addonUpdateRes = await request(app)
        .patch('/api/manager/addons/1')
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ price_pence: 3800 });
      expect(addonUpdateRes.status).toBe(200);

      const settingsUpdateRes = await request(app)
        .put('/api/manager/settings')
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ company_name: 'Thames & Mayfair Concierge' });
      expect(settingsUpdateRes.status).toBe(200);

      // 6. Exports & reminders
      expect(
        (
          await request(app)
            .get('/api/manager/exports/bookings?format=csv')
            .set('Authorization', `Bearer ${managerAuth.token}`)
        ).status
      ).toBe(200);

      expect(
        (
          await request(app)
            .get('/api/manager/exports/financials?format=xlsx')
            .set('Authorization', `Bearer ${managerAuth.token}`)
            .buffer(true)
            .parse(binaryParser)
        ).status
      ).toBe(200);

      expect(
        (
          await request(app)
            .post('/api/notifications/reminders/run')
            .set('Authorization', `Bearer ${managerAuth.token}`)
            .send({})
        ).status
      ).toBe(200);

      // Verify all expected audit_logs rows exist
      const logs = auditModel.listAuditLogs({ limit: 200 });
      const actions = new Set(logs.map((l) => l.action));

      for (const expectedAction of [
        'auth.register',
        'auth.claim_guest',
        'auth.login_failed',
        'auth.login_succeeded',
        'auth.logout',
        'manager.customer_created',
        'manager.customer_updated',
        'manager.cleaner_created',
        'manager.cleaner_updated',
        'manager.service_updated',
        'manager.addon_updated',
        'manager.settings_updated',
        'export.bookings',
        'export.financials',
        'notifications.reminders_run'
      ]) {
        expect(actions.has(expectedAction), `Missing audit action: ${expectedAction}`).toBe(
          true
        );
      }

      // Check before/after state capture on service & settings updates
      const svcLog = logs.find((l) => l.action === 'manager.service_updated');
      expect(svcLog.before_state.base_price_pence).toBe(7500);
      expect(svcLog.after_state.base_price_pence).toBe(8000);

      const settingsLog = logs.find(
        (l) => l.action === 'manager.settings_updated'
      );
      expect(settingsLog.before_state.company_name).toBe(
        'Thames & Mayfair Cleaning'
      );
      expect(settingsLog.after_state.company_name).toBe(
        'Thames & Mayfair Concierge'
      );

      // Assert ZERO plaintext passwords or password_hash anywhere in audit_logs
      const rawAuditRows = queryAll('SELECT * FROM audit_logs');
      const rawAuditText = JSON.stringify(rawAuditRows);
      expect(rawAuditText).not.toContain(registerPassword);
      expect(rawAuditText).not.toContain(wrongPassword);
      expect(rawAuditText).not.toContain(custResetPass);
      expect(rawAuditText).not.toContain(cleanerResetPass);
      expect(rawAuditText).not.toContain('LondonClean2026!');
      expect(rawAuditText).not.toContain('password_hash');
    });

    it('strips force, previous_cleaner_id, provider_refund_id, and manager actor_name from customer booking detail events', async () => {
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const oliverAuth = await loginAs(app, 'oliver.bennett@example.co.uk');
      const amelia = userModel.findByEmail('amelia.clark@thamesmayfair.co.uk');
      const marcus = userModel.findByEmail('marcus.okafor@thamesmayfair.co.uk');

      const booking = bookingModel.findBookingByReference('TMC-2026-1001');
      const payment = paymentModel.findPaymentByBookingId(booking.id);

      // Manager force-assigns Amelia, then reassigns to Marcus (populates force, override_reason, previous_cleaner_id)
      const assign1 = await request(app)
        .patch(`/api/manager/bookings/${booking.id}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          cleaner_id: amelia.id,
          force: true,
          override_reason: 'Internal VIP forced dispatch'
        });
      expect(assign1.status).toBe(200);

      const assign2 = await request(app)
        .patch(`/api/manager/bookings/${booking.id}/assign`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          cleaner_id: marcus.id,
          force: true,
          override_reason: 'Internal roster rebalance'
        });
      expect(assign2.status).toBe(200);

      // Manager issues partial refund (populates provider_refund_id & internal reason)
      const refundRes = await request(app)
        .post(`/api/manager/payments/${payment.id}/refund`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({
          amount_pence: 1200,
          reason: 'InternalOpsCode-7741 goodwill'
        });
      expect(refundRes.status).toBe(200);

      // Customer fetches booking detail
      const custDetailRes = await request(app)
        .get(`/api/customer/bookings/${booking.id}`)
        .set('Authorization', `Bearer ${oliverAuth.token}`);
      expect(custDetailRes.status).toBe(200);

      const events = custDetailRes.body.booking.events;
      expect(events.length).toBeGreaterThanOrEqual(4);

      for (const ev of events) {
        expect(ev).not.toHaveProperty('actor_name');
        expect(ev.metadata).not.toHaveProperty('force');
        expect(ev.metadata).not.toHaveProperty('previous_cleaner_id');
        expect(ev.metadata).not.toHaveProperty('override_reason');
        expect(ev.metadata).not.toHaveProperty('provider_refund_id');
        expect(ev.metadata).not.toHaveProperty('reason');
      }

      const serializedEvents = JSON.stringify(events);
      expect(serializedEvents).not.toContain('Eleanor Vance');
      expect(serializedEvents).not.toContain('Internal VIP forced dispatch');
      expect(serializedEvents).not.toContain('Internal roster rebalance');
      expect(serializedEvents).not.toContain('InternalOpsCode-7741');
      expect(serializedEvents).not.toContain('sim_re_');
      expect(serializedEvents).not.toContain('previous_cleaner_id');
      expect(serializedEvents).not.toContain('provider_refund_id');
    });

    it('redacts customer_phone, address_line2, and cleaning_instructions on cleaner view for completed and cancelled bookings', async () => {
      const managerAuth = await loginAs(app, 'manager@thamesmayfair.co.uk');
      const sofiaAuth = await loginAs(app, 'sofia.kowalski@thamesmayfair.co.uk');
      const ameliaAuth = await loginAs(app, 'amelia.clark@thamesmayfair.co.uk');

      // 1. Completed booking (TMC-2026-1005 assigned to Sofia)
      const completedBooking =
        bookingModel.findBookingByReference('TMC-2026-1005');
      expect(completedBooking.status).toBe('completed');
      expect(completedBooking.address_line2).toBe('Mansion Flat 4B');
      expect(completedBooking.cleaning_instructions).toContain(
        'Balcony planters'
      );

      const sofiaHistoryRes = await request(app)
        .get('/api/cleaner/jobs?bucket=history')
        .set('Authorization', `Bearer ${sofiaAuth.token}`);
      expect(sofiaHistoryRes.status).toBe(200);
      const completedFromList = sofiaHistoryRes.body.jobs.find(
        (j) => j.id === completedBooking.id
      );
      expect(completedFromList).toBeTruthy();
      expect(completedFromList.customer_phone).toBeNull();
      expect(completedFromList.address_line2).toBe('');
      expect(completedFromList.cleaning_instructions).toBe('');

      const completedDetailRes = await request(app)
        .get(`/api/cleaner/jobs/${completedBooking.id}`)
        .set('Authorization', `Bearer ${sofiaAuth.token}`);
      expect(completedDetailRes.status).toBe(200);
      expect(completedDetailRes.body.job.customer_phone).toBeNull();
      expect(completedDetailRes.body.job.address_line2).toBe('');
      expect(completedDetailRes.body.job.cleaning_instructions).toBe('');
      const completedJson = JSON.stringify(completedDetailRes.body.job);
      expect(completedJson).not.toContain('Mansion Flat 4B');
      expect(completedJson).not.toContain('Balcony planters');
      expect(completedJson).not.toContain('+44 7700 900202');

      // 2. Cancelled booking (TMC-2026-1002 assigned to Amelia)
      const assignedBooking =
        bookingModel.findBookingByReference('TMC-2026-1002');
      expect(assignedBooking.cleaner_id).toBe(ameliaAuth.user.id);

      // Visible while active
      const activeDetailRes = await request(app)
        .get(`/api/cleaner/jobs/${assignedBooking.id}`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`);
      expect(activeDetailRes.status).toBe(200);
      expect(activeDetailRes.body.job.customer_phone).toBe('+44 7700 900202');
      expect(activeDetailRes.body.job.address_line2).toBe('Flat 4B');
      expect(activeDetailRes.body.job.cleaning_instructions).toContain(
        'Ring intercom 4B'
      );

      // Cancel booking
      const cancelRes = await request(app)
        .post(`/api/manager/bookings/${assignedBooking.id}/cancel`)
        .set('Authorization', `Bearer ${managerAuth.token}`)
        .send({ reason: 'Client postponed trip' });
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.body.booking.status).toBe('cancelled');

      // Redacted in both all-jobs list and job detail once cancelled
      const ameliaAllJobsRes = await request(app)
        .get('/api/cleaner/jobs?bucket=all')
        .set('Authorization', `Bearer ${ameliaAuth.token}`);
      expect(ameliaAllJobsRes.status).toBe(200);
      const cancelledFromList = ameliaAllJobsRes.body.jobs.find(
        (j) => j.id === assignedBooking.id
      );
      expect(cancelledFromList).toBeTruthy();
      expect(cancelledFromList.status).toBe('cancelled');
      expect(cancelledFromList.customer_phone).toBeNull();
      expect(cancelledFromList.address_line2).toBe('');
      expect(cancelledFromList.cleaning_instructions).toBe('');

      const cancelledDetailRes = await request(app)
        .get(`/api/cleaner/jobs/${assignedBooking.id}`)
        .set('Authorization', `Bearer ${ameliaAuth.token}`);
      expect(cancelledDetailRes.status).toBe(200);
      expect(cancelledDetailRes.body.job.customer_phone).toBeNull();
      expect(cancelledDetailRes.body.job.address_line2).toBe('');
      expect(cancelledDetailRes.body.job.cleaning_instructions).toBe('');
      const cancelledJson = JSON.stringify(cancelledDetailRes.body.job);
      expect(cancelledJson).not.toContain('Flat 4B');
      expect(cancelledJson).not.toContain('Ring intercom 4B');
      expect(cancelledJson).not.toContain('+44 7700 900202');
    });
  });
});
