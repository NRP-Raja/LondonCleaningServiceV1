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

// Precomputed dummy bcrypt hash to equalize timing when logging in with unknown emails
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(
  'ThamesMayfairDummyTimingPassword!2026',
  10
);

function generateSixDigitOtp() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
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
  const existing = userRepository.findByEmail(email);
  if (existing) {
    throw new AppError(
      409,
      'EMAIL_EXISTS',
      'An account with this email address already exists.'
    );
  }

  const passwordHash = await bcrypt.hash(password, 10);

  // Security rule: public registration ALWAYS forces role = 'customer'
  const user = userRepository.createUser({
    email,
    passwordHash,
    role: 'customer',
    fullName: String(fullName).trim(),
    phone: phone ? String(phone).trim() : null,
    defaultAddress: defaultAddress ? String(defaultAddress).trim() : null,
    defaultPostcode: normalizedPostcode
  });

  auditRepository.recordAuditLog({
    actorUserId: user.id,
    actorRole: user.role,
    action: 'auth.register',
    targetType: 'user',
    targetId: user.id,
    afterState: {
      id: user.id,
      email: user.email,
      role: user.role,
      full_name: user.full_name
    },
    metadata: {
      ip: clientIp
    }
  });

  const token = signToken(user);
  return { user, token };
}

export async function loginUser({ email, password, clientIp = null }) {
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

  loginAccountTracker.reset(normalizedEmail);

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
      'If an active account matches that email address, password reset instructions have been sent.'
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

  const rawToken = crypto.randomBytes(32).toString('hex');

  withTransaction(() => {
    authTokenRepository.invalidateOpenTokens({
      email: authUser.email,
      purpose: 'password_reset'
    });
    authTokenRepository.createAuthToken({
      userId: authUser.id,
      email: authUser.email,
      purpose: 'password_reset',
      rawToken,
      ttlSeconds: 900,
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
  });

  await emailService.sendPasswordResetEmail({
    to: authUser.email,
    fullName: authUser.full_name,
    resetToken: rawToken,
    expiresMinutes: 15
  });

  return uniformResponse;
}

export async function resetPasswordWithToken({
  rawToken,
  newPassword,
  clientIp = null
}) {
  const cleanToken = String(rawToken ?? '').trim();

  if (!cleanToken) {
    throw new AppError(
      400,
      'INVALID_OR_EXPIRED_TOKEN',
      'Password reset token is invalid or has expired.'
    );
  }

  validatePasswordStrength(newPassword, 'Password');

  const candidateToken = authTokenRepository.findTokenByRawValue({
    purpose: 'password_reset',
    rawToken: cleanToken
  });
  if (!candidateToken) {
    throw new AppError(
      400,
      'INVALID_OR_EXPIRED_TOKEN',
      'Password reset token is invalid or has expired.'
    );
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);

  withTransaction(() => {
    const activeToken = authTokenRepository.findTokenByRawValue({
      purpose: 'password_reset',
      rawToken: cleanToken
    });
    if (!activeToken) {
      throw new AppError(
        400,
        'INVALID_OR_EXPIRED_TOKEN',
        'Password reset token is invalid or has expired.'
      );
    }

    const user = userRepository.findAuthById(activeToken.user_id);
    if (!user || !user.is_active) {
      throw new AppError(
        400,
        'INVALID_OR_EXPIRED_TOKEN',
        'Password reset token is invalid or has expired.'
      );
    }

    authTokenRepository.markTokenUsed(activeToken.id);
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

  if (user.email_verified_at) {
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

  withTransaction(() => {
    authTokenRepository.invalidateOpenTokens({
      email: user.email,
      purpose: 'email_verify'
    });
    authTokenRepository.createAuthToken({
      userId: user.id,
      email: user.email,
      purpose: 'email_verify',
      rawToken: otp,
      ttlSeconds: 900,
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
  });

  await emailService.sendVerificationOtpEmail({
    to: user.email,
    fullName: user.full_name,
    otp,
    expiresMinutes: 15
  });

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

  withTransaction(() => {
    authTokenRepository.invalidateOpenTokens({
      email: ownEmail,
      purpose: 'guest_claim_otp',
      referenceCode
    });
    authTokenRepository.createAuthToken({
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
  });

  await emailService.sendGuestClaimOtpEmail({
    to: ownEmail,
    fullName: reqUser.full_name,
    referenceCode,
    otp,
    expiresMinutes: 15
  });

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
