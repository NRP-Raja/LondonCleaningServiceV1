import crypto from 'node:crypto';
import { env } from '../config/env.js';

export const SAFE_FILENAME_REGEX = /^[a-zA-Z0-9._-]+$/;

export function isSafeUploadFilename(filename) {
  if (typeof filename !== 'string') return false;
  if (
    !filename ||
    filename.startsWith('.') ||
    filename.includes('..') ||
    filename.includes('/') ||
    filename.includes('\\')
  ) {
    return false;
  }
  return SAFE_FILENAME_REGEX.test(filename);
}

function getSigningKey() {
  return crypto
    .createHash('sha256')
    .update(`upload-sig:${env.jwtSecret}`)
    .digest();
}

function computeSignatureHex(filename, expSec) {
  return crypto
    .createHmac('sha256', getSigningKey())
    .update(`${filename}:${expSec}`)
    .digest('hex');
}

export function extractUploadFilename(photoUrl) {
  if (typeof photoUrl !== 'string') return null;
  const trimmed = photoUrl.trim();
  if (!trimmed) return null;

  if (/^(https?:\/\/|data:)/i.test(trimmed)) {
    return null;
  }

  const withoutQuery = trimmed.split(/[?#]/, 1)[0];
  let candidate = null;

  if (withoutQuery.startsWith('/api/uploads/')) {
    candidate = withoutQuery.slice('/api/uploads/'.length);
  } else if (withoutQuery.startsWith('/uploads/')) {
    candidate = withoutQuery.slice('/uploads/'.length);
  } else if (!withoutQuery.includes('/') && !withoutQuery.includes('\\')) {
    candidate = withoutQuery;
  }

  if (!candidate || !isSafeUploadFilename(candidate)) {
    return null;
  }

  return candidate;
}

export function signUploadUrl(photoUrl, { ttlSeconds = 7200, nowSec } = {}) {
  if (photoUrl === null || photoUrl === undefined) return null;
  if (typeof photoUrl !== 'string') return null;

  const trimmed = photoUrl.trim();
  if (!trimmed) return null;

  if (/^(https?:\/\/|data:)/i.test(trimmed)) {
    return trimmed;
  }

  const filename = extractUploadFilename(trimmed);
  if (!filename) return null;

  const currentSec =
    nowSec !== undefined && nowSec !== null && Number.isFinite(Number(nowSec))
      ? Math.floor(Number(nowSec))
      : Math.floor(Date.now() / 1000);
  const ttl = Math.max(1, Math.floor(Number(ttlSeconds) || 7200));
  const exp = currentSec + ttl;
  const sig = computeSignatureHex(filename, exp);

  return `/api/uploads/${filename}?exp=${exp}&sig=${sig}`;
}

export function verifyUploadSignature(filename, exp, sig, { nowSec } = {}) {
  if (!isSafeUploadFilename(filename)) return false;

  const expStr = String(exp ?? '').trim();
  if (!/^\d+$/.test(expStr)) return false;
  const expInt = Number.parseInt(expStr, 10);
  if (!Number.isSafeInteger(expInt)) return false;

  const currentSec =
    nowSec !== undefined && nowSec !== null && Number.isFinite(Number(nowSec))
      ? Math.floor(Number(nowSec))
      : Math.floor(Date.now() / 1000);
  if (expInt <= currentSec) return false;

  if (typeof sig !== 'string' || !/^[a-f0-9]{64}$/.test(sig)) {
    return false;
  }

  const expectedHex = computeSignatureHex(filename, expInt);
  const providedBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedHex, 'utf8');

  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}
