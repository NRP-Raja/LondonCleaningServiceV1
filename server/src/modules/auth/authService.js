import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { withTransaction } from '../../config/db.js';
import * as userRepository from './userRepository.js';
import * as authTokenRepository from './authTokenRepository.js';
import * as revokedTokenRepository from './revokedTokenRepository.js';
import * as bookingRepository from '../bookings/bookingRepository.js';
import * as staffRepository from '../staff/staffRepository.js';
import * as auditRepository from '../audit/auditRepository.js';
import * as emailService from '../notifications/emailService.js';
import { signToken, verifyToken } from '../../middleware/auth.js';
import { loginAccountTracker } from '../../middleware/rateLimit.js';
import {
  AppError,
  isValidUkPostcode,
  normalizeUkPostcode
} from '../../middleware/validate.js';
import { validatePasswordStrength } from '../../utils/passwordPolicy.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const DISPOSABLE_EMAIL_DOMAINS = new Set([
  'mailinator.com',
  'tempmail.com',
  'temp-mail.org',
  'guerrillamail.com',
  'guerrillamail.org',
  'guerrillamail.net',
  '10minutemail.com',
  '10minutemail.net',
  'yopmail.com',
  'throwaway.email',
  'sharklasers.com',
  'grr.la',
  'dispostable.com',
  'trashmail.com',
  'trashmail.net',
  'maildrop.cc',
  'fakeinbox.com',
  'getnada.com',
  'mohmal.com',
  'burnermail.io',
  'mailnesia.com',
  'mintemail.com',
  'mytemp.email',
  'tempr.email',
  'getairmail.com',
  'tempail.com',
  'emailondeck.com'
]);

export function isDisposableEmailDomain(email) {
  const parts = String(email || '').trim().toLowerCase().split('@');
  if (parts.length !== 2 || !parts[1]) return false;
  const domain = parts[1];
  if (DISPOSABLE_EMAIL_DOMAINS.has(domain)) return true;
  for (const blocked of DISPOSABLE_EMAIL_DOMAINS) {
    if (domain.endsWith(`.${blocked}`)) {
      return true;
    }
  }
  return false;
}

// Precomputed dummy bcrypt hash to equalize timing when logging in with unknown emails
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(
  'ThamesMayfairDummyTimingPassword!2026',
  10
);

function generateSixDigitOtp() {
  return String(crypto.randomInt(100_000, 1_000_000));
}

function timingSafeHexEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifySixDigitOtpOrThrow({
  email,
  purpose,
  referenceCode = null,
  submittedOtp
}) {
  const cleanOtp =
    submittedOtp !== undefined && submittedOtp !== null
      ? String(submittedOtp).trim()
      : '';
  if (!cleanOtp) {
    throw new AppError(
      400,
      'OTP_REQUIRED',
      'A 6-digit verification code is required.'
    );
  }

  const activeToken = authTokenRepository.findLatestActiveToken({
    email,
    purpose,
    referenceCode
  });
  if (!activeToken) {
    throw new AppError(
      400,
      'INVALID_OR_EXPIRED_OTP',
      'Verification code is invalid or has expired.'
    );
  }

  const submittedHash = authTokenRepository.hashToken(cleanOtp);
  if (!timingSafeHexEqual(submittedHash, activeToken.token_hash)) {
    const updatedToken = authTokenRepository.incrementTokenAttempts(activeToken.id);
    if (Number(updatedToken?.attempts || 0) >= Number(updatedToken?.max_attempts || 5)) {
      throw new AppError(
        400,
        'OTP_ATTEMPTS_EXCEEDED',
        'Maximum verification attempts exceeded. Please request a new code.'
      );
    }
    throw new AppError(
      400,
      'INVALID_OR_EXPIRED_OTP',
      'Invalid verification code.'
    );
  }

  return activeToken;
}

function attachCleanerProfileIfNeeded(user) {
  if (!user) return user;
  const copy = { ...user };
  if (copy.role === 'cleaner') {
    copy.cleaner_profile = staffRepository.findCleanerProfileByUserId(copy.id);
  }
  return copy;
}

async function deliverOtpEmailOrThrow(
  sendFn,
  {
    tokenId = null,
    email,
    purpose,
    referenceCode = null,
    failureMessage = 'We could not send the verification code email right now. Please try again shortly.'
  }
) {
  const rollbackUnsentToken = () => {
    if (tokenId) {
      authTokenRepository.deleteAuthTokenById(tokenId);
    } else {
      authTokenRepository.invalidateOpenTokens({
        email,
        purpose,
        referenceCode
      });
    }
  };

  let delivery;
  try {
    delivery = await sendFn();
  } catch (err) {
    rollbackUnsentToken();
    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError(502, 'EMAIL_DELIVERY_FAILED', failureMessage);
  }

  if (!delivery || !delivery.ok) {
    rollbackUnsentToken();
    throw new AppError(502, 'EMAIL_DELIVERY_FAILED', failureMessage);
  }

  return delivery;
}

export async function registerCustomer({
  rawEmail,
  password,
  fullName,
  phone = null,
  defaultAddress = null,
  rawPostcode = null,
  clientIp = null
}) {
  if (!rawEmail || !EMAIL_REGEX.test(String(rawEmail).trim())) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'A valid email address is required.'
    );
  }

  validatePasswordStrength(password, 'Password');

  if (!fullName || !String(fullName).trim()) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Full name is required.');
  }

  let normalizedPostcode = null;
  if (rawPostcode && String(rawPostcode).trim()) {
    if (!isValidUkPostcode(String(rawPostcode))) {
      throw new AppError(
        400,
        'INVALID_POSTCODE',
        'Please provide a valid UK postcode (e.g., SW1X 8HT).'
      );
    }
    normalizedPostcode = normalizeUkPostcode(String(rawPostcode));
  }

  const email = String(rawEmail).trim().toLowerCase();
  if (isDisposableEmailDomain(email)) {
    throw new AppError(
      400,
      'DISPOSABLE_EMAIL_NOT_ALLOWED',
      'Please use a real personal or business email address. Disposable email domains are not permitted.'
    );
  }

  const existing = userRepository.findByEmail(email);
  if (existing) {
    throw new AppError(
      409,
      'EMAIL_EXISTS',
      'An account with this email address already exists.'
    );
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const otp = generateSixDigitOtp();

  // Security rule: public registration ALWAYS forces role = 'customer'
  // New registrations remain unverified until the 6-digit email OTP is confirmed.
  const { user, createdToken } = withTransaction(() => {
    const createdUser = userRepository.createUser({
      email,
      passwordHash,
      role: 'customer',
      fullName: String(fullName).trim(),
      phone: phone ? String(phone).trim() : null,
      defaultAddress: defaultAddress ? String(defaultAddress).trim() : null,
      defaultPostcode: normalizedPostcode,
      emailVerifiedAt: null,
      isVerified: false
    });

    authTokenRepository.invalidateOpenTokens({
      email: createdUser.email,
      purpose: 'email_verify'
    });
    const tokenRow = authTokenRepository.createAuthToken({
      userId: createdUser.id,
      email: createdUser.email,
      purpose: 'email_verify',
      rawToken: otp,
      ttlSeconds: 600,
      maxAttempts: 5
    });

    auditRepository.recordAuditLog({
      actorUserId: createdUser.id,
      actorRole: createdUser.role,
      action: 'auth.register',
      targetType: 'user',
      targetId: createdUser.id,
      afterState: {
        id: createdUser.id,
        email: createdUser.email,
        role: createdUser.role,
        full_name: createdUser.full_name,
        is_verified: 0
      },
      metadata: {
        ip: clientIp
      }
    });

    return { user: createdUser, createdToken: tokenRow };
  });

  await deliverOtpEmailOrThrow(
    () =>
      emailService.sendVerificationOtpEmail({
        to: user.email,
        fullName: user.full_name,
        otp,
        expiresMinutes: 10
      }),
    {
      tokenId: createdToken?.id,
      email: user.email,
      purpose: 'email_verify',
      failureMessage:
        'Your account was created, but we could not send the verification email right now. Please try signing in or resending the code shortly.'
    }
  );

  return {
    ok: true,
    requiresVerification: true,
    email: user.email,
    user,
    message:
      'Account created. Please enter the 6-digit verification code sent to your email.'
  };
}

export async function loginUser({
  email,
  password,
  staffOnly = false,
  clientIp = null
}) {
  if (!email || !password) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Email and password are required.'
    );
  }

  const normalizedEmail = String(email).trim().toLowerCase();

  const lockoutStatus = loginAccountTracker.check(normalizedEmail);
  if (!lockoutStatus.allowed) {
    const err = new AppError(
      429,
      'RATE_LIMITED',
      'Too many failed login attempts for this account. Please wait a few minutes and try again.'
    );
    err.retryAfterSec = lockoutStatus.retryAfterSec;
    throw err;
  }

  const authUser = userRepository.findAuthByEmail(normalizedEmail);
  if (!authUser) {
    await bcrypt.compare(String(password), DUMMY_PASSWORD_HASH);
    loginAccountTracker.consume(normalizedEmail);
    auditRepository.recordAuditLog({
      actorUserId: null,
      actorRole: 'anonymous',
      action: 'auth.login_failed',
      targetType: 'user',
      targetId: null,
      reason: 'invalid_credentials',
      metadata: {
        email: normalizedEmail,
        ip: clientIp
      }
    });
    throw new AppError(
      401,
      'INVALID_CREDENTIALS',
      'Invalid email or password.'
    );
  }

  const matches = await bcrypt.compare(String(password), authUser.password_hash);
  if (!matches) {
    loginAccountTracker.consume(normalizedEmail);
    auditRepository.recordAuditLog({
      actorUserId: authUser.id,
      actorRole: authUser.role,
      action: 'auth.login_failed',
      targetType: 'user',
      targetId: authUser.id,
      reason: 'invalid_credentials',
      metadata: {
        email: normalizedEmail,
        ip: clientIp
      }
    });
    throw new AppError(
      401,
      'INVALID_CREDENTIALS',
      'Invalid email or password.'
    );
  }

  if (!authUser.is_active) {
    auditRepository.recordAuditLog({
      actorUserId: authUser.id,
      actorRole: authUser.role,
      action: 'auth.login_failed',
      targetType: 'user',
      targetId: authUser.id,
      reason: 'account_inactive',
      metadata: {
        email: normalizedEmail,
        ip: clientIp
      }
    });
    throw new AppError(
      403,
      'ACCOUNT_INACTIVE',
      'This account has been deactivated. Please contact management.'
    );
  }

  if (staffOnly === true && !['cleaner', 'manager'].includes(authUser.role)) {
    auditRepository.recordAuditLog({
      actorUserId: authUser.id,
      actorRole: authUser.role,
      action: 'auth.staff_login_rejected_role',
      targetType: 'user',
      targetId: authUser.id,
      reason: 'staff_account_required',
      metadata: {
        email: normalizedEmail,
        role: authUser.role,
        ip: clientIp
      }
    });
    throw new AppError(
      403,
      'STAFF_ACCOUNT_REQUIRED',
      'This portal is for Thames & Mayfair staff and managers only. Please use Customer Sign In.'
    );
  }

  loginAccountTracker.reset(normalizedEmail);

  if (!authUser.is_verified && !authUser.email_verified_at) {
    const otp = generateSixDigitOtp();
    const createdToken = withTransaction(() => {
      authTokenRepository.invalidateOpenTokens({
        email: authUser.email,
        purpose: 'email_verify'
      });
      const tokenRow = authTokenRepository.createAuthToken({
        userId: authUser.id,
        email: authUser.email,
        purpose: 'email_verify',
        rawToken: otp,
        ttlSeconds: 600,
        maxAttempts: 5
      });
      auditRepository.recordAuditLog({
        actorUserId: authUser.id,
        actorRole: authUser.role,
        action: 'auth.login_blocked_unverified',
        targetType: 'user',
        targetId: authUser.id,
        reason: 'email_not_verified',
        metadata: {
          email: authUser.email,
          ip: clientIp
        }
      });
      return tokenRow;
    });

    await deliverOtpEmailOrThrow(
      () =>
        emailService.sendVerificationOtpEmail({
          to: authUser.email,
          fullName: authUser.full_name,
          otp,
          expiresMinutes: 10
        }),
      {
        tokenId: createdToken?.id,
        email: authUser.email,
        purpose: 'email_verify',
        failureMessage:
          'Your email is not verified yet, and we could not send a verification code right now. Please try again shortly.'
      }
    );

    throw new AppError(
      403,
      'EMAIL_NOT_VERIFIED',
      'Your email address is not verified yet. We have sent a fresh 6-digit verification code to your email.',
      {
        detail: 'EMAIL_NOT_VERIFIED',
        email: authUser.email,
        requiresVerification: true
      }
    );
  }

  const user = attachCleanerProfileIfNeeded(userRepository.toSafeUser(authUser));

  auditRepository.recordAuditLog({
    actorUserId: user.id,
    actorRole: user.role,
    action: 'auth.login_succeeded',
    targetType: 'user',
    targetId: user.id,
    metadata: {
      email: normalizedEmail,
      ip: clientIp
    }
  });

  const token = signToken(user);
  return { user, token };
}

export async function authenticateGoogleCustomer({
  googleProfile,
  clientIp = null
}) {
  const sub =
    typeof googleProfile?.sub === 'string' ? googleProfile.sub.trim() : '';
  const cleanEmail =
    typeof googleProfile?.email === 'string'
      ? googleProfile.email.trim().toLowerCase()
      : '';
  const cleanName =
    typeof googleProfile?.name === 'string' ? googleProfile.name.trim() : '';

  if (
    !sub ||
    !cleanEmail ||
    !EMAIL_REGEX.test(cleanEmail) ||
    googleProfile?.email_verified !== true
  ) {
    throw new AppError(
      403,
      'OAUTH_EMAIL_UNVERIFIED',
      'A verified Google account email address is required.'
    );
  }

  const byGoogleId = userRepository.findAuthByGoogleId(sub);
  if (byGoogleId) {
    if (byGoogleId.role !== 'customer') {
      auditRepository.recordAuditLog({
        actorUserId: byGoogleId.id,
        actorRole: byGoogleId.role,
        action: 'auth.oauth_google_blocked_role',
        targetType: 'user',
        targetId: byGoogleId.id,
        reason: 'staff_use_password_login',
        metadata: {
          email: byGoogleId.email,
          ip: clientIp
        }
      });
      throw new AppError(
        403,
        'STAFF_USE_PASSWORD_LOGIN',
        'Staff and manager accounts must sign in with email and password.'
      );
    }

    if (!byGoogleId.is_active) {
      auditRepository.recordAuditLog({
        actorUserId: byGoogleId.id,
        actorRole: byGoogleId.role,
        action: 'auth.login_failed',
        targetType: 'user',
        targetId: byGoogleId.id,
        reason: 'account_inactive',
        metadata: {
          provider: 'google',
          email: byGoogleId.email,
          ip: clientIp
        }
      });
      throw new AppError(
        403,
        'ACCOUNT_INACTIVE',
        'This account has been deactivated. Please contact management.'
      );
    }

    const safeUser =
      !byGoogleId.is_verified || !byGoogleId.email_verified_at
        ? userRepository.markEmailVerified(byGoogleId.id)
        : userRepository.toSafeUser(byGoogleId);

    auditRepository.recordAuditLog({
      actorUserId: safeUser.id,
      actorRole: safeUser.role,
      action: 'auth.login_succeeded',
      targetType: 'user',
      targetId: safeUser.id,
      metadata: {
        provider: 'google',
        email: safeUser.email,
        ip: clientIp
      }
    });

    const token = signToken(safeUser);
    return { user: safeUser, token, isNewUser: false };
  }

  const existing = userRepository.findAuthByEmail(cleanEmail);
  if (existing) {
    if (existing.role !== 'customer') {
      auditRepository.recordAuditLog({
        actorUserId: existing.id,
        actorRole: existing.role,
        action: 'auth.oauth_google_blocked_role',
        targetType: 'user',
        targetId: existing.id,
        reason: 'staff_use_password_login',
        metadata: {
          email: existing.email,
          ip: clientIp
        }
      });
      throw new AppError(
        403,
        'STAFF_USE_PASSWORD_LOGIN',
        'Staff and manager accounts must sign in with email and password.'
      );
    }

    if (!existing.is_active) {
      auditRepository.recordAuditLog({
        actorUserId: existing.id,
        actorRole: existing.role,
        action: 'auth.login_failed',
        targetType: 'user',
        targetId: existing.id,
        reason: 'account_inactive',
        metadata: {
          provider: 'google',
          email: existing.email,
          ip: clientIp
        }
      });
      throw new AppError(
        403,
        'ACCOUNT_INACTIVE',
        'This account has been deactivated. Please contact management.'
      );
    }

    if (existing.google_id && existing.google_id !== sub) {
      throw new AppError(
        409,
        'OAUTH_ACCOUNT_CONFLICT',
        'This email address is already linked to a different Google account.'
      );
    }

    const linkedUser = withTransaction(() => {
      const updated = userRepository.linkGoogleIdentity(existing.id, sub);
      authTokenRepository.invalidateOpenTokens({
        email: existing.email,
        purpose: 'email_verify'
      });
      auditRepository.recordAuditLog({
        actorUserId: updated.id,
        actorRole: updated.role,
        action: 'auth.oauth_google_linked',
        targetType: 'user',
        targetId: updated.id,
        afterState: {
          id: updated.id,
          email: updated.email,
          role: updated.role,
          google_id: updated.google_id,
          is_verified: updated.is_verified
        },
        metadata: {
          provider: 'google',
          email: updated.email,
          ip: clientIp
        }
      });
      return updated;
    });

    const token = signToken(linkedUser);
    return { user: linkedUser, token, isNewUser: false };
  }

  if (isDisposableEmailDomain(cleanEmail)) {
    throw new AppError(
      400,
      'DISPOSABLE_EMAIL_NOT_ALLOWED',
      'Please use a real personal or business email address. Disposable email domains are not permitted.'
    );
  }

  const randomPasswordHash = await bcrypt.hash(
    `${crypto.randomBytes(32).toString('hex')}Aa1!`,
    10
  );
  const resolvedFullName = cleanName || cleanEmail.split('@')[0] || 'Customer';
  const verifiedAt = new Date().toISOString();

  const txResult = withTransaction(() => {
    const raceByGoogleId = userRepository.findAuthByGoogleId(sub);
    if (raceByGoogleId) {
      if (raceByGoogleId.role !== 'customer') {
        throw new AppError(
          403,
          'STAFF_USE_PASSWORD_LOGIN',
          'Staff and manager accounts must sign in with email and password.'
        );
      }
      if (!raceByGoogleId.is_active) {
        throw new AppError(
          403,
          'ACCOUNT_INACTIVE',
          'This account has been deactivated. Please contact management.'
        );
      }
      const safeRaceUser =
        !raceByGoogleId.is_verified || !raceByGoogleId.email_verified_at
          ? userRepository.markEmailVerified(raceByGoogleId.id)
          : userRepository.toSafeUser(raceByGoogleId);
      return { user: safeRaceUser, isNewUser: false };
    }

    const raceByEmail = userRepository.findAuthByEmail(cleanEmail);
    if (raceByEmail) {
      if (raceByEmail.role !== 'customer') {
        throw new AppError(
          403,
          'STAFF_USE_PASSWORD_LOGIN',
          'Staff and manager accounts must sign in with email and password.'
        );
      }
      if (!raceByEmail.is_active) {
        throw new AppError(
          403,
          'ACCOUNT_INACTIVE',
          'This account has been deactivated. Please contact management.'
        );
      }
      if (raceByEmail.google_id && raceByEmail.google_id !== sub) {
        throw new AppError(
          409,
          'OAUTH_ACCOUNT_CONFLICT',
          'This email address is already linked to a different Google account.'
        );
      }
      const linked = userRepository.linkGoogleIdentity(raceByEmail.id, sub);
      auditRepository.recordAuditLog({
        actorUserId: linked.id,
        actorRole: linked.role,
        action: 'auth.oauth_google_linked',
        targetType: 'user',
        targetId: linked.id,
        metadata: {
          provider: 'google',
          email: linked.email,
          ip: clientIp
        }
      });
      return { user: linked, isNewUser: false };
    }

    const createdUser = userRepository.createUser({
      email: cleanEmail,
      passwordHash: randomPasswordHash,
      role: 'customer',
      fullName: resolvedFullName,
      googleId: sub,
      isVerified: true,
      emailVerifiedAt: verifiedAt
    });

    auditRepository.recordAuditLog({
      actorUserId: createdUser.id,
      actorRole: createdUser.role,
      action: 'auth.oauth_google_register',
      targetType: 'user',
      targetId: createdUser.id,
      afterState: {
        id: createdUser.id,
        email: createdUser.email,
        role: createdUser.role,
        full_name: createdUser.full_name,
        google_id: createdUser.google_id,
        is_verified: createdUser.is_verified
      },
      metadata: {
        provider: 'google',
        ip: clientIp
      }
    });

    return { user: createdUser, isNewUser: true };
  });

  const token = signToken(txResult.user);
  return {
    user: txResult.user,
    token,
    isNewUser: txResult.isNewUser
  };
}

export function logoutTokens({ bearerToken = null, cookieToken = null, clientIp = null }) {
  const candidates = [];
  if (bearerToken) {
    candidates.push({ token: bearerToken, source: 'bearer' });
  }
  if (cookieToken && !candidates.some((c) => c.token === cookieToken)) {
    candidates.push({ token: cookieToken, source: 'cookie' });
  }

  const revokedJtis = new Set();
  for (const { token, source } of candidates) {
    try {
      const payload = verifyToken(token);
      if (payload?.jti && !revokedJtis.has(payload.jti)) {
        revokedJtis.add(payload.jti);
        revokedTokenRepository.revokeToken({
          jti: payload.jti,
          userId: payload.sub ?? null,
          expiresAt: payload.exp ?? null
        });
        auditRepository.recordAuditLog({
          actorUserId: payload.sub ?? null,
          actorRole: payload.role || 'user',
          action: 'auth.logout',
          targetType: 'user',
          targetId: payload.sub ?? null,
          metadata: {
            jti: payload.jti,
            auth_source: source,
            ip: clientIp
          }
        });
      }
    } catch {
      // Ignore already-expired or malformed tokens during logout
    }
  }
}

export function getUserProfileView(reqUser) {
  return attachCleanerProfileIfNeeded(reqUser);
}

export async function requestPasswordReset({ rawEmail, clientIp = null }) {
  const cleanEmail =
    typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';

  if (!cleanEmail || !EMAIL_REGEX.test(cleanEmail)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'A valid email address is required.'
    );
  }

  const uniformResponse = {
    ok: true,
    message:
      'If an account is registered with that email address, a 6-digit password reset code has been sent. The code expires in 10 minutes.'
  };

  const authUser = userRepository.findAuthByEmail(cleanEmail);
  if (!authUser || !authUser.is_active) {
    return uniformResponse;
  }

  const cooldownRemaining = authTokenRepository.getCooldownRemainingSeconds({
    email: authUser.email,
    purpose: 'password_reset',
    cooldownSeconds: 60
  });
  if (cooldownRemaining > 0) {
    // Silently skip resend to prevent account enumeration
    return uniformResponse;
  }

  const otp = generateSixDigitOtp();

  const createdToken = withTransaction(() => {
    authTokenRepository.invalidateOpenTokens({
      email: authUser.email,
      purpose: 'password_reset'
    });
    const tokenRow = authTokenRepository.createAuthToken({
      userId: authUser.id,
      email: authUser.email,
      purpose: 'password_reset',
      rawToken: otp,
      ttlSeconds: 600,
      maxAttempts: 5
    });
    auditRepository.recordAuditLog({
      actorUserId: authUser.id,
      actorRole: authUser.role,
      action: 'auth.password_reset_requested',
      targetType: 'user',
      targetId: authUser.id,
      metadata: {
        email: authUser.email,
        ip: clientIp
      }
    });
    return tokenRow;
  });

  await deliverOtpEmailOrThrow(
    () =>
      emailService.sendPasswordResetEmail({
        to: authUser.email,
        fullName: authUser.full_name,
        otp,
        expiresMinutes: 10
      }),
    {
      tokenId: createdToken?.id,
      email: authUser.email,
      purpose: 'password_reset',
      failureMessage:
        'We could not send the password reset code right now. Please try again in a moment.'
    }
  );

  return uniformResponse;
}

export async function resetPasswordWithOtp({
  rawEmail,
  submittedOtp,
  newPassword,
  clientIp = null
}) {
  const cleanEmail =
    typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';

  if (!cleanEmail || !EMAIL_REGEX.test(cleanEmail)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'A valid email address is required.'
    );
  }

  const cleanOtp =
    submittedOtp !== undefined && submittedOtp !== null
      ? String(submittedOtp).trim()
      : '';
  if (!cleanOtp) {
    throw new AppError(
      400,
      'OTP_REQUIRED',
      'A 6-digit verification code is required.'
    );
  }

  validatePasswordStrength(newPassword, 'Password');

  const activeToken = verifySixDigitOtpOrThrow({
    email: cleanEmail,
    purpose: 'password_reset',
    submittedOtp: cleanOtp
  });

  const passwordHash = await bcrypt.hash(newPassword, 10);

  withTransaction(() => {
    const freshToken = authTokenRepository.findLatestActiveToken({
      email: cleanEmail,
      purpose: 'password_reset'
    });
    if (!freshToken || freshToken.id !== activeToken.id) {
      throw new AppError(
        400,
        'INVALID_OR_EXPIRED_OTP',
        'Verification code is invalid or has expired.'
      );
    }

    const user = userRepository.findAuthByEmail(cleanEmail);
    if (!user || !user.is_active) {
      throw new AppError(
        400,
        'INVALID_OR_EXPIRED_OTP',
        'Verification code is invalid or has expired.'
      );
    }

    authTokenRepository.markTokenUsed(freshToken.id);
    authTokenRepository.invalidateOpenTokens({
      email: user.email,
      purpose: 'password_reset'
    });
    userRepository.updateUser(user.id, { password_hash: passwordHash });
    userRepository.bumpTokenVersion(user.id);

    auditRepository.recordAuditLog({
      actorUserId: user.id,
      actorRole: user.role,
      action: 'auth.password_reset_completed',
      targetType: 'user',
      targetId: user.id,
      metadata: {
        ip: clientIp
      }
    });
  });

  return {
    ok: true,
    message: 'Your password has been reset. Please sign in with your new password.'
  };
}

export const resetPasswordWithToken = resetPasswordWithOtp;

export async function changeUserPassword({
  userId,
  currentPassword,
  newPassword,
  clientIp = null
}) {
  if (typeof currentPassword !== 'string' || !currentPassword) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Current password is required.'
    );
  }

  const authUser = userRepository.findAuthById(userId);
  if (!authUser || !authUser.is_active) {
    throw new AppError(401, 'UNAUTHORIZED', 'Account is inactive or not found.');
  }

  const matches = await bcrypt.compare(currentPassword, authUser.password_hash);
  if (!matches) {
    throw new AppError(
      401,
      'INVALID_CREDENTIALS',
      'Current password is incorrect.'
    );
  }

  validatePasswordStrength(newPassword, 'New password');

  const isReuse = await bcrypt.compare(newPassword, authUser.password_hash);
  if (isReuse) {
    throw new AppError(
      400,
      'PASSWORD_REUSE',
      'New password must be different from your current password.'
    );
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);

  const updatedUser = withTransaction(() => {
    userRepository.updateUser(authUser.id, { password_hash: passwordHash });
    const bumped = userRepository.bumpTokenVersion(authUser.id);
    auditRepository.recordAuditLog({
      actorUserId: authUser.id,
      actorRole: authUser.role,
      action: 'auth.password_changed',
      targetType: 'user',
      targetId: authUser.id,
      metadata: {
        ip: clientIp
      }
    });
    return bumped;
  });

  const safeUser = attachCleanerProfileIfNeeded(updatedUser);
  const token = signToken(safeUser);

  return { ok: true, user: safeUser, token };
}

export async function requestEmailVerificationOtp({ userId, clientIp = null }) {
  const user = userRepository.findById(userId);
  if (!user) {
    throw new AppError(401, 'UNAUTHORIZED', 'Account not found.');
  }

  if (user.is_verified || user.email_verified_at) {
    return { ok: true, alreadyVerified: true, user };
  }

  const cooldownRemaining = authTokenRepository.getCooldownRemainingSeconds({
    email: user.email,
    purpose: 'email_verify',
    cooldownSeconds: 60
  });
  if (cooldownRemaining > 0) {
    const err = new AppError(
      429,
      'COOLDOWN_ACTIVE',
      `Please wait ${cooldownRemaining} seconds before requesting another verification code.`
    );
    err.retryAfterSec = cooldownRemaining;
    throw err;
  }

  const otp = generateSixDigitOtp();

  const createdToken = withTransaction(() => {
    authTokenRepository.invalidateOpenTokens({
      email: user.email,
      purpose: 'email_verify'
    });
    const tokenRow = authTokenRepository.createAuthToken({
      userId: user.id,
      email: user.email,
      purpose: 'email_verify',
      rawToken: otp,
      ttlSeconds: 600,
      maxAttempts: 5
    });
    auditRepository.recordAuditLog({
      actorUserId: user.id,
      actorRole: user.role,
      action: 'auth.email_verify_requested',
      targetType: 'user',
      targetId: user.id,
      metadata: {
        email: user.email,
        ip: clientIp
      }
    });
    return tokenRow;
  });

  await deliverOtpEmailOrThrow(
    () =>
      emailService.sendVerificationOtpEmail({
        to: user.email,
        fullName: user.full_name,
        otp,
        expiresMinutes: 10
      }),
    {
      tokenId: createdToken?.id,
      email: user.email,
      purpose: 'email_verify',
      failureMessage:
        'We could not send the verification code email right now. Please try again shortly.'
    }
  );

  return {
    ok: true,
    message: 'A 6-digit verification code has been sent to your email address.'
  };
}

export function confirmEmailVerificationOtp({ reqUser, submittedOtp, clientIp = null }) {
  const activeToken = verifySixDigitOtpOrThrow({
    email: reqUser.email,
    purpose: 'email_verify',
    submittedOtp
  });

  const updatedUser = withTransaction(() => {
    const freshToken = authTokenRepository.findLatestActiveToken({
      email: reqUser.email,
      purpose: 'email_verify'
    });
    if (!freshToken || freshToken.id !== activeToken.id) {
      throw new AppError(
        400,
        'INVALID_OR_EXPIRED_OTP',
        'Verification code is invalid or has expired.'
      );
    }

    authTokenRepository.markTokenUsed(freshToken.id);
    authTokenRepository.invalidateOpenTokens({
      email: reqUser.email,
      purpose: 'email_verify'
    });

    const verifiedUser = userRepository.markEmailVerified(reqUser.id);
    auditRepository.recordAuditLog({
      actorUserId: reqUser.id,
      actorRole: reqUser.role,
      action: 'auth.email_verified',
      targetType: 'user',
      targetId: reqUser.id,
      metadata: {
        email: reqUser.email,
        ip: clientIp
      }
    });
    return verifiedUser;
  });

  return {
    ok: true,
    user: attachCleanerProfileIfNeeded(updatedUser)
  };
}

export function verifyEmailWithOtp({ rawEmail, submittedOtp, clientIp = null }) {
  const cleanEmail =
    typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  if (!cleanEmail || !EMAIL_REGEX.test(cleanEmail)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'A valid email address is required.'
    );
  }

  const activeToken = verifySixDigitOtpOrThrow({
    email: cleanEmail,
    purpose: 'email_verify',
    submittedOtp
  });

  const verifiedUser = withTransaction(() => {
    const freshToken = authTokenRepository.findLatestActiveToken({
      email: cleanEmail,
      purpose: 'email_verify'
    });
    if (!freshToken || freshToken.id !== activeToken.id) {
      throw new AppError(
        400,
        'INVALID_OR_EXPIRED_OTP',
        'Verification code is invalid or has expired.'
      );
    }

    const authUser = userRepository.findAuthByEmail(cleanEmail);
    if (!authUser || !authUser.is_active) {
      throw new AppError(
        400,
        'INVALID_OR_EXPIRED_OTP',
        'Verification code is invalid or has expired.'
      );
    }

    authTokenRepository.markTokenUsed(freshToken.id);
    authTokenRepository.invalidateOpenTokens({
      email: authUser.email,
      purpose: 'email_verify'
    });

    const updated = userRepository.markEmailVerified(authUser.id);
    auditRepository.recordAuditLog({
      actorUserId: authUser.id,
      actorRole: authUser.role,
      action: 'auth.email_verified',
      targetType: 'user',
      targetId: authUser.id,
      metadata: {
        email: authUser.email,
        ip: clientIp
      }
    });
    return updated;
  });

  const safeUser = attachCleanerProfileIfNeeded(verifiedUser);
  const token = signToken(safeUser);

  return {
    ok: true,
    user: safeUser,
    token,
    message: 'Email verified successfully.'
  };
}

export async function resendEmailVerificationOtp({ rawEmail, clientIp = null }) {
  const cleanEmail =
    typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  if (!cleanEmail || !EMAIL_REGEX.test(cleanEmail)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'A valid email address is required.'
    );
  }

  const uniformResponse = {
    ok: true,
    message:
      'If an unverified account matches that email address, a new 6-digit verification code has been sent.'
  };

  const authUser = userRepository.findAuthByEmail(cleanEmail);
  if (
    !authUser ||
    !authUser.is_active ||
    authUser.is_verified ||
    authUser.email_verified_at
  ) {
    return uniformResponse;
  }

  const cooldownRemaining = authTokenRepository.getCooldownRemainingSeconds({
    email: authUser.email,
    purpose: 'email_verify',
    cooldownSeconds: 60
  });
  if (cooldownRemaining > 0) {
    const err = new AppError(
      429,
      'COOLDOWN_ACTIVE',
      `Please wait ${cooldownRemaining} seconds before requesting another verification code.`
    );
    err.retryAfterSec = cooldownRemaining;
    throw err;
  }

  const otp = generateSixDigitOtp();

  const createdToken = withTransaction(() => {
    authTokenRepository.invalidateOpenTokens({
      email: authUser.email,
      purpose: 'email_verify'
    });
    const tokenRow = authTokenRepository.createAuthToken({
      userId: authUser.id,
      email: authUser.email,
      purpose: 'email_verify',
      rawToken: otp,
      ttlSeconds: 600,
      maxAttempts: 5
    });
    auditRepository.recordAuditLog({
      actorUserId: authUser.id,
      actorRole: authUser.role,
      action: 'auth.email_verify_requested',
      targetType: 'user',
      targetId: authUser.id,
      metadata: {
        email: authUser.email,
        ip: clientIp
      }
    });
    return tokenRow;
  });

  await deliverOtpEmailOrThrow(
    () =>
      emailService.sendVerificationOtpEmail({
        to: authUser.email,
        fullName: authUser.full_name,
        otp,
        expiresMinutes: 10
      }),
    {
      tokenId: createdToken?.id,
      email: authUser.email,
      purpose: 'email_verify',
      failureMessage:
        'We could not send the verification code email right now. Please try again shortly.'
    }
  );

  return {
    ok: true,
    message: 'A fresh 6-digit verification code has been sent to your email address.'
  };
}

export async function requestGuestClaimOtp({
  reqUser,
  rawReferenceCode,
  rawSuppliedEmail,
  clientIp = null
}) {
  if (reqUser.role !== 'customer') {
    throw new AppError(
      403,
      'FORBIDDEN',
      'Only customer accounts can claim guest bookings.'
    );
  }

  const referenceCode =
    typeof rawReferenceCode === 'string'
      ? rawReferenceCode.trim().toUpperCase()
      : '';

  if (!referenceCode) {
    throw new AppError(
      400,
      'REFERENCE_REQUIRED',
      'A booking reference code is required to request a claim verification code.'
    );
  }

  const suppliedEmail =
    rawSuppliedEmail !== undefined &&
    rawSuppliedEmail !== null &&
    String(rawSuppliedEmail).trim() !== ''
      ? String(rawSuppliedEmail).trim().toLowerCase()
      : null;

  const ownEmail = String(reqUser.email).trim().toLowerCase();
  if (suppliedEmail && suppliedEmail !== ownEmail) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'You can only claim guest bookings created with your registered email address.'
    );
  }

  const cooldownRemaining = authTokenRepository.getCooldownRemainingSeconds({
    email: ownEmail,
    purpose: 'guest_claim_otp',
    referenceCode,
    cooldownSeconds: 60
  });
  if (cooldownRemaining > 0) {
    const err = new AppError(
      429,
      'COOLDOWN_ACTIVE',
      `Please wait ${cooldownRemaining} seconds before requesting another verification code.`
    );
    err.retryAfterSec = cooldownRemaining;
    throw err;
  }

  const uniformResponse = {
    ok: true,
    message:
      'If an eligible guest booking matches your account email, a verification code has been sent.'
  };

  const guestBooking = bookingRepository.findGuestBooking(referenceCode, ownEmail);
  if (!guestBooking) {
    return uniformResponse;
  }

  const otp = generateSixDigitOtp();

  const createdToken = withTransaction(() => {
    authTokenRepository.invalidateOpenTokens({
      email: ownEmail,
      purpose: 'guest_claim_otp',
      referenceCode
    });
    const tokenRow = authTokenRepository.createAuthToken({
      userId: reqUser.id,
      email: ownEmail,
      purpose: 'guest_claim_otp',
      rawToken: otp,
      ttlSeconds: 900,
      maxAttempts: 5,
      metadata: { reference_code: referenceCode }
    });
    auditRepository.recordAuditLog({
      actorUserId: reqUser.id,
      actorRole: reqUser.role,
      action: 'auth.guest_claim_otp_requested',
      targetType: 'booking',
      targetId: guestBooking.id,
      metadata: {
        reference_code: referenceCode,
        ip: clientIp
      }
    });
    return tokenRow;
  });

  await deliverOtpEmailOrThrow(
    () =>
      emailService.sendGuestClaimOtpEmail({
        to: ownEmail,
        fullName: reqUser.full_name,
        referenceCode,
        otp,
        expiresMinutes: 15
      }),
    {
      tokenId: createdToken?.id,
      email: ownEmail,
      purpose: 'guest_claim_otp',
      referenceCode,
      failureMessage:
        'We could not send the booking claim verification code right now. Please try again shortly.'
    }
  );

  return uniformResponse;
}

export function claimGuestBookingsWithOtp({
  reqUser,
  rawReferenceCode,
  rawSuppliedEmail,
  submittedOtp,
  clientIp = null
}) {
  if (reqUser.role !== 'customer') {
    throw new AppError(
      403,
      'FORBIDDEN',
      'Only customer accounts can claim guest bookings.'
    );
  }

  const referenceCode =
    typeof rawReferenceCode === 'string'
      ? rawReferenceCode.trim().toUpperCase()
      : '';

  if (!referenceCode) {
    throw new AppError(
      400,
      'REFERENCE_REQUIRED',
      'A booking reference code is required to claim a guest booking.'
    );
  }

  const suppliedEmail =
    rawSuppliedEmail !== undefined &&
    rawSuppliedEmail !== null &&
    String(rawSuppliedEmail).trim() !== ''
      ? String(rawSuppliedEmail).trim().toLowerCase()
      : null;

  const ownEmail = String(reqUser.email).trim().toLowerCase();
  if (suppliedEmail && suppliedEmail !== ownEmail) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'You can only claim guest bookings created with your registered email address.'
    );
  }

  const activeToken = verifySixDigitOtpOrThrow({
    email: ownEmail,
    purpose: 'guest_claim_otp',
    referenceCode,
    submittedOtp
  });

  const claimedBookings = withTransaction(() => {
    const freshToken = authTokenRepository.findLatestActiveToken({
      email: ownEmail,
      purpose: 'guest_claim_otp',
      referenceCode
    });
    if (!freshToken || freshToken.id !== activeToken.id) {
      throw new AppError(
        400,
        'INVALID_OR_EXPIRED_OTP',
        'Verification code is invalid or has expired.'
      );
    }

    authTokenRepository.markTokenUsed(freshToken.id);
    authTokenRepository.invalidateOpenTokens({
      email: ownEmail,
      purpose: 'guest_claim_otp',
      referenceCode
    });

    const claimed = bookingRepository.claimGuestBookings({
      customerId: reqUser.id,
      email: ownEmail,
      referenceCode
    });

    if (!reqUser.email_verified_at) {
      userRepository.markEmailVerified(reqUser.id);
    }

    auditRepository.recordAuditLog({
      actorUserId: reqUser.id,
      actorRole: reqUser.role,
      action: 'auth.claim_guest',
      targetType: 'booking',
      targetId: claimed[0]?.id ?? referenceCode,
      metadata: {
        reference_code: referenceCode,
        claimed_count: claimed.length,
        claimed_booking_ids: claimed.map((b) => b.id),
        ip: clientIp
      }
    });

    return claimed;
  });

  return {
    claimedCount: claimedBookings.length,
    bookings: claimedBookings
  };
}
