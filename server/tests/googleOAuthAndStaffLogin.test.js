process.env.DB_PATH = ':memory:';

import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, initDb, queryGet } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { runSeed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';
import { COOKIE_NAME } from '../src/middleware/auth.js';
import {
  googleOAuthService,
  setGoogleOAuthFetchImpl,
  userRepository
} from '../src/modules/auth/index.js';

const TEST_GOOGLE_CLIENT_ID =
  '482910384756-tmclondon2026.apps.googleusercontent.com';
const TEST_GOOGLE_CLIENT_SECRET = 'GOCSPX-ThamesMayfairTestClientSecret2026';

function findCookieHeader(setCookieHeaders, cookieName) {
  return (setCookieHeaders || []).find((header) =>
    header.startsWith(`${cookieName}=`)
  );
}

function extractCookiePair(setCookieHeaders, cookieName) {
  const header = findCookieHeader(setCookieHeaders, cookieName);
  if (!header) return null;
  return header.split(';')[0];
}

function extractRawCookieValue(setCookieHeaders, cookieName) {
  const pair = extractCookiePair(setCookieHeaders, cookieName);
  if (!pair) return '';
  return decodeURIComponent(pair.slice(`${cookieName}=`.length));
}

function hasIssuedAuthCookie(setCookieHeaders) {
  const rawValue = extractRawCookieValue(setCookieHeaders, COOKIE_NAME);
  return Boolean(rawValue && rawValue.trim().length > 0);
}

function buildFakeIdToken(claims) {
  const header = Buffer.from(
    JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'google-test-kid-1' })
  ).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = Buffer.from('simulated-google-rs256-signature').toString(
    'base64url'
  );
  return `${header}.${payload}.${signature}`;
}

function createMockGoogleFetch({
  sub,
  email,
  email_verified = true,
  name = 'Test Google Customer',
  picture = 'https://lh3.googleusercontent.com/a/test-avatar',
  includeIdToken = true,
  nonceOverride,
  audOverride
}) {
  const calls = [];

  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });

    if (String(url) === 'https://oauth2.googleapis.com/token') {
      const bodyParams = new URLSearchParams(String(options.body || ''));
      const responsePayload = {
        access_token: `ya29.mock-access-token-${sub}`,
        expires_in: 3599,
        token_type: 'Bearer',
        scope: 'openid email profile'
      };

      if (includeIdToken) {
        responsePayload.id_token = buildFakeIdToken({
          iss: 'https://accounts.google.com',
          aud: audOverride ?? bodyParams.get('client_id'),
          sub,
          email,
          email_verified,
          name,
          picture,
          ...(nonceOverride !== undefined ? { nonce: nonceOverride } : {}),
          iat: Math.floor(Date.now() / 1000) - 5,
          exp: Math.floor(Date.now() / 1000) + 3600
        });
      }

      return {
        ok: true,
        status: 200,
        async json() {
          return responsePayload;
        }
      };
    }

    if (String(url) === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            sub,
            email,
            email_verified,
            name,
            picture
          };
        }
      };
    }

    throw new Error(`Unexpected fetch URL in Google OAuth test: ${url}`);
  };

  return { fetchImpl, calls };
}

async function startGoogleOAuthFlow(app) {
  const res = await request(app).get('/api/auth/google');
  expect(res.status).toBe(302);

  const location = res.headers.location;
  expect(location).toBeTruthy();
  const redirectUrl = new URL(location);

  const setCookies = res.headers['set-cookie'] || [];
  const stateCookieHeader = findCookieHeader(
    setCookies,
    googleOAuthService.OAUTH_STATE_COOKIE
  );
  expect(stateCookieHeader).toBeTruthy();

  const stateCookiePair = extractCookiePair(
    setCookies,
    googleOAuthService.OAUTH_STATE_COOKIE
  );
  const stateCookieToken = extractRawCookieValue(
    setCookies,
    googleOAuthService.OAUTH_STATE_COOKIE
  );

  return {
    res,
    redirectUrl,
    state: redirectUrl.searchParams.get('state'),
    nonce: redirectUrl.searchParams.get('nonce'),
    codeChallenge: redirectUrl.searchParams.get('code_challenge'),
    stateCookieHeader,
    stateCookiePair,
    stateCookieToken
  };
}

describe('Google OAuth 2.0 / OIDC (Customer-Only) & Staff Sign-In Enforcement', () => {
  let app;
  let savedEnv;

  beforeEach(() => {
    savedEnv = {
      GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
      GOOGLE_CALLBACK_URL: process.env.GOOGLE_CALLBACK_URL,
      RAILWAY_PUBLIC_DOMAIN: process.env.RAILWAY_PUBLIC_DOMAIN
    };

    process.env.GOOGLE_CLIENT_ID = TEST_GOOGLE_CLIENT_ID;
    process.env.GOOGLE_CLIENT_SECRET = TEST_GOOGLE_CLIENT_SECRET;
    delete process.env.GOOGLE_CALLBACK_URL;
    delete process.env.RAILWAY_PUBLIC_DOMAIN;

    env.googleClientId = undefined;
    env.googleClientSecret = undefined;
    env.googleCallbackUrl = undefined;

    setGoogleOAuthFetchImpl(null);
    initDb(':memory:');
    runSeed();
    app = createApp();
  });

  afterEach(() => {
    setGoogleOAuthFetchImpl(null);

    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }

    env.googleClientId = undefined;
    env.googleClientSecret = undefined;
    env.googleCallbackUrl = undefined;

    closeDb();
  });

  it('reports Google provider availability accurately and degrades gracefully when unconfigured', async () => {
    const enabledRes = await request(app).get('/api/auth/providers');
    expect(enabledRes.status).toBe(200);
    expect(enabledRes.body).toEqual({ google: true });

    delete process.env.GOOGLE_CLIENT_SECRET;
    const disabledRes = await request(app).get('/api/auth/providers');
    expect(disabledRes.status).toBe(200);
    expect(disabledRes.body).toEqual({ google: false });

    const startDisabled = await request(app).get('/api/auth/google');
    expect(startDisabled.status).toBe(302);
    expect(startDisabled.headers.location).toBe(
      '/login?oauth_error=google_not_configured'
    );
    expect(hasIssuedAuthCookie(startDisabled.headers['set-cookie'])).toBe(
      false
    );
  });

  it('redirects GET /api/auth/google to Google with RAILWAY_PUBLIC_DOMAIN / host callback, PKCE S256, state, and HttpOnly state cookie', async () => {
    // 1. Railway production public domain resolution
    process.env.RAILWAY_PUBLIC_DOMAIN =
      'londoncleaningservicev1-production.up.railway.app';

    const railwayStart = await startGoogleOAuthFlow(app);
    expect(railwayStart.redirectUrl.origin).toBe('https://accounts.google.com');
    expect(railwayStart.redirectUrl.pathname).toBe('/o/oauth2/v2/auth');
    expect(railwayStart.redirectUrl.searchParams.get('client_id')).toBe(
      TEST_GOOGLE_CLIENT_ID
    );
    expect(railwayStart.redirectUrl.searchParams.get('redirect_uri')).toBe(
      'https://londoncleaningservicev1-production.up.railway.app/api/auth/callback/google'
    );
    expect(railwayStart.redirectUrl.searchParams.get('response_type')).toBe(
      'code'
    );
    expect(railwayStart.redirectUrl.searchParams.get('scope')).toBe(
      'openid email profile'
    );
    expect(
      railwayStart.redirectUrl.searchParams.get('code_challenge_method')
    ).toBe('S256');
    expect(railwayStart.codeChallenge).toBeTruthy();
    expect(railwayStart.state).toBeTruthy();
    expect(railwayStart.nonce).toBeTruthy();
    expect(railwayStart.stateCookieHeader).toMatch(/HttpOnly/i);
    expect(railwayStart.stateCookieHeader).toMatch(/SameSite=Lax/i);

    const decodedState = jwt.verify(
      railwayStart.stateCookieToken,
      env.jwtSecret,
      { algorithms: ['HS256'] }
    );
    expect(decodedState.purpose).toBe('google_oauth_state');
    expect(decodedState.state).toBe(railwayStart.state);
    expect(decodedState.nonce).toBe(railwayStart.nonce);
    expect(decodedState.redirectUri).toBe(
      'https://londoncleaningservicev1-production.up.railway.app/api/auth/callback/google'
    );

    const expectedChallenge = crypto
      .createHash('sha256')
      .update(decodedState.codeVerifier)
      .digest('base64url');
    expect(railwayStart.codeChallenge).toBe(expectedChallenge);

    // 2. Host-based fallback when RAILWAY_PUBLIC_DOMAIN is not set
    delete process.env.RAILWAY_PUBLIC_DOMAIN;
    const hostStart = await request(app)
      .get('/api/auth/google')
      .set('Host', 'localhost:4000');
    expect(hostStart.status).toBe(302);
    const hostRedirect = new URL(hostStart.headers.location);
    expect(hostRedirect.searchParams.get('redirect_uri')).toBe(
      'http://localhost:4000/api/auth/callback/google'
    );
  });

  it('creates a new verified customer on GET /api/auth/callback/google, sets HttpOnly auth cookie, and authenticates /api/auth/session', async () => {
    const start = await startGoogleOAuthFlow(app);
    const newEmail = 'sophie.kensington@example.co.uk';
    const googleSub = 'google-oauth2-sub-sophie-10001';

    const { fetchImpl, calls } = createMockGoogleFetch({
      sub: googleSub,
      email: newEmail,
      email_verified: true,
      name: 'Sophie Kensington',
      nonceOverride: start.nonce
    });
    setGoogleOAuthFetchImpl(fetchImpl);

    const callbackRes = await request(app)
      .get('/api/auth/callback/google')
      .set('Cookie', [start.stateCookiePair])
      .query({
        code: '4/0AdQt8qhMockAuthCodeNewCustomer',
        state: start.state
      });

    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.location).toBe('/customer');

    // Confirm PKCE code_verifier & credentials were sent to Google token endpoint
    expect(calls.length).toBe(2);
    expect(calls[0].url).toBe('https://oauth2.googleapis.com/token');
    const sentTokenParams = new URLSearchParams(calls[0].options.body);
    expect(sentTokenParams.get('code')).toBe(
      '4/0AdQt8qhMockAuthCodeNewCustomer'
    );
    expect(sentTokenParams.get('client_id')).toBe(TEST_GOOGLE_CLIENT_ID);
    expect(sentTokenParams.get('client_secret')).toBe(
      TEST_GOOGLE_CLIENT_SECRET
    );
    expect(sentTokenParams.get('grant_type')).toBe('authorization_code');
    expect(sentTokenParams.get('code_verifier')).toBeTruthy();

    // Confirm HttpOnly session cookie issued and OAuth state cookie cleared
    const setCookies = callbackRes.headers['set-cookie'] || [];
    const authCookieHeader = findCookieHeader(setCookies, COOKIE_NAME);
    expect(authCookieHeader).toBeTruthy();
    expect(authCookieHeader).toMatch(/HttpOnly/i);
    expect(hasIssuedAuthCookie(setCookies)).toBe(true);

    const clearedStateHeader = findCookieHeader(
      setCookies,
      googleOAuthService.OAUTH_STATE_COOKIE
    );
    expect(clearedStateHeader).toMatch(/Expires=Thu, 01 Jan 1970/i);

    // Confirm DB user record is role='customer', is_verified=1, google_id populated
    const createdUser = userRepository.findAuthByEmail(newEmail);
    expect(createdUser).toBeTruthy();
    expect(createdUser.role).toBe('customer');
    expect(createdUser.is_verified).toBe(1);
    expect(createdUser.email_verified_at).toBeTruthy();
    expect(createdUser.google_id).toBe(googleSub);
    expect(createdUser.full_name).toBe('Sophie Kensington');

    const auditEntry = queryGet(
      `SELECT action, actor_role FROM audit_logs WHERE target_type = 'user' AND target_id = ? AND action = 'auth.oauth_google_register'`,
      [String(createdUser.id)]
    );
    expect(auditEntry).toBeTruthy();
    expect(auditEntry.actor_role).toBe('customer');

    // Confirm session cookie authenticates GET /api/auth/session
    const authCookiePair = extractCookiePair(setCookies, COOKIE_NAME);
    const sessionRes = await request(app)
      .get('/api/auth/session')
      .set('Cookie', [authCookiePair]);

    expect(sessionRes.status).toBe(200);
    expect(sessionRes.body.authenticated).toBe(true);
    expect(sessionRes.body.user.id).toBe(createdUser.id);
    expect(sessionRes.body.user.email).toBe(newEmail);
    expect(sessionRes.body.user.role).toBe('customer');
    expect(sessionRes.body.user.is_verified).toBe(1);

    // Repeat Google login reuses the same customer account without duplicating
    const repeatStart = await startGoogleOAuthFlow(app);
    const repeatMock = createMockGoogleFetch({
      sub: googleSub,
      email: newEmail,
      email_verified: true,
      name: 'Sophie Kensington',
      nonceOverride: repeatStart.nonce
    });
    setGoogleOAuthFetchImpl(repeatMock.fetchImpl);

    const repeatRes = await request(app)
      .get('/api/auth/callback/google')
      .set('Cookie', [repeatStart.stateCookiePair])
      .query({ code: '4/0RepeatCode', state: repeatStart.state });

    expect(repeatRes.status).toBe(302);
    expect(repeatRes.headers.location).toBe('/customer');
    const totalMatches = queryGet(
      'SELECT COUNT(*) AS count FROM users WHERE lower(email) = lower(?)',
      [newEmail]
    );
    expect(Number(totalMatches.count)).toBe(1);
  });

  it('auto-links existing password customer (oliver.bennett@example.co.uk) on Google OAuth while preserving password login', async () => {
    const oliverBefore = userRepository.findAuthByEmail(
      'oliver.bennett@example.co.uk'
    );
    expect(oliverBefore).toBeTruthy();
    expect(oliverBefore.role).toBe('customer');
    expect(oliverBefore.google_id).toBeNull();

    const start = await startGoogleOAuthFlow(app);
    const oliverGoogleSub = 'google-oauth2-sub-oliver-bennett-777';

    const { fetchImpl } = createMockGoogleFetch({
      sub: oliverGoogleSub,
      email: 'Oliver.Bennett@example.co.uk',
      email_verified: true,
      name: 'Oliver Bennett',
      nonceOverride: start.nonce
    });
    setGoogleOAuthFetchImpl(fetchImpl);

    const callbackRes = await request(app)
      .get('/api/auth/callback/google')
      .set('Cookie', [start.stateCookiePair])
      .query({
        code: '4/0OliverLinkCode',
        state: start.state
      });

    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.location).toBe('/customer');
    expect(hasIssuedAuthCookie(callbackRes.headers['set-cookie'])).toBe(true);

    const oliverAfter = userRepository.findAuthByEmail(
      'oliver.bennett@example.co.uk'
    );
    expect(oliverAfter.id).toBe(oliverBefore.id);
    expect(oliverAfter.google_id).toBe(oliverGoogleSub);
    expect(oliverAfter.is_verified).toBe(1);
    expect(oliverAfter.password_hash).toBe(oliverBefore.password_hash);

    const authCookiePair = extractCookiePair(
      callbackRes.headers['set-cookie'],
      COOKIE_NAME
    );
    const sessionRes = await request(app)
      .get('/api/auth/session')
      .set('Cookie', [authCookiePair]);
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.body.authenticated).toBe(true);
    expect(sessionRes.body.user.id).toBe(oliverBefore.id);

    // Existing email/password login MUST still work afterward
    const passwordLoginRes = await request(app)
      .post('/api/auth/login')
      .send({
        email: 'oliver.bennett@example.co.uk',
        password: 'LondonClean2026!'
      });

    expect(passwordLoginRes.status).toBe(200);
    expect(passwordLoginRes.body.user.id).toBe(oliverBefore.id);
    expect(passwordLoginRes.body.user.role).toBe('customer');
    expect(hasIssuedAuthCookie(passwordLoginRes.headers['set-cookie'])).toBe(
      true
    );

    // Attempting to link a conflicting Google subject to Oliver's email is rejected safely
    const conflictStart = await startGoogleOAuthFlow(app);
    const conflictMock = createMockGoogleFetch({
      sub: 'google-oauth2-sub-different-subject-999',
      email: 'oliver.bennett@example.co.uk',
      email_verified: true,
      name: 'Impostor Subject',
      nonceOverride: conflictStart.nonce
    });
    setGoogleOAuthFetchImpl(conflictMock.fetchImpl);

    const conflictRes = await request(app)
      .get('/api/auth/callback/google')
      .set('Cookie', [conflictStart.stateCookiePair])
      .query({ code: '4/0ConflictCode', state: conflictStart.state });

    expect(conflictRes.status).toBe(302);
    expect(conflictRes.headers.location).toBe('/login?oauth_error=oauth_failed');
    expect(hasIssuedAuthCookie(conflictRes.headers['set-cookie'])).toBe(false);
    expect(
      userRepository.findAuthByEmail('oliver.bennett@example.co.uk').google_id
    ).toBe(oliverGoogleSub);
  });

  it('blocks manager and cleaner accounts on Google OAuth callback without issuing an auth cookie', async () => {
    const staffAccounts = [
      {
        email: 'manager@thamesmayfair.co.uk',
        sub: 'google-sub-manager-01',
        name: ' Eleanor Vance '
      },
      {
        email: 'amelia.clark@thamesmayfair.co.uk',
        sub: 'google-sub-cleaner-01',
        name: 'Amelia Clark'
      }
    ];

    for (const staff of staffAccounts) {
      const start = await startGoogleOAuthFlow(app);
      const { fetchImpl } = createMockGoogleFetch({
        sub: staff.sub,
        email: staff.email,
        email_verified: true,
        name: staff.name,
        nonceOverride: start.nonce
      });
      setGoogleOAuthFetchImpl(fetchImpl);

      const callbackRes = await request(app)
        .get('/api/auth/callback/google')
        .set('Cookie', [start.stateCookiePair])
        .query({
          code: `4/0StaffAttempt-${staff.sub}`,
          state: start.state
        });

      expect(callbackRes.status).toBe(302);
      expect(callbackRes.headers.location).toBe(
        '/login?oauth_error=staff_use_password'
      );
      expect(hasIssuedAuthCookie(callbackRes.headers['set-cookie'])).toBe(
        false
      );

      const dbStaff = userRepository.findAuthByEmail(staff.email);
      expect(dbStaff.google_id).toBeNull();

      const blockedAudit = queryGet(
        `SELECT action, reason FROM audit_logs WHERE target_type = 'user' AND target_id = ? AND action = 'auth.oauth_google_blocked_role'`,
        [String(dbStaff.id)]
      );
      expect(blockedAudit).toBeTruthy();
      expect(blockedAudit.reason).toBe('staff_use_password_login');
    }
  });

  it('rejects missing/tampered state, access_denied, unverified Google email, and deactivated accounts without issuing a session cookie', async () => {
    // 1. Missing state cookie
    const missingCookieMock = createMockGoogleFetch({
      sub: 'google-sub-never-called',
      email: 'never@example.co.uk',
      email_verified: true
    });
    setGoogleOAuthFetchImpl(missingCookieMock.fetchImpl);

    const missingCookieRes = await request(app)
      .get('/api/auth/callback/google')
      .query({ code: '4/0SomeCode', state: 'some-state' });

    expect(missingCookieRes.status).toBe(302);
    expect(missingCookieRes.headers.location).toBe(
      '/login?oauth_error=invalid_state'
    );
    expect(hasIssuedAuthCookie(missingCookieRes.headers['set-cookie'])).toBe(
      false
    );
    expect(missingCookieMock.calls.length).toBe(0);

    // 2. Tampered query state against valid state cookie
    const startTampered = await startGoogleOAuthFlow(app);
    const tamperedRes = await request(app)
      .get('/api/auth/callback/google')
      .set('Cookie', [startTampered.stateCookiePair])
      .query({
        code: '4/0SomeCode',
        state: `${startTampered.state}-tampered`
      });

    expect(tamperedRes.status).toBe(302);
    expect(tamperedRes.headers.location).toBe(
      '/login?oauth_error=invalid_state'
    );
    expect(hasIssuedAuthCookie(tamperedRes.headers['set-cookie'])).toBe(false);
    expect(missingCookieMock.calls.length).toBe(0);

    // 3. Forged state cookie signed with an attacker JWT secret
    const forgedToken = jwt.sign(
      {
        purpose: 'google_oauth_state',
        state: 'attacker-state',
        nonce: 'attacker-nonce',
        codeVerifier: 'attacker-verifier',
        redirectUri: 'http://localhost:4000/api/auth/callback/google'
      },
      'wrong-signing-secret-0123456789abcdef',
      { algorithm: 'HS256', expiresIn: '10m' }
    );
    const forgedRes = await request(app)
      .get('/api/auth/callback/google')
      .set('Cookie', [
        `${googleOAuthService.OAUTH_STATE_COOKIE}=${encodeURIComponent(forgedToken)}`
      ])
      .query({ code: '4/0ForgedCode', state: 'attacker-state' });

    expect(forgedRes.status).toBe(302);
    expect(forgedRes.headers.location).toBe('/login?oauth_error=invalid_state');
    expect(hasIssuedAuthCookie(forgedRes.headers['set-cookie'])).toBe(false);

    // 4. User cancelled consent on Google (?error=access_denied)
    const startDenied = await startGoogleOAuthFlow(app);
    const deniedRes = await request(app)
      .get('/api/auth/callback/google')
      .set('Cookie', [startDenied.stateCookiePair])
      .query({ error: 'access_denied', state: startDenied.state });

    expect(deniedRes.status).toBe(302);
    expect(deniedRes.headers.location).toBe('/login?oauth_error=access_denied');
    expect(hasIssuedAuthCookie(deniedRes.headers['set-cookie'])).toBe(false);

    // 5. Google returns email_verified: false
    const startUnverified = await startGoogleOAuthFlow(app);
    const unverifiedEmail = 'unverified.google.user@example.co.uk';
    const unverifiedMock = createMockGoogleFetch({
      sub: 'google-sub-unverified-email',
      email: unverifiedEmail,
      email_verified: false,
      name: 'Unverified Google User',
      nonceOverride: startUnverified.nonce
    });
    setGoogleOAuthFetchImpl(unverifiedMock.fetchImpl);

    const unverifiedRes = await request(app)
      .get('/api/auth/callback/google')
      .set('Cookie', [startUnverified.stateCookiePair])
      .query({ code: '4/0UnverifiedCode', state: startUnverified.state });

    expect(unverifiedRes.status).toBe(302);
    expect(unverifiedRes.headers.location).toBe(
      '/login?oauth_error=email_unverified'
    );
    expect(hasIssuedAuthCookie(unverifiedRes.headers['set-cookie'])).toBe(
      false
    );
    expect(userRepository.findAuthByEmail(unverifiedEmail)).toBeNull();

    // 6. Deactivated customer account is blocked cleanly
    const oliver = userRepository.findAuthByEmail(
      'oliver.bennett@example.co.uk'
    );
    userRepository.updateUser(oliver.id, { is_active: false });

    const startInactive = await startGoogleOAuthFlow(app);
    const inactiveMock = createMockGoogleFetch({
      sub: 'google-sub-inactive-oliver',
      email: 'oliver.bennett@example.co.uk',
      email_verified: true,
      name: 'Oliver Bennett',
      nonceOverride: startInactive.nonce
    });
    setGoogleOAuthFetchImpl(inactiveMock.fetchImpl);

    const inactiveRes = await request(app)
      .get('/api/auth/callback/google')
      .set('Cookie', [startInactive.stateCookiePair])
      .query({ code: '4/0InactiveCode', state: startInactive.state });

    expect(inactiveRes.status).toBe(302);
    expect(inactiveRes.headers.location).toBe(
      '/login?oauth_error=account_inactive'
    );
    expect(hasIssuedAuthCookie(inactiveRes.headers['set-cookie'])).toBe(false);
  });

  it('enforces staffOnly on POST /api/auth/login (allows manager/cleaner, rejects customer with 403 STAFF_ACCOUNT_REQUIRED, rejects wrong password with 401, preserves standard login)', async () => {
    // 1. Manager succeeds with staffOnly: true
    const managerRes = await request(app).post('/api/auth/login').send({
      email: 'manager@thamesmayfair.co.uk',
      password: 'LondonClean2026!',
      staffOnly: true
    });
    expect(managerRes.status).toBe(200);
    expect(managerRes.body.user.role).toBe('manager');
    expect(hasIssuedAuthCookie(managerRes.headers['set-cookie'])).toBe(true);

    // 2. Cleaner succeeds with staffOnly: true
    const cleanerRes = await request(app).post('/api/auth/login').send({
      email: 'amelia.clark@thamesmayfair.co.uk',
      password: 'LondonClean2026!',
      staffOnly: true
    });
    expect(cleanerRes.status).toBe(200);
    expect(cleanerRes.body.user.role).toBe('cleaner');
    expect(cleanerRes.body.user.cleaner_profile).toBeTruthy();
    expect(hasIssuedAuthCookie(cleanerRes.headers['set-cookie'])).toBe(true);

    // 3. Customer is rejected with 403 STAFF_ACCOUNT_REQUIRED and NO auth cookie
    const customerStaffAttempt = await request(app)
      .post('/api/auth/login')
      .send({
        email: 'oliver.bennett@example.co.uk',
        password: 'LondonClean2026!',
        staffOnly: true
      });
    expect(customerStaffAttempt.status).toBe(403);
    expect(customerStaffAttempt.body.error.code).toBe('STAFF_ACCOUNT_REQUIRED');
    expect(
      hasIssuedAuthCookie(customerStaffAttempt.headers['set-cookie'])
    ).toBe(false);

    const oliver = userRepository.findAuthByEmail(
      'oliver.bennett@example.co.uk'
    );
    const staffRejectedAudit = queryGet(
      `SELECT action, reason FROM audit_logs WHERE target_type = 'user' AND target_id = ? AND action = 'auth.staff_login_rejected_role'`,
      [String(oliver.id)]
    );
    expect(staffRejectedAudit).toBeTruthy();
    expect(staffRejectedAudit.reason).toBe('staff_account_required');

    // 4. Wrong password with staffOnly: true returns 401 INVALID_CREDENTIALS (for both staff and customer emails)
    for (const email of [
      'manager@thamesmayfair.co.uk',
      'oliver.bennett@example.co.uk'
    ]) {
      const wrongPassRes = await request(app).post('/api/auth/login').send({
        email,
        password: 'WrongPassword2026!',
        staffOnly: true
      });
      expect(wrongPassRes.status).toBe(401);
      expect(wrongPassRes.body.error.code).toBe('INVALID_CREDENTIALS');
      expect(hasIssuedAuthCookie(wrongPassRes.headers['set-cookie'])).toBe(
        false
      );
    }

    // 5. Standard POST /api/auth/login without staffOnly remains 100% backward-compatible
    const customerStandardRes = await request(app)
      .post('/api/auth/login')
      .send({
        email: 'oliver.bennett@example.co.uk',
        password: 'LondonClean2026!'
      });
    expect(customerStandardRes.status).toBe(200);
    expect(customerStandardRes.body.user.role).toBe('customer');
    expect(hasIssuedAuthCookie(customerStandardRes.headers['set-cookie'])).toBe(
      true
    );
  });
});
