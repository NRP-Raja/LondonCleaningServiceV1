import { env, isDeployedEnv } from '../config/env.js';
import { COOKIE_NAME } from './auth.js';
import { AppError } from './validate.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const LOCAL_DEV_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

function getHeader(req, name) {
  if (typeof req?.get === 'function') {
    return req.get(name);
  }
  return req?.headers?.[name.toLowerCase()];
}

function normalizeOrigin(origin) {
  if (!origin || typeof origin !== 'string') return null;
  const trimmed = origin.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed.toLowerCase() === 'null') return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

function getRequestSameOrigin(req) {
  const host = getHeader(req, 'host');
  if (!host || typeof host !== 'string') return null;
  const protocol = req?.protocol || 'http';
  return normalizeOrigin(`${protocol}://${host.trim()}`);
}

export function createCsrfProtection({ allowedOrigins } = {}) {
  return function csrfProtectionMiddleware(req, _res, next) {
    const method = String(req?.method || 'GET').toUpperCase();
    if (SAFE_METHODS.has(method)) {
      return next();
    }

    const authHeader = getHeader(req, 'authorization');
    const hasBearer =
      typeof authHeader === 'string' &&
      /^Bearer\s+\S+/i.test(authHeader.trim());
    const hasCookie = Boolean(req?.cookies && req.cookies[COOKIE_NAME]);

    if (hasBearer || !hasCookie) {
      return next();
    }

    const requestedWith = String(getHeader(req, 'x-requested-with') || '')
      .trim()
      .toLowerCase();
    if (requestedWith !== 'xmlhttprequest') {
      return next(
        new AppError(
          403,
          'CSRF_REJECTED',
          'Cross-site request validation failed.'
        )
      );
    }

    const rawOrigin = getHeader(req, 'origin');
    if (
      rawOrigin !== undefined &&
      rawOrigin !== null &&
      String(rawOrigin).trim() !== ''
    ) {
      const normalizedOrigin = normalizeOrigin(String(rawOrigin));
      if (!normalizedOrigin) {
        return next(
          new AppError(
            403,
            'CSRF_REJECTED',
            'Cross-site request validation failed.'
          )
        );
      }

      const configured = Array.isArray(allowedOrigins)
        ? allowedOrigins
        : env.corsOrigins;
      const allowedSet = new Set(
        (configured || []).map(normalizeOrigin).filter(Boolean)
      );
      const sameOrigin = getRequestSameOrigin(req);

      const isAllowed =
        allowedSet.has(normalizedOrigin) ||
        (!isDeployedEnv(env.nodeEnv) &&
          LOCAL_DEV_ORIGIN_RE.test(normalizedOrigin)) ||
        (Boolean(sameOrigin) && normalizedOrigin === sameOrigin);

      if (!isAllowed) {
        return next(
          new AppError(
            403,
            'CSRF_REJECTED',
            'Cross-site request validation failed.'
          )
        );
      }
    }

    return next();
  };
}

export const csrfProtection = createCsrfProtection();
