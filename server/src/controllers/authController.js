import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { withTransaction } from '../config/db.js';
import * as userModel from '../models/userModel.js';
import * as bookingModel from '../models/bookingModel.js';
import * as revokedTokenModel from '../models/revokedTokenModel.js';
import * as authTokenModel from '../models/authTokenModel.js';
import * as auditModel from '../models/auditModel.js';
import * as emailService from '../services/emailService.js';
import {
  COOKIE_NAME,
  signToken,
  verifyToken,
  setAuthCookie,
  clearAuthCookie
} from '../middleware/auth.js';
import { loginAccountTracker } from '../middleware/rateLimit.js';
import {
  AppError,
  asyncHandler,
  isValidUkPostcode,
  normalizeUkPostcode
} from '../middleware/validate.js';
import { validatePasswordStrength } from '../utils/passwordPolicy.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Precomputed dummy bcrypt hash to equalize timing when logging in with unknown emails
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(
  'ThamesMayfairDummyTimingPassword!2026',
  10
);

function getClientIp(req) {
  return req?.ip || req?.socket?.remoteAddress || null;
}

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

  const activeToken = authTokenModel.findLatestActiveToken({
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

  const submittedHash = authTokenModel.hashToken(cleanOtp);
  if (!timingSafeHexEqual(submittedHash, activeToken.token_hash)) {
    const updatedToken = authTokenModel.incrementTokenAttempts(activeToken.id);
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

export const register = asyncHandler(async (req, res) => {
  const rawEmail = req.body?.email;
  const password = req.body?.password;
  const fullName = req.body?.full_name ?? req.body?.fullName;
  const phone = req.body?.phone ?? null;
  const defaultAddress =
    req.body?.default_address ?? req.body?.defaultAddress ?? null;
  const rawPostcode =
    req.body?.default_postcode ?? req.body?.defaultPostcode ?? null;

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
  const existing = userModel.findByEmail(email);
  if (existing) {
    throw new AppError(
      409,
      'EMAIL_EXISTS',
      'An account with this email address already exists.'
    );
  }

  const passwordHash = await bcrypt.hash(password, 10);

  // Security rule: public registration ALWAYS forces role = 'customer'
  const user = userModel.createUser({
    email,
    passwordHash,
    role: 'customer',
    fullName: String(fullName).trim(),
    phone: phone ? String(phone).trim() : null,
    defaultAddress: defaultAddress ? String(defaultAddress).trim() : null,
    defaultPostcode: normalizedPostcode
  });

  auditModel.recordAuditLog({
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
      ip: getClientIp(req)
    }
  });

  const token = signToken(user);
  setAuthCookie(res, token);

  res.status(201).json({ user, token });
});

export const login = asyncHandler(async (req, res) => {
  const email = req.body?.email;
  const password = req.body?.password;

  if (!email || !password) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Email and password are required.'
    );
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  const clientIp = getClientIp(req);

  const lockoutStatus = loginAccountTracker.check(normalizedEmail);
  if (!lockoutStatus.allowed) {
    res.setHeader('Retry-After', String(lockoutStatus.retryAfterSec));
    throw new AppError(
      429,
      'RATE_LIMITED',
      'Too many failed login attempts for this account. Please wait a few minutes and try again.'
    );
  }

  const authUser = userModel.findAuthByEmail(normalizedEmail);
  if (!authUser) {
    await bcrypt.compare(String(password), DUMMY_PASSWORD_HASH);
    loginAccountTracker.consume(normalizedEmail);
    auditModel.recordAuditLog({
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
    auditModel.recordAuditLog({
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
    auditModel.recordAuditLog({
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

  const user = userModel.toSafeUser(authUser);
  if (user.role === 'cleaner') {
    user.cleaner_profile = userModel.findCleanerProfileByUserId(user.id);
  }

  auditModel.recordAuditLog({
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
  setAuthCookie(res, token);

  res.json({ user, token });
});

export const logout = asyncHandler(async (req, res) => {
  const candidates = [];
  const authHeader = req?.headers?.authorization;
  if (
    typeof authHeader === 'string' &&
    authHeader.toLowerCase().startsWith('bearer ')
  ) {
    const bearerToken = authHeader.slice(7).trim();
    if (bearerToken) {
      candidates.push({ token: bearerToken, source: 'bearer' });
    }
  }
  const cookieToken = req?.cookies?.[COOKIE_NAME];
  if (typeof cookieToken === 'string' && cookieToken.trim()) {
    const trimmedCookie = cookieToken.trim();
    if (!candidates.some((c) => c.token === trimmedCookie)) {
      candidates.push({ token: trimmedCookie, source: 'cookie' });
    }
  }

  const revokedJtis = new Set();
  for (const { token, source } of candidates) {
    try {
      const payload = verifyToken(token);
      if (payload?.jti && !revokedJtis.has(payload.jti)) {
        revokedJtis.add(payload.jti);
        revokedTokenModel.revokeToken({
          jti: payload.jti,
          userId: payload.sub ?? null,
          expiresAt: payload.exp ?? null
        });
        auditModel.recordAuditLog({
          actorUserId: payload.sub ?? null,
          actorRole: payload.role || 'user',
          action: 'auth.logout',
          targetType: 'user',
          targetId: payload.sub ?? null,
          metadata: {
            jti: payload.jti,
            auth_source: source,
            ip: getClientIp(req)
          }
        });
      }
    } catch {
      // Ignore already-expired or malformed tokens during logout
    }
  }

  clearAuthCookie(res);
  res.json({ ok: true, message: 'Signed out successfully.' });
});

export const me = asyncHandler(async (req, res) => {
  const user = { ...req.user };
  if (user.role === 'cleaner') {
    user.cleaner_profile = userModel.findCleanerProfileByUserId(user.id);
  }
  res.json({ user });
});

export const session = asyncHandler(async (req, res) => {
  if (!req.user) {
    return res.json({ authenticated: false, user: null });
  }
  const user = { ...req.user };
  if (user.role === 'cleaner') {
    user.cleaner_profile = userModel.findCleanerProfileByUserId(user.id);
  }
  return res.json({ authenticated: true, user });
});

export const forgotPassword = asyncHandler(async (req, res) => {
  const rawEmail = req.body?.email;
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

  const authUser = userModel.findAuthByEmail(cleanEmail);
  if (!authUser || !authUser.is_active) {
    return res.json(uniformResponse);
  }

  const cooldownRemaining = authTokenModel.getCooldownRemainingSeconds({
    email: authUser.email,
    purpose: 'password_reset',
    cooldownSeconds: 60
  });
  if (cooldownRemaining > 0) {
    // Silently skip resend to prevent account enumeration
    return res.json(uniformResponse);
  }

  const rawToken = crypto.randomBytes(32).toString('hex');

  withTransaction(() => {
    authTokenModel.invalidateOpenTokens({
      email: authUser.email,
      purpose: 'password_reset'
    });
    authTokenModel.createAuthToken({
      userId: authUser.id,
      email: authUser.email,
      purpose: 'password_reset',
      rawToken,
      ttlSeconds: 900,
      maxAttempts: 5
    });
    auditModel.recordAuditLog({
      actorUserId: authUser.id,
      actorRole: authUser.role,
      action: 'auth.password_reset_requested',
      targetType: 'user',
      targetId: authUser.id,
      metadata: {
        email: authUser.email,
        ip: getClientIp(req)
      }
    });
  });

  await emailService.sendPasswordResetEmail({
    to: authUser.email,
    fullName: authUser.full_name,
    resetToken: rawToken,
    expiresMinutes: 15
  });

  return res.json(uniformResponse);
});

export const resetPassword = asyncHandler(async (req, res) => {
  const rawToken = String(req.body?.token ?? '').trim();
  const newPassword =
    req.body?.password ?? req.body?.newPassword ?? req.body?.new_password;

  if (!rawToken) {
    throw new AppError(
      400,
      'INVALID_OR_EXPIRED_TOKEN',
      'Password reset token is invalid or has expired.'
    );
  }

  validatePasswordStrength(newPassword, 'Password');

  const candidateToken = authTokenModel.findTokenByRawValue({
    purpose: 'password_reset',
    rawToken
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
    const activeToken = authTokenModel.findTokenByRawValue({
      purpose: 'password_reset',
      rawToken
    });
    if (!activeToken) {
      throw new AppError(
        400,
        'INVALID_OR_EXPIRED_TOKEN',
        'Password reset token is invalid or has expired.'
      );
    }

    const user = userModel.findAuthById(activeToken.user_id);
    if (!user || !user.is_active) {
      throw new AppError(
        400,
        'INVALID_OR_EXPIRED_TOKEN',
        'Password reset token is invalid or has expired.'
      );
    }

    authTokenModel.markTokenUsed(activeToken.id);
    authTokenModel.invalidateOpenTokens({
      email: user.email,
      purpose: 'password_reset'
    });
    userModel.updateUser(user.id, { password_hash: passwordHash });
    userModel.bumpTokenVersion(user.id);

    auditModel.recordAuditLog({
      actorUserId: user.id,
      actorRole: user.role,
      action: 'auth.password_reset_completed',
      targetType: 'user',
      targetId: user.id,
      metadata: {
        ip: getClientIp(req)
      }
    });
  });

  res.json({
    ok: true,
    message: 'Your password has been reset. Please sign in with your new password.'
  });
});

export const changePassword = asyncHandler(async (req, res) => {
  const currentPassword =
    req.body?.currentPassword ?? req.body?.current_password;
  const newPassword = req.body?.newPassword ?? req.body?.new_password;

  if (typeof currentPassword !== 'string' || !currentPassword) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Current password is required.'
    );
  }

  const authUser = userModel.findAuthById(req.user.id);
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
    userModel.updateUser(authUser.id, { password_hash: passwordHash });
    const bumped = userModel.bumpTokenVersion(authUser.id);
    auditModel.recordAuditLog({
      actorUserId: authUser.id,
      actorRole: authUser.role,
      action: 'auth.password_changed',
      targetType: 'user',
      targetId: authUser.id,
      metadata: {
        ip: getClientIp(req)
      }
    });
    return bumped;
  });

  if (updatedUser.role === 'cleaner') {
    updatedUser.cleaner_profile = userModel.findCleanerProfileByUserId(
      updatedUser.id
    );
  }

  const token = signToken(updatedUser);
  setAuthCookie(res, token);

  res.json({ ok: true, user: updatedUser, token });
});

export const requestEmailVerification = asyncHandler(async (req, res) => {
  const user = userModel.findById(req.user.id);
  if (!user) {
    throw new AppError(401, 'UNAUTHORIZED', 'Account not found.');
  }

  if (user.email_verified_at) {
    return res.json({ ok: true, alreadyVerified: true, user });
  }

  const cooldownRemaining = authTokenModel.getCooldownRemainingSeconds({
    email: user.email,
    purpose: 'email_verify',
    cooldownSeconds: 60
  });
  if (cooldownRemaining > 0) {
    res.setHeader('Retry-After', String(cooldownRemaining));
    throw new AppError(
      429,
      'COOLDOWN_ACTIVE',
      `Please wait ${cooldownRemaining} seconds before requesting another verification code.`
    );
  }

  const otp = generateSixDigitOtp();

  withTransaction(() => {
    authTokenModel.invalidateOpenTokens({
      email: user.email,
      purpose: 'email_verify'
    });
    authTokenModel.createAuthToken({
      userId: user.id,
      email: user.email,
      purpose: 'email_verify',
      rawToken: otp,
      ttlSeconds: 900,
      maxAttempts: 5
    });
    auditModel.recordAuditLog({
      actorUserId: user.id,
      actorRole: user.role,
      action: 'auth.email_verify_requested',
      targetType: 'user',
      targetId: user.id,
      metadata: {
        email: user.email,
        ip: getClientIp(req)
      }
    });
  });

  await emailService.sendVerificationOtpEmail({
    to: user.email,
    fullName: user.full_name,
    otp,
    expiresMinutes: 15
  });

  return res.json({
    ok: true,
    message: 'A 6-digit verification code has been sent to your email address.'
  });
});

export const confirmEmailVerification = asyncHandler(async (req, res) => {
  const submittedOtp = req.body?.otp ?? req.body?.code;

  const activeToken = verifySixDigitOtpOrThrow({
    email: req.user.email,
    purpose: 'email_verify',
    submittedOtp
  });

  const updatedUser = withTransaction(() => {
    const freshToken = authTokenModel.findLatestActiveToken({
      email: req.user.email,
      purpose: 'email_verify'
    });
    if (!freshToken || freshToken.id !== activeToken.id) {
      throw new AppError(
        400,
        'INVALID_OR_EXPIRED_OTP',
        'Verification code is invalid or has expired.'
      );
    }

    authTokenModel.markTokenUsed(freshToken.id);
    authTokenModel.invalidateOpenTokens({
      email: req.user.email,
      purpose: 'email_verify'
    });

    const verifiedUser = userModel.markEmailVerified(req.user.id);
    auditModel.recordAuditLog({
      actorUserId: req.user.id,
      actorRole: req.user.role,
      action: 'auth.email_verified',
      targetType: 'user',
      targetId: req.user.id,
      metadata: {
        email: req.user.email,
        ip: getClientIp(req)
      }
    });
    return verifiedUser;
  });

  if (updatedUser.role === 'cleaner') {
    updatedUser.cleaner_profile = userModel.findCleanerProfileByUserId(
      updatedUser.id
    );
  }

  res.json({ ok: true, user: updatedUser });
});

export const requestGuestClaimOtp = asyncHandler(async (req, res) => {
  if (req.user.role !== 'customer') {
    throw new AppError(
      403,
      'FORBIDDEN',
      'Only customer accounts can claim guest bookings.'
    );
  }

  const rawRef = req.body?.reference_code ?? req.body?.referenceCode ?? '';
  const referenceCode =
    typeof rawRef === 'string' ? rawRef.trim().toUpperCase() : '';

  if (!referenceCode) {
    throw new AppError(
      400,
      'REFERENCE_REQUIRED',
      'A booking reference code is required to request a claim verification code.'
    );
  }

  const rawSuppliedEmail = req.body?.email;
  const suppliedEmail =
    rawSuppliedEmail !== undefined &&
    rawSuppliedEmail !== null &&
    String(rawSuppliedEmail).trim() !== ''
      ? String(rawSuppliedEmail).trim().toLowerCase()
      : null;

  const ownEmail = String(req.user.email).trim().toLowerCase();
  if (suppliedEmail && suppliedEmail !== ownEmail) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'You can only claim guest bookings created with your registered email address.'
    );
  }

  const cooldownRemaining = authTokenModel.getCooldownRemainingSeconds({
    email: ownEmail,
    purpose: 'guest_claim_otp',
    referenceCode,
    cooldownSeconds: 60
  });
  if (cooldownRemaining > 0) {
    res.setHeader('Retry-After', String(cooldownRemaining));
    throw new AppError(
      429,
      'COOLDOWN_ACTIVE',
      `Please wait ${cooldownRemaining} seconds before requesting another verification code.`
    );
  }

  const uniformResponse = {
    ok: true,
    message:
      'If an eligible guest booking matches your account email, a verification code has been sent.'
  };

  const guestBooking = bookingModel.findGuestBooking(referenceCode, ownEmail);
  if (!guestBooking) {
    return res.json(uniformResponse);
  }

  const otp = generateSixDigitOtp();

  withTransaction(() => {
    authTokenModel.invalidateOpenTokens({
      email: ownEmail,
      purpose: 'guest_claim_otp',
      referenceCode
    });
    authTokenModel.createAuthToken({
      userId: req.user.id,
      email: ownEmail,
      purpose: 'guest_claim_otp',
      rawToken: otp,
      ttlSeconds: 900,
      maxAttempts: 5,
      metadata: { reference_code: referenceCode }
    });
    auditModel.recordAuditLog({
      actorUserId: req.user.id,
      actorRole: req.user.role,
      action: 'auth.guest_claim_otp_requested',
      targetType: 'booking',
      targetId: guestBooking.id,
      metadata: {
        reference_code: referenceCode,
        ip: getClientIp(req)
      }
    });
  });

  await emailService.sendGuestClaimOtpEmail({
    to: ownEmail,
    fullName: req.user.full_name,
    referenceCode,
    otp,
    expiresMinutes: 15
  });

  return res.json(uniformResponse);
});

export const claimGuest = asyncHandler(async (req, res) => {
  if (req.user.role !== 'customer') {
    throw new AppError(
      403,
      'FORBIDDEN',
      'Only customer accounts can claim guest bookings.'
    );
  }

  const rawRef = req.body?.reference_code ?? req.body?.referenceCode ?? '';
  const referenceCode =
    typeof rawRef === 'string' ? rawRef.trim().toUpperCase() : '';

  if (!referenceCode) {
    throw new AppError(
      400,
      'REFERENCE_REQUIRED',
      'A booking reference code is required to claim a guest booking.'
    );
  }

  const rawSuppliedEmail = req.body?.email;
  const suppliedEmail =
    rawSuppliedEmail !== undefined &&
    rawSuppliedEmail !== null &&
    String(rawSuppliedEmail).trim() !== ''
      ? String(rawSuppliedEmail).trim().toLowerCase()
      : null;

  const ownEmail = String(req.user.email).trim().toLowerCase();
  if (suppliedEmail && suppliedEmail !== ownEmail) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'You can only claim guest bookings created with your registered email address.'
    );
  }

  const submittedOtp = req.body?.otp ?? req.body?.code;
  const activeToken = verifySixDigitOtpOrThrow({
    email: ownEmail,
    purpose: 'guest_claim_otp',
    referenceCode,
    submittedOtp
  });

  const claimedBookings = withTransaction(() => {
    const freshToken = authTokenModel.findLatestActiveToken({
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

    authTokenModel.markTokenUsed(freshToken.id);
    authTokenModel.invalidateOpenTokens({
      email: ownEmail,
      purpose: 'guest_claim_otp',
      referenceCode
    });

    const claimed = bookingModel.claimGuestBookings({
      customerId: req.user.id,
      email: ownEmail,
      referenceCode
    });

    if (!req.user.email_verified_at) {
      userModel.markEmailVerified(req.user.id);
    }

    auditModel.recordAuditLog({
      actorUserId: req.user.id,
      actorRole: req.user.role,
      action: 'auth.claim_guest',
      targetType: 'booking',
      targetId: claimed[0]?.id ?? referenceCode,
      metadata: {
        reference_code: referenceCode,
        claimed_count: claimed.length,
        claimed_booking_ids: claimed.map((b) => b.id),
        ip: getClientIp(req)
      }
    });

    return claimed;
  });

  res.json({
    claimedCount: claimedBookings.length,
    bookings: claimedBookings
  });
});
