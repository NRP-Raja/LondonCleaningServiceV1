import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env, isPlaceholderSecret } from '../../config/env.js';
import { AppError } from '../../middleware/validate.js';

export const OAUTH_STATE_COOKIE = 'tmc_google_oauth';
export const OAUTH_STATE_MAX_AGE_MS = 10 * 60 * 1000;

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_ENDPOINT = 'https://openidconnect.googleapis.com/v1/userinfo';
const VALID_GOOGLE_ISSUERS = new Set([
  'https://accounts.google.com',
  'accounts.google.com'
]);

let customFetchImpl = null;

export function setGoogleOAuthFetchImpl(fn) {
  customFetchImpl = typeof fn === 'function' ? fn : null;
}

function getFetchImpl() {
  const impl = customFetchImpl || globalThis.fetch;
  if (typeof impl !== 'function') {
    throw new Error('Global fetch is unavailable for Google OAuth requests.');
  }
  return impl;
}

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function getGoogleOAuthCredentials() {
  const clientId = String(env.googleClientId || '').trim();
  const clientSecret = String(env.googleClientSecret || '').trim();
  return { clientId, clientSecret };
}

export function isGoogleOAuthConfigured() {
  const { clientId, clientSecret } = getGoogleOAuthCredentials();
  if (!clientId || !clientSecret) return false;
  if (isPlaceholderSecret(clientId) || isPlaceholderSecret(clientSecret)) {
    return false;
  }
  return true;
}

export function resolveGoogleCallbackUrl(req) {
  const explicitCallback = String(env.googleCallbackUrl || '').trim();
  if (explicitCallback) {
    return explicitCallback;
  }

  const railwayDomainRaw = String(process.env.RAILWAY_PUBLIC_DOMAIN || '').trim();
  if (railwayDomainRaw) {
    const cleanDomain = railwayDomainRaw
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, '');
    if (cleanDomain) {
      return `https://${cleanDomain}/api/auth/callback/google`;
    }
  }

  const host =
    (typeof req?.get === 'function' ? req.get('host') : req?.headers?.host) ||
    `localhost:${env.port}`;
  const protocol = req?.protocol || 'http';
  return `${protocol}://${String(host).trim()}/api/auth/callback/google`;
}

export function setOAuthStateCookie(res, stateCookieToken) {
  res.cookie(OAUTH_STATE_COOKIE, stateCookieToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.cookieSecure,
    maxAge: OAUTH_STATE_MAX_AGE_MS,
    path: '/'
  });
}

export function clearOAuthStateCookie(res) {
  res.clearCookie(OAUTH_STATE_COOKIE, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.cookieSecure,
    path: '/'
  });
}

export function beginGoogleOAuth(req) {
  if (!isGoogleOAuthConfigured()) {
    throw new AppError(
      503,
      'GOOGLE_OAUTH_NOT_CONFIGURED',
      'Google Sign-In is not configured.'
    );
  }

  const { clientId } = getGoogleOAuthCredentials();
  const redirectUri = resolveGoogleCallbackUrl(req);
  const state = crypto.randomBytes(24).toString('base64url');
  const nonce = crypto.randomBytes(24).toString('base64url');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');

  const stateCookieToken = jwt.sign(
    {
      purpose: 'google_oauth_state',
      state,
      nonce,
      codeVerifier,
      redirectUri
    },
    env.jwtSecret,
    {
      algorithm: 'HS256',
      expiresIn: '10m'
    }
  );

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    prompt: 'select_account'
  });

  return {
    authorizationUrl: `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`,
    stateCookieToken
  };
}

function decodeAndVerifyIdTokenClaims(rawIdToken, { clientId, expectedNonce }) {
  const parts = String(rawIdToken || '').split('.');
  if (parts.length !== 3 || !parts[1]) {
    throw new AppError(401, 'OAUTH_INVALID_ID_TOKEN', 'Malformed Google ID token.');
  }

  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    throw new AppError(401, 'OAUTH_INVALID_ID_TOKEN', 'Malformed Google ID token payload.');
  }

  const audMatches = Array.isArray(claims?.aud)
    ? claims.aud.includes(clientId)
    : claims?.aud === clientId;
  if (!audMatches) {
    throw new AppError(
      401,
      'OAUTH_INVALID_ID_TOKEN',
      'Google ID token audience mismatch.'
    );
  }

  if (!VALID_GOOGLE_ISSUERS.has(String(claims?.iss || ''))) {
    throw new AppError(
      401,
      'OAUTH_INVALID_ID_TOKEN',
      'Google ID token issuer mismatch.'
    );
  }

  const expSeconds = Number(claims?.exp);
  if (!Number.isFinite(expSeconds) || expSeconds * 1000 <= Date.now()) {
    throw new AppError(
      401,
      'OAUTH_INVALID_ID_TOKEN',
      'Google ID token has expired.'
    );
  }

  if (
    claims?.nonce !== undefined &&
    claims?.nonce !== null &&
    !timingSafeStringEqual(String(claims.nonce), String(expectedNonce || ''))
  ) {
    throw new AppError(
      400,
      'OAUTH_INVALID_STATE',
      'Google ID token nonce mismatch.'
    );
  }

  return claims;
}

export async function exchangeGoogleCodeForProfile({
  code,
  expectedState,
  actualState,
  state,
  stateCookieToken
} = {}) {
  if (typeof stateCookieToken !== 'string' || !stateCookieToken.trim()) {
    throw new AppError(
      400,
      'OAUTH_INVALID_STATE',
      'Missing or expired Google OAuth state.'
    );
  }

  let decoded;
  try {
    decoded = jwt.verify(stateCookieToken.trim(), env.jwtSecret, {
      algorithms: ['HS256']
    });
  } catch {
    throw new AppError(
      400,
      'OAUTH_INVALID_STATE',
      'Invalid or expired Google OAuth state.'
    );
  }

  if (
    decoded?.purpose !== 'google_oauth_state' ||
    typeof decoded?.state !== 'string' ||
    !decoded.state ||
    typeof decoded?.codeVerifier !== 'string' ||
    !decoded.codeVerifier ||
    typeof decoded?.redirectUri !== 'string' ||
    !decoded.redirectUri
  ) {
    throw new AppError(
      400,
      'OAUTH_INVALID_STATE',
      'Malformed Google OAuth state.'
    );
  }

  const queryStateRaw = actualState !== undefined ? actualState : state;
  const cleanActualState =
    typeof queryStateRaw === 'string' ? queryStateRaw.trim() : '';

  if (
    !cleanActualState ||
    !timingSafeStringEqual(cleanActualState, decoded.state)
  ) {
    throw new AppError(
      400,
      'OAUTH_INVALID_STATE',
      'Google OAuth state verification failed.'
    );
  }

  if (
    expectedState !== undefined &&
    expectedState !== null &&
    !timingSafeStringEqual(cleanActualState, String(expectedState).trim())
  ) {
    throw new AppError(
      400,
      'OAUTH_INVALID_STATE',
      'Google OAuth state verification failed.'
    );
  }

  const cleanCode = typeof code === 'string' ? code.trim() : '';
  if (!cleanCode) {
    throw new AppError(
      400,
      'OAUTH_CODE_MISSING',
      'Missing Google authorization code.'
    );
  }

  if (!isGoogleOAuthConfigured()) {
    throw new AppError(
      503,
      'GOOGLE_OAUTH_NOT_CONFIGURED',
      'Google Sign-In is not configured.'
    );
  }

  const { clientId, clientSecret } = getGoogleOAuthCredentials();
  const fetchImpl = getFetchImpl();

  const tokenParams = new URLSearchParams({
    code: cleanCode,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: decoded.redirectUri,
    grant_type: 'authorization_code',
    code_verifier: decoded.codeVerifier
  });

  let tokenResponse;
  try {
    tokenResponse = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: tokenParams.toString()
    });
  } catch {
    throw new AppError(
      502,
      'OAUTH_TOKEN_EXCHANGE_FAILED',
      'Unable to reach Google OAuth token endpoint.'
    );
  }

  if (!tokenResponse || !tokenResponse.ok) {
    throw new AppError(
      502,
      'OAUTH_TOKEN_EXCHANGE_FAILED',
      'Failed to exchange Google authorization code.'
    );
  }

  let tokenData;
  try {
    tokenData = await tokenResponse.json();
  } catch {
    throw new AppError(
      502,
      'OAUTH_TOKEN_EXCHANGE_FAILED',
      'Invalid response from Google OAuth token endpoint.'
    );
  }

  let idTokenClaims = null;
  if (typeof tokenData?.id_token === 'string' && tokenData.id_token.trim()) {
    idTokenClaims = decodeAndVerifyIdTokenClaims(tokenData.id_token.trim(), {
      clientId,
      expectedNonce: decoded.nonce
    });
  }

  let userInfo = null;
  const accessToken =
    typeof tokenData?.access_token === 'string'
      ? tokenData.access_token.trim()
      : '';

  if (accessToken) {
    try {
      const userInfoRes = await fetchImpl(GOOGLE_USERINFO_ENDPOINT, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json'
        }
      });
      if (userInfoRes && userInfoRes.ok) {
        userInfo = await userInfoRes.json();
      } else if (!idTokenClaims) {
        throw new AppError(
          502,
          'OAUTH_USERINFO_FAILED',
          'Failed to fetch Google user profile.'
        );
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (!idTokenClaims) {
        throw new AppError(
          502,
          'OAUTH_USERINFO_FAILED',
          'Unable to fetch Google user profile.'
        );
      }
    }
  } else if (!idTokenClaims) {
    throw new AppError(
      502,
      'OAUTH_TOKEN_EXCHANGE_FAILED',
      'Google token response did not include an access token or ID token.'
    );
  }

  if (
    idTokenClaims?.sub &&
    userInfo?.sub &&
    String(idTokenClaims.sub).trim() !== String(userInfo.sub).trim()
  ) {
    throw new AppError(
      401,
      'OAUTH_INVALID_ID_TOKEN',
      'Google UserInfo subject does not match ID token subject.'
    );
  }

  const sub = String(userInfo?.sub ?? idTokenClaims?.sub ?? '').trim();
  const email = String(userInfo?.email ?? idTokenClaims?.email ?? '')
    .trim()
    .toLowerCase();
  const rawEmailVerified =
    userInfo?.email_verified !== undefined
      ? userInfo.email_verified
      : idTokenClaims?.email_verified;
  const emailVerified = rawEmailVerified === true;
  const name = String(userInfo?.name ?? idTokenClaims?.name ?? '').trim();
  const picture =
    String(userInfo?.picture ?? idTokenClaims?.picture ?? '').trim() || null;

  if (!sub || !email) {
    throw new AppError(
      502,
      'OAUTH_PROFILE_INCOMPLETE',
      'Google profile is missing required identity attributes.'
    );
  }

  if (!emailVerified) {
    throw new AppError(
      403,
      'OAUTH_EMAIL_UNVERIFIED',
      'Your Google account email address is not verified.'
    );
  }

  return {
    sub,
    email,
    email_verified: true,
    name,
    picture
  };
}
