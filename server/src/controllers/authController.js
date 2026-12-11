import bcrypt from 'bcryptjs';
import * as userModel from '../models/userModel.js';
import * as bookingModel from '../models/bookingModel.js';
import * as revokedTokenModel from '../models/revokedTokenModel.js';
import * as auditModel from '../models/auditModel.js';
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

  const claimedBookings = bookingModel.claimGuestBookings({
    customerId: req.user.id,
    email: ownEmail,
    referenceCode
  });

  auditModel.recordAuditLog({
    actorUserId: req.user.id,
    actorRole: req.user.role,
    action: 'auth.claim_guest',
    targetType: 'booking',
    targetId: claimedBookings[0]?.id ?? referenceCode,
    metadata: {
      reference_code: referenceCode,
      claimed_count: claimedBookings.length,
      claimed_booking_ids: claimedBookings.map((b) => b.id),
      ip: getClientIp(req)
    }
  });

  res.json({
    claimedCount: claimedBookings.length,
    bookings: claimedBookings
  });
});
