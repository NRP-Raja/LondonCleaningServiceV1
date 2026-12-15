import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { withTransaction } from '../../config/db.js';
import * as userRepository from '../auth/userRepository.js';
import * as customerRepository from './customerRepository.js';
import * as auditRepository from '../audit/auditRepository.js';
import { validatePasswordStrength } from '../../utils/passwordPolicy.js';
import {
  AppError,
  isValidUkPostcode,
  normalizeUkPostcode
} from '../../middleware/validate.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function buildSafeUserAuditSnapshot(user) {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    role: user.role,
    full_name: user.full_name,
    phone: user.phone ?? null,
    default_address: user.default_address ?? null,
    default_postcode: user.default_postcode ?? null,
    is_active: Boolean(user.is_active)
  };
}

export function listCustomers({ search = '', activeOnly } = {}) {
  return customerRepository.listCustomersWithStats({ search, activeOnly });
}

export async function createCustomer({ actorUser, body = {} }) {
  const rawEmail = body.email;
  const fullName = body.full_name ?? body.fullName;
  const phone = body.phone ?? null;
  const defaultAddress = body.default_address ?? body.defaultAddress ?? null;
  const rawPostcode = body.default_postcode ?? body.defaultPostcode ?? null;
  const providedPassword = body.password;

  if (!rawEmail || !EMAIL_REGEX.test(String(rawEmail).trim())) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A valid email address is required.');
  }
  if (!fullName || !String(fullName).trim()) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Full name is required.');
  }
  const hasProvidedPassword =
    providedPassword !== undefined &&
    providedPassword !== null &&
    String(providedPassword) !== '';
  if (hasProvidedPassword) {
    validatePasswordStrength(providedPassword, 'Password');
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
  if (userRepository.findByEmail(email)) {
    throw new AppError(
      409,
      'EMAIL_EXISTS',
      'An account with this email address already exists.'
    );
  }

  const generatedTemp = !hasProvidedPassword
    ? `Tmc${crypto.randomBytes(8).toString('hex')}!`
    : null;
  const plainPassword = generatedTemp || providedPassword;
  const passwordHash = await bcrypt.hash(plainPassword, 10);

  const created = withTransaction(() => {
    const user = userRepository.createUser({
      email,
      passwordHash,
      role: 'customer',
      fullName: String(fullName).trim(),
      phone: phone ? String(phone).trim() : null,
      defaultAddress: defaultAddress ? String(defaultAddress).trim() : null,
      defaultPostcode: normalizedPostcode,
      emailVerifiedAt: new Date().toISOString(),
      isVerified: true,
      isActive: body.is_active !== undefined ? Boolean(body.is_active) : true
    });

    auditRepository.recordAuditLog({
      actorUserId: actorUser.id,
      actorRole: 'manager',
      action: 'manager.customer_created',
      targetType: 'user',
      targetId: user.id,
      afterState: buildSafeUserAuditSnapshot(user),
      metadata: {
        generated_temporary_password: Boolean(generatedTemp)
      }
    });

    return user;
  });

  const customer = customerRepository.findCustomerWithStatsById(created.id);
  return {
    customer,
    ...(generatedTemp ? { temporaryPassword: generatedTemp } : {})
  };
}

export async function updateCustomer({ customerId, actorUser, body = {} }) {
  const existing = userRepository.findById(customerId);
  if (!existing || existing.role !== 'customer') {
    throw new AppError(404, 'CUSTOMER_NOT_FOUND', 'Customer account not found.');
  }

  const updates = {};
  const rawName = body.full_name ?? body.fullName;
  if (rawName !== undefined) {
    if (!String(rawName).trim()) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Full name cannot be empty.');
    }
    updates.full_name = String(rawName).trim();
  }

  if (body.phone !== undefined) {
    updates.phone = body.phone ? String(body.phone).trim() : null;
  }

  const rawAddress = body.default_address ?? body.defaultAddress;
  if (rawAddress !== undefined) {
    updates.default_address = rawAddress ? String(rawAddress).trim() : null;
  }

  const rawPostcode = body.default_postcode ?? body.defaultPostcode;
  if (rawPostcode !== undefined) {
    if (rawPostcode && String(rawPostcode).trim()) {
      if (!isValidUkPostcode(String(rawPostcode))) {
        throw new AppError(
          400,
          'INVALID_POSTCODE',
          'Please provide a valid UK postcode.'
        );
      }
      updates.default_postcode = normalizeUkPostcode(String(rawPostcode));
    } else {
      updates.default_postcode = null;
    }
  }

  const rawActive = body.is_active ?? body.isActive;
  if (rawActive !== undefined) {
    updates.is_active = Boolean(rawActive);
  }

  const rawEmail = body.email;
  let nextEmail = null;
  if (rawEmail !== undefined) {
    const cleanEmail = String(rawEmail).trim().toLowerCase();
    if (!EMAIL_REGEX.test(cleanEmail)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Valid email address required.');
    }
    if (cleanEmail !== existing.email.toLowerCase()) {
      const conflict = userRepository.findByEmail(cleanEmail);
      if (conflict && conflict.id !== customerId) {
        throw new AppError(
          409,
          'EMAIL_EXISTS',
          'Another account already uses this email address.'
        );
      }
      nextEmail = cleanEmail;
    }
  }

  let passwordChanged = false;
  if (body.password !== undefined && body.password !== null && body.password !== '') {
    validatePasswordStrength(body.password, 'Password');
    updates.password_hash = await bcrypt.hash(body.password, 10);
    passwordChanged = true;
  }

  const shouldRevokeSessions =
    passwordChanged || updates.is_active === false;
  const beforeState = buildSafeUserAuditSnapshot(existing);

  withTransaction(() => {
    userRepository.updateUser(customerId, updates);
    if (nextEmail) {
      userRepository.updateUserEmail(customerId, nextEmail);
    }
    if (shouldRevokeSessions) {
      userRepository.bumpTokenVersion(customerId);
    }
    const updatedUser = userRepository.findById(customerId);
    auditRepository.recordAuditLog({
      actorUserId: actorUser.id,
      actorRole: 'manager',
      action: 'manager.customer_updated',
      targetType: 'user',
      targetId: customerId,
      beforeState,
      afterState: buildSafeUserAuditSnapshot(updatedUser),
      metadata: {
        password_changed: passwordChanged,
        sessions_revoked: shouldRevokeSessions
      }
    });
  });

  return customerRepository.findCustomerWithStatsById(customerId);
}
