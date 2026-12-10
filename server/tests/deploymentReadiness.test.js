process.env.DB_PATH = ':memory:';

import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, initDb, queryGet } from '../src/config/db.js';
import {
  buildCorsOrigins,
  env,
  validateProductionJwtSecret
} from '../src/config/env.js';
import { createRateLimiter } from '../src/middleware/rateLimit.js';
import { createApp } from '../src/app.js';
import {
  bootstrapInitialManager,
  runSeed,
  seedBaseline
} from '../src/db/seed.js';

describe('Deployment Readiness (Railway & GitHub Production Hardening)', () => {
  let app;
  let uploadsBefore;

  beforeEach(() => {
    uploadsBefore = new Set(fs.readdirSync(env.uploadsDir));
    initDb(':memory:');
    seedBaseline();
    app = createApp({ corsOrigins: ['https://londonclean.up.railway.app'] });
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

  it('serves production health checks on /api/health and /healthz without leaking paths or secrets', async () => {
    for (const endpoint of ['/api/health', '/healthz']) {
      const res = await request(app).get(endpoint);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.service).toBe('thames-mayfair-cleaning');
      expect(res.body.db).toBe(true);
      expect(res.body.migrationsApplied).toBeGreaterThanOrEqual(1);
      expect(res.body.uploadsWritable).toBe(true);
      expect(typeof res.body.uptimeSeconds).toBe('number');

      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain('cleaning.db');
      expect(serialized).not.toContain(env.jwtSecret);
      expect(serialized).not.toContain('/home/');
    }
  });

  it('rejects missing, short, or placeholder JWT secrets in production and accepts strong secrets', () => {
    expect(() => validateProductionJwtSecret('')).toThrow(/required/i);
    expect(() => validateProductionJwtSecret('short-secret')).toThrow(/32 characters/i);
    expect(() => validateProductionJwtSecret('change_me_in_production')).toThrow(/32 characters|placeholder/i);
    expect(() =>
      validateProductionJwtSecret('replace-with-strong-random-secret')
    ).toThrow(/placeholder/i);

    const strongSecret = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
    expect(validateProductionJwtSecret(strongSecret)).toBe(strongSecret);
  });

  it('builds dynamic CORS allowlists including Railway domains and rejects unauthorized cross-origin requests', async () => {
    const origins = buildCorsOrigins(
      {
        CORS_ORIGINS: 'https://custom.thamesmayfair.co.uk/, http://localhost:5173',
        RAILWAY_PUBLIC_DOMAIN: 'thames-mayfair-prod.up.railway.app'
      },
      'production'
    );
    expect(origins).toEqual([
      'https://custom.thamesmayfair.co.uk',
      'http://localhost:5173',
      'https://thames-mayfair-prod.up.railway.app'
    ]);

    const allowedRes = await request(app)
      .get('/api/public/catalog')
      .set('Origin', 'https://londonclean.up.railway.app');
    expect(allowedRes.status).toBe(200);
    expect(allowedRes.headers['access-control-allow-origin']).toBe(
      'https://londonclean.up.railway.app'
    );

    const blockedRes = await request(app)
      .get('/api/public/catalog')
      .set('Origin', 'https://evil-attacker.example.com');
    expect(blockedRes.status).toBe(403);
    expect(blockedRes.body.error.code).toBe('CORS_NOT_ALLOWED');
  });

  it('preserves existing customized pricing and manager accounts across repeated baseline/bootstrap/seed runs', () => {
    // Customize a service base price in DB
    const db = initDb(':memory:');
    seedBaseline();
    db.prepare('UPDATE services SET base_price_pence = 9900 WHERE slug = ?').run('house');

    // Run baseline + seed again -> custom price MUST NOT be overwritten
    seedBaseline();
    const svc = queryGet('SELECT base_price_pence FROM services WHERE slug = ?', [
      'house'
    ]);
    expect(svc.base_price_pence).toBe(9900);

    // Bootstrap first manager
    const first = bootstrapInitialManager({
      email: 'ops@thamesmayfair.co.uk',
      password: 'VeryStrongProdPassword2026!',
      fullName: 'Prod Lead'
    });
    expect(first.created).toBe(true);

    // Repeated bootstrap must NOT overwrite or duplicate existing manager
    const second = bootstrapInitialManager({
      email: 'attacker-manager@example.com',
      password: 'AnotherPassword2026!',
      fullName: 'Second Lead'
    });
    expect(second.created).toBe(false);
    expect(second.reason).toBe('manager_exists');

    const managers = queryGet("SELECT COUNT(*) AS count FROM users WHERE role = 'manager'");
    expect(Number(managers.count)).toBe(1);
  });

  it('blocks accidental demo seeding in production unless ALLOW_DEMO_SEED=true with a strong SEED_DEMO_PASSWORD', () => {
    const prevEnv = process.env.NODE_ENV;
    const prevAllow = process.env.ALLOW_DEMO_SEED;
    const prevDemoPass = process.env.SEED_DEMO_PASSWORD;

    try {
      process.env.NODE_ENV = 'production';
      delete process.env.ALLOW_DEMO_SEED;
      delete process.env.SEED_DEMO_PASSWORD;

      const prodCounts = runSeed();
      expect(prodCounts.services).toBe(4);
      expect(prodCounts.service_addons).toBe(6);
      expect(prodCounts.users).toBe(0);
      expect(prodCounts.bookings).toBe(0);

      process.env.ALLOW_DEMO_SEED = 'true';
      process.env.SEED_DEMO_PASSWORD = 'weak';
      expect(() => runSeed()).toThrow(/SEED_DEMO_PASSWORD/);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevAllow === undefined) delete process.env.ALLOW_DEMO_SEED;
      else process.env.ALLOW_DEMO_SEED = prevAllow;
      if (prevDemoPass === undefined) delete process.env.SEED_DEMO_PASSWORD;
      else process.env.SEED_DEMO_PASSWORD = prevDemoPass;
    }
  });

  it('enforces rate limiting (429) and safe /uploads headers + JSON 404 for missing files', async () => {
    // Upload static security checks
    const missingRes = await request(app).get('/uploads/does-not-exist.jpg');
    expect(missingRes.status).toBe(404);
    expect(missingRes.body.error.code).toBe('FILE_NOT_FOUND');

    const tempFile = `deploy-check-${Date.now()}.png`;
    fs.writeFileSync(path.join(env.uploadsDir, tempFile), Buffer.from('pngdata'));
    const uploadRes = await request(app).get(`/uploads/${tempFile}`);
    expect(uploadRes.status).toBe(200);
    expect(uploadRes.headers['x-content-type-options']).toBe('nosniff');

    // Rate limiter test (active even in test mode when skipInTest: false)
    const testLimiter = createRateLimiter({
      windowMs: 60_000,
      max: 2,
      keyPrefix: 'unit_test',
      skipInTest: false
    });
    const limitedApp = createApp();
    limitedApp.get('/limited-ping', testLimiter, (_req, res) => res.json({ ok: true }));

    // Use a separate lightweight express check directly via testLimiter
    const reqMock = { ip: '203.0.113.10', socket: {} };
    let statusCode = 200;
    let bodyPayload = null;
    const resMock = {
      headers: {},
      setHeader(k, v) {
        this.headers[k] = v;
      },
      status(code) {
        statusCode = code;
        return this;
      },
      json(data) {
        bodyPayload = data;
        return this;
      }
    };

    let nextCalls = 0;
    testLimiter(reqMock, resMock, () => {
      nextCalls += 1;
    });
    testLimiter(reqMock, resMock, () => {
      nextCalls += 1;
    });
    testLimiter(reqMock, resMock, () => {
      nextCalls += 1;
    });

    expect(nextCalls).toBe(2);
    expect(statusCode).toBe(429);
    expect(bodyPayload.error.code).toBe('RATE_LIMITED');
    expect(resMock.headers['Retry-After']).toBeTruthy();
  });
});
