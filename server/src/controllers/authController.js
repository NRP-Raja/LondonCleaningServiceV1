import bcrypt from 'bcryptjs';
import * as userModel from '../models/userModel.js';
import * as bookingModel from '../models/bookingModel.js';
import {
  signToken,
  setAuthCookie,
  clearAuthCookie
} from '../middleware/auth.js';
import {
  AppError,
  asyncHandler,
  isValidUkPostcode,
  normalizeUkPostcode
} from '../middleware/validate.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
    throw new AppError(400, 'VALIDATION_ERROR', 'A valid email address is required.');
  }
  if (!password || String(password).length < 6) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Password must be at least 6 characters long.'
    );
  }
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

  const passwordHash = await bcrypt.hash(String(password), 10);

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

  const authUser = userModel.findAuthByEmail(String(email).trim().toLowerCase());
  if (!authUser) {
    throw new AppError(
      401,
      'INVALID_CREDENTIALS',
      'Invalid email or password.'
    );
  }

  if (!authUser.is_active) {
    throw new AppError(
      403,
      'ACCOUNT_INACTIVE',
      'This account has been deactivated. Please contact management.'
    );
  }

  const matches = await bcrypt.compare(String(password), authUser.password_hash);
  if (!matches) {
    throw new AppError(
      401,
      'INVALID_CREDENTIALS',
      'Invalid email or password.'
    );
  }

  const user = userModel.toSafeUser(authUser);
  if (user.role === 'cleaner') {
    user.cleaner_profile = userModel.findCleanerProfileByUserId(user.id);
  }

  const token = signToken(user);
  setAuthCookie(res, token);

  res.json({ user, token });
});

export const logout = asyncHandler(async (_req, res) => {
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

  const referenceCode =
    req.body?.reference_code ?? req.body?.referenceCode ?? null;
  const suppliedEmail = req.body?.email
    ? String(req.body.email).trim().toLowerCase()
    : null;

  if (suppliedEmail && !referenceCode && suppliedEmail !== req.user.email.toLowerCase()) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'Provide a matching booking reference code when claiming bookings from another email address.'
    );
  }

  const targetEmail = suppliedEmail || req.user.email;
  const claimedBookings = bookingModel.claimGuestBookings({
    customerId: req.user.id,
    email: targetEmail,
    referenceCode
  });

  res.json({
    claimedCount: claimedBookings.length,
    bookings: claimedBookings
  });
});
