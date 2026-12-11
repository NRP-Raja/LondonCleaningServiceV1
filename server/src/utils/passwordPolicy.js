import { AppError } from '../middleware/validate.js';

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_BYTES = 72;

export function validatePasswordStrength(password, fieldLabel = 'Password') {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new AppError(
      400,
      'WEAK_PASSWORD',
      `${fieldLabel} must be at least ${MIN_PASSWORD_LENGTH} characters long.`
    );
  }

  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    throw new AppError(
      400,
      'WEAK_PASSWORD',
      `${fieldLabel} must not exceed ${MAX_PASSWORD_BYTES} bytes.`
    );
  }

  return password;
}
