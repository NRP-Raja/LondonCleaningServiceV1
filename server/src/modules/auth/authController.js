import * as authService from './authService.js';
import {
  OAUTH_STATE_COOKIE,
  isGoogleOAuthConfigured,
  beginGoogleOAuth,
  exchangeGoogleCodeForProfile,
  setOAuthStateCookie,
  clearOAuthStateCookie
} from './googleOAuthService.js';
import {
  COOKIE_NAME,
  setAuthCookie,
  clearAuthCookie
} from '../../middleware/auth.js';
import { asyncHandler } from '../../middleware/validate.js';

function getClientIp(req) {
  return req?.ip || req?.socket?.remoteAddress || null;
}

async function runWithRetryHeader(res, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err?.retryAfterSec) {
      res.setHeader('Retry-After', String(err.retryAfterSec));
    }
    throw err;
  }
}

export const register = asyncHandler(async (req, res) => {
  const result = await authService.registerCustomer({
    rawEmail: req.body?.email,
    password: req.body?.password,
    fullName: req.body?.full_name ?? req.body?.fullName,
    phone: req.body?.phone ?? null,
    defaultAddress:
      req.body?.default_address ?? req.body?.defaultAddress ?? null,
    rawPostcode:
      req.body?.default_postcode ?? req.body?.defaultPostcode ?? null,
    clientIp: getClientIp(req)
  });

  res.status(201).json(result);
});

export const verifyEmail = asyncHandler(async (req, res) => {
  const result = authService.verifyEmailWithOtp({
    rawEmail: req.body?.email,
    submittedOtp: req.body?.otp ?? req.body?.code,
    clientIp: getClientIp(req)
  });

  setAuthCookie(res, result.token);
  res.json(result);
});

export const resendVerificationEmail = asyncHandler(async (req, res) => {
  const result = await runWithRetryHeader(res, () =>
    authService.resendEmailVerificationOtp({
      rawEmail: req.body?.email,
      clientIp: getClientIp(req)
    })
  );
  return res.json(result);
});

export const login = asyncHandler(async (req, res) => {
  const { user, token } = await runWithRetryHeader(res, () =>
    authService.loginUser({
      email: req.body?.email,
      password: req.body?.password,
      staffOnly: Boolean(req.body?.staffOnly),
      clientIp: getClientIp(req)
    })
  );

  setAuthCookie(res, token);
  res.json({ user, token });
});

export const providers = asyncHandler(async (_req, res) => {
  res.json({
    google: isGoogleOAuthConfigured()
  });
});

export const googleOAuthStart = asyncHandler(async (req, res) => {
  if (!isGoogleOAuthConfigured()) {
    return res.redirect(302, '/login?oauth_error=google_not_configured');
  }

  const { authorizationUrl, stateCookieToken } = beginGoogleOAuth(req);
  setOAuthStateCookie(res, stateCookieToken);
  return res.redirect(302, authorizationUrl);
});

function mapGoogleOAuthErrorCode(err) {
  const code = String(err?.code || '');
  if (code === 'STAFF_USE_PASSWORD_LOGIN') return 'staff_use_password';
  if (code === 'ACCOUNT_INACTIVE') return 'account_inactive';
  if (code === 'OAUTH_EMAIL_UNVERIFIED') return 'email_unverified';
  if (code === 'OAUTH_INVALID_STATE') return 'invalid_state';
  if (code === 'GOOGLE_OAUTH_NOT_CONFIGURED') return 'google_not_configured';
  return 'oauth_failed';
}

export const googleOAuthCallback = asyncHandler(async (req, res) => {
  const rawStateCookie = req?.cookies?.[OAUTH_STATE_COOKIE];
  const stateCookieToken =
    typeof rawStateCookie === 'string' && rawStateCookie.trim()
      ? rawStateCookie.trim()
      : null;

  clearOAuthStateCookie(res);

  if (req.query?.error) {
    return res.redirect(302, '/login?oauth_error=access_denied');
  }

  if (!isGoogleOAuthConfigured()) {
    return res.redirect(302, '/login?oauth_error=google_not_configured');
  }

  try {
    const googleProfile = await exchangeGoogleCodeForProfile({
      code: typeof req.query?.code === 'string' ? req.query.code : '',
      actualState:
        typeof req.query?.state === 'string' ? req.query.state : '',
      stateCookieToken
    });

    const { token } = await authService.authenticateGoogleCustomer({
      googleProfile,
      clientIp: getClientIp(req)
    });

    setAuthCookie(res, token);
    return res.redirect(302, '/customer');
  } catch (err) {
    const mappedCode = mapGoogleOAuthErrorCode(err);
    return res.redirect(
      302,
      `/login?oauth_error=${encodeURIComponent(mappedCode)}`
    );
  }
});

export const logout = asyncHandler(async (req, res) => {
  const authHeader = req?.headers?.authorization;
  const bearerToken =
    typeof authHeader === 'string' &&
    authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim() || null
      : null;

  const rawCookie = req?.cookies?.[COOKIE_NAME];
  const cookieToken =
    typeof rawCookie === 'string' && rawCookie.trim()
      ? rawCookie.trim()
      : null;

  authService.logoutTokens({
    bearerToken,
    cookieToken,
    clientIp: getClientIp(req)
  });

  clearAuthCookie(res);
  res.json({ ok: true, message: 'Signed out successfully.' });
});

export const me = asyncHandler(async (req, res) => {
  const user = authService.getUserProfileView(req.user);
  res.json({ user });
});

export const session = asyncHandler(async (req, res) => {
  if (!req.user) {
    return res.json({ authenticated: false, user: null });
  }
  const user = authService.getUserProfileView(req.user);
  return res.json({ authenticated: true, user });
});

export const forgotPassword = asyncHandler(async (req, res) => {
  const result = await authService.requestPasswordReset({
    rawEmail: req.body?.email,
    clientIp: getClientIp(req)
  });
  return res.json(result);
});

export const resetPassword = asyncHandler(async (req, res) => {
  const result = await authService.resetPasswordWithOtp({
    rawEmail: req.body?.email,
    submittedOtp: req.body?.otp ?? req.body?.code ?? req.body?.token,
    newPassword:
      req.body?.new_password ?? req.body?.newPassword ?? req.body?.password,
    clientIp: getClientIp(req)
  });
  res.json(result);
});

export const changePassword = asyncHandler(async (req, res) => {
  const result = await authService.changeUserPassword({
    userId: req.user.id,
    currentPassword:
      req.body?.currentPassword ?? req.body?.current_password,
    newPassword: req.body?.newPassword ?? req.body?.new_password,
    clientIp: getClientIp(req)
  });

  setAuthCookie(res, result.token);
  res.json(result);
});

export const requestEmailVerification = asyncHandler(async (req, res) => {
  const result = await runWithRetryHeader(res, () =>
    authService.requestEmailVerificationOtp({
      userId: req.user.id,
      clientIp: getClientIp(req)
    })
  );
  return res.json(result);
});

export const confirmEmailVerification = asyncHandler(async (req, res) => {
  const result = authService.confirmEmailVerificationOtp({
    reqUser: req.user,
    submittedOtp: req.body?.otp ?? req.body?.code,
    clientIp: getClientIp(req)
  });
  res.json(result);
});

export const requestGuestClaimOtp = asyncHandler(async (req, res) => {
  const result = await runWithRetryHeader(res, () =>
    authService.requestGuestClaimOtp({
      reqUser: req.user,
      rawReferenceCode:
        req.body?.reference_code ?? req.body?.referenceCode ?? '',
      rawSuppliedEmail: req.body?.email,
      clientIp: getClientIp(req)
    })
  );
  return res.json(result);
});

export const claimGuest = asyncHandler(async (req, res) => {
  const result = authService.claimGuestBookingsWithOtp({
    reqUser: req.user,
    rawReferenceCode:
      req.body?.reference_code ?? req.body?.referenceCode ?? '',
    rawSuppliedEmail: req.body?.email,
    submittedOtp: req.body?.otp ?? req.body?.code,
    clientIp: getClientIp(req)
  });
  res.json(result);
});
