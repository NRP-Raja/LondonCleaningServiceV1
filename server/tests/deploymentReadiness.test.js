process.env.DB_PATH = ':memory:';

import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, initDb, queryGet } from '../src/config/db.js';
import {
  buildCorsOrigins,
  env,
  isDeployedEnv,
  resolveStoragePaths,
  validateProductionJwtSecret
} from '../src/config/env.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { createRateLimiter } from '../src/middleware/rateLimit.js';
import { createApp } from '../src/app.js';
import { sendNotification } from '../src/services/notificationService.js';
import { signUploadUrl } from '../src/utils/uploadUrls.js';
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
      expect(res.body).not.toHaveProperty('environment');
      expect(res.body).not.toHaveProperty('journalMode');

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

  it('enforces rate limiting (429), disables public /uploads, and serves signed /api/uploads with nosniff + JSON 404 for missing files', async () => {
    // Public static /uploads is disabled (404)
    const missingRes = await request(app).get('/uploads/does-not-exist.jpg');
    expect(missingRes.status).toBe(404);
    expect(missingRes.body.error.code).toBe('FILE_NOT_FOUND');

    const tempFile = `deploy-check-${Date.now()}.png`;
    fs.writeFileSync(path.join(env.uploadsDir, tempFile), Buffer.from('pngdata'));

    const publicUploadRes = await request(app).get(`/uploads/${tempFile}`);
    expect(publicUploadRes.status).toBe(404);
    expect(publicUploadRes.body.error.code).toBe('FILE_NOT_FOUND');

    // Unsigned unauthenticated /api/uploads/<file> returns 401
    const unsignedUploadRes = await request(app).get(`/api/uploads/${tempFile}`);
    expect(unsignedUploadRes.status).toBe(401);
    expect(unsignedUploadRes.body.error.code).toBe('UNAUTHORIZED');

    // Valid signed /api/uploads/<file>?exp=...&sig=... returns 200 with nosniff
    const signedTempUrl = signUploadUrl(tempFile);
    const uploadRes = await request(app).get(signedTempUrl);
    expect(uploadRes.status).toBe(200);
    expect(uploadRes.headers['x-content-type-options']).toBe('nosniff');

    // Valid signed URL for missing file returns 404 FILE_NOT_FOUND
    const signedMissingUrl = signUploadUrl('does-not-exist.jpg');
    const signedMissingRes = await request(app).get(signedMissingUrl);
    expect(signedMissingRes.status).toBe(404);
    expect(signedMissingRes.body.error.code).toBe('FILE_NOT_FOUND');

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

  it('rejects .env.example placeholder and common placeholder patterns in validateProductionJwtSecret', () => {
    expect(() =>
      validateProductionJwtSecret(
        'replace_with_64_hex_chars_from_openssl_rand_hex_32'
      )
    ).toThrow(/placeholder/i);

    for (const placeholder of [
      'replace_with_a_real_64_char_secret_value_in_production',
      'change-me-to-a-strong-secret-value-at-least-32-chars',
      'your_secret_key_that_is_over_32_characters_long',
      'example_jwt_secret_for_documentation_purposes_only',
      'placeholder-secret-string-that-is-over-32-characters',
      'output_from_openssl_rand_hex_32_goes_here_please'
    ]) {
      expect(() => validateProductionJwtSecret(placeholder)).toThrow(
        /placeholder/i
      );
    }
  });

  it('classifies deployed vs local environments via isDeployedEnv', () => {
    expect(isDeployedEnv()).toBe(false);
    expect(isDeployedEnv(undefined)).toBe(false);
    expect(isDeployedEnv('')).toBe(false);
    expect(isDeployedEnv('   ')).toBe(false);
    expect(isDeployedEnv('development')).toBe(false);
    expect(isDeployedEnv('DEVELOPMENT')).toBe(false);
    expect(isDeployedEnv('test')).toBe(false);
    expect(isDeployedEnv('TEST')).toBe(false);

    expect(isDeployedEnv('production')).toBe(true);
    expect(isDeployedEnv('PRODUCTION')).toBe(true);
    expect(isDeployedEnv('staging')).toBe(true);
    expect(isDeployedEnv('STAGING')).toBe(true);
    expect(isDeployedEnv('preview')).toBe(true);
  });

  it('does not add localhost CORS fallbacks in staging and blocks localhost origin in staging app', async () => {
    expect(buildCorsOrigins({}, 'staging')).toEqual([]);
    expect(buildCorsOrigins({}, 'production')).toEqual([]);
    expect(buildCorsOrigins({}, 'development')).toEqual([
      'http://localhost:5173',
      'http://127.0.0.1:5173'
    ]);

    const prevNodeEnv = env.nodeEnv;
    try {
      env.nodeEnv = 'staging';
      const stagingApp = createApp({
        corsOrigins: ['https://staging.thamesmayfair.co.uk']
      });
      const blockedLocal = await request(stagingApp)
        .get('/api/public/catalog')
        .set('Origin', 'http://localhost:5173');
      expect(blockedLocal.status).toBe(403);
      expect(blockedLocal.body.error.code).toBe('CORS_NOT_ALLOWED');
    } finally {
      env.nodeEnv = prevNodeEnv;
    }
  });

  it('blocks accidental demo seeding in staging unless ALLOW_DEMO_SEED=true with a strong SEED_DEMO_PASSWORD', () => {
    const prevEnv = process.env.NODE_ENV;
    const prevAllow = process.env.ALLOW_DEMO_SEED;
    const prevDemoPass = process.env.SEED_DEMO_PASSWORD;

    try {
      process.env.NODE_ENV = 'staging';
      delete process.env.ALLOW_DEMO_SEED;
      delete process.env.SEED_DEMO_PASSWORD;

      const stagingCounts = runSeed();
      expect(stagingCounts.services).toBe(4);
      expect(stagingCounts.service_addons).toBe(6);
      expect(stagingCounts.users).toBe(0);
      expect(stagingCounts.bookings).toBe(0);

      process.env.ALLOW_DEMO_SEED = 'true';
      process.env.SEED_DEMO_PASSWORD = 'too-short';
      expect(() => runSeed()).toThrow(/SEED_DEMO_PASSWORD/);

      process.env.SEED_DEMO_PASSWORD = 'StrongStagingSeedPassword2026!';
      const allowedCounts = runSeed();
      expect(allowedCounts.users).toBeGreaterThan(0);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevAllow === undefined) delete process.env.ALLOW_DEMO_SEED;
      else process.env.ALLOW_DEMO_SEED = prevAllow;
      if (prevDemoPass === undefined) delete process.env.SEED_DEMO_PASSWORD;
      else process.env.SEED_DEMO_PASSWORD = prevDemoPass;
    }
  });

  it('resolves persistent storage paths under DATA_DIR and guards against outside overrides in deployed envs', () => {
    const fakeRoot = path.resolve('app-root');
    const volumeRoot = path.resolve('/data');

    const defaults = resolveStoragePaths(
      { DATA_DIR: '/data' },
      fakeRoot,
      'production'
    );
    expect(defaults.volumeDir).toBe(volumeRoot);
    expect(defaults.dbPath).toBe(path.join(volumeRoot, 'db', 'cleaning.db'));
    expect(defaults.uploadsDir).toBe(path.join(volumeRoot, 'uploads'));

    const railwayDefaults = resolveStoragePaths(
      { RAILWAY_VOLUME_MOUNT_PATH: '/data' },
      fakeRoot,
      'staging'
    );
    expect(railwayDefaults.dbPath).toBe(
      path.join(volumeRoot, 'db', 'cleaning.db')
    );
    expect(railwayDefaults.uploadsDir).toBe(path.join(volumeRoot, 'uploads'));

    for (const deployedMode of ['production', 'staging']) {
      expect(() =>
        resolveStoragePaths(
          { DATA_DIR: '/data', DB_PATH: './server/data/cleaning.db' },
          fakeRoot,
          deployedMode
        )
      ).toThrow(/DB_PATH.*DATA_DIR|RAILWAY_VOLUME_MOUNT_PATH/i);

      expect(() =>
        resolveStoragePaths(
          { DATA_DIR: '/data', UPLOADS_DIR: './server/uploads' },
          fakeRoot,
          deployedMode
        )
      ).toThrow(/UPLOADS_DIR.*DATA_DIR|RAILWAY_VOLUME_MOUNT_PATH/i);

      expect(() =>
        resolveStoragePaths(
          { DATA_DIR: '/data', DB_PATH: '/data2/cleaning.db' },
          fakeRoot,
          deployedMode
        )
      ).toThrow(/DB_PATH/i);
    }

    const insideVolume = resolveStoragePaths(
      {
        DATA_DIR: '/data',
        DB_PATH: '/data/custom/sqlite.db',
        UPLOADS_DIR: '/data/custom-uploads'
      },
      fakeRoot,
      'production'
    );
    expect(insideVolume.dbPath).toBe(
      path.resolve('/data/custom/sqlite.db')
    );
    expect(insideVolume.uploadsDir).toBe(
      path.resolve('/data/custom-uploads')
    );

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const devOverride = resolveStoragePaths(
        { DATA_DIR: '/data', DB_PATH: './server/data/cleaning.db' },
        fakeRoot,
        'development'
      );
      expect(devOverride.dbPath).toBe(
        path.resolve(fakeRoot, './server/data/cleaning.db')
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }

    const testMemory = resolveStoragePaths(
      { DATA_DIR: '/data', DB_PATH: ':memory:' },
      fakeRoot,
      'test'
    );
    expect(testMemory.dbPath).toBe(':memory:');
    expect(testMemory.uploadsDir).toBe(path.join(volumeRoot, 'uploads'));
  });

  it('hides internal error codes and messages in errorHandler for staging and production', () => {
    const prevNodeEnv = env.nodeEnv;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      for (const deployedMode of ['staging', 'production']) {
        env.nodeEnv = deployedMode;
        let statusCode = null;
        let payload = null;
        const resMock = {
          status(code) {
            statusCode = code;
            return this;
          },
          json(body) {
            payload = body;
            return this;
          }
        };

        const internalErr = new Error('SQLite internal failure at /data/db');
        internalErr.code = 'E_SECRET_INTERNAL_CODE';

        errorHandler(internalErr, {}, resMock, () => {});
        expect(statusCode).toBe(500);
        expect(payload).toEqual({
          error: {
            code: 'INTERNAL_SERVER_ERROR',
            message: 'An unexpected error occurred.',
            details: null
          }
        });
      }

      env.nodeEnv = 'development';
      let devStatus = null;
      let devPayload = null;
      const devRes = {
        status(code) {
          devStatus = code;
          return this;
        },
        json(body) {
          devPayload = body;
          return this;
        }
      };
      const devErr = new Error('Detailed dev error');
      devErr.code = 'CUSTOM_DEV_CODE';
      errorHandler(devErr, {}, devRes, () => {});
      expect(devStatus).toBe(500);
      expect(devPayload.error.code).toBe('CUSTOM_DEV_CODE');
      expect(devPayload.error.message).toBe('Detailed dev error');
    } finally {
      env.nodeEnv = prevNodeEnv;
      errorSpy.mockRestore();
    }
  });

  it('masks recipient email addresses in email logs for staging as well as production', () => {
    const prevEnv = process.env.NODE_ENV;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      for (const deployedMode of ['staging', 'production']) {
        logSpy.mockClear();
        process.env.NODE_ENV = deployedMode;
        sendNotification({
          recipientEmail: 'client.private@example.co.uk',
          type: 'staging_mask_check',
          title: 'Mask Check',
          message: 'Verify log masking',
          channel: 'email'
        });

        expect(logSpy).toHaveBeenCalledTimes(1);
        const logged = String(logSpy.mock.calls[0][0]);
        expect(logged).toContain('c***@example.co.uk');
        expect(logged).not.toContain('client.private@example.co.uk');
      }
    } finally {
      process.env.NODE_ENV = prevEnv;
      logSpy.mockRestore();
    }
  });
});
