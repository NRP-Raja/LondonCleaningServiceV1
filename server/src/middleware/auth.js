import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import * as userModel from '../models/userModel.js';
import * as revokedTokenModel from '../models/revokedTokenModel.js';
import { AppError } from './validate.js';

export const COOKIE_NAME = 'tmc_token';
const DEFAULT_COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function parseDurationMs(expiresInStr) {
  if (
    typeof expiresInStr === 'number' &&
    Number.isFinite(expiresInStr) &&
    expiresInStr > 0
  ) {
    return Math.floor(expiresInStr * 1000);
  }

  if (typeof expiresInStr !== 'string') {
    return DEFAULT_COOKIE_MAX_AGE_MS;
  }

  const trimmed = expiresInStr.trim().toLowerCase();
  if (!trimmed) {
    return DEFAULT_COOKIE_MAX_AGE_MS;
  }

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return secs > 0 ? Math.floor(secs * 1000) : DEFAULT_COOKIE_MAX_AGE_MS;
  }

  const match = trimmed.match(
    /^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/
  );
  if (!match) {
    return DEFAULT_COOKIE_MAX_AGE_MS;
  }

  const value = Number(match[1]);
  const unit = match[2];
  if (!Number.isFinite(value) || value <= 0) {
    return DEFAULT_COOKIE_MAX_AGE_MS;
  }

  if (unit === 'ms') return Math.floor(value);
  if (unit.startsWith('s')) return Math.floor(value * 1000);
  if (unit.startsWith('m')) return Math.floor(value * 60 * 1000);
  if (unit.startsWith('h')) return Math.floor(value * 60 * 60 * 1000);
  if (unit.startsWith('d')) return Math.floor(value * 24 * 60 * 60 * 1000);
  if (unit.startsWith('w')) return Math.floor(value * 7 * 24 * 60 * 60 * 1000);
  return DEFAULT_COOKIE_MAX_AGE_MS;
}

export function signToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
      email: user.email,
      jti: crypto.randomUUID(),
      tv: Number(user.token_version ?? 0)
    },
    env.jwtSecret,
    {
      expiresIn: env.jwtExpiresIn,
      algorithm: 'HS256'
    }
  );
}

export function verifyToken(token) {
  return jwt.verify(token, env.jwtSecret, {
    algorithms: ['HS256']
  });
}

export function setAuthCookie(res, token) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: env.cookieSameSite,
    secure: env.cookieSecure,
    maxAge: parseDurationMs(env.jwtExpiresIn),
    path: '/'
  });
}

export function clearAuthCookie(res) {
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    sameSite: env.cookieSameSite,
    secure: env.cookieSecure,
    path: '/'
  });
}

export function extractTokenWithSource(req) {
  const authHeader = req?.headers?.authorization;
  if (
    typeof authHeader === 'string' &&
    authHeader.toLowerCase().startsWith('bearer ')
  ) {
    const bearerToken = authHeader.slice(7).trim();
    if (bearerToken) {
      return { token: bearerToken, source: 'bearer' };
    }
  }

  const cookieToken = req?.cookies?.[COOKIE_NAME];
  if (typeof cookieToken === 'string' && cookieToken.trim()) {
    return { token: cookieToken.trim(), source: 'cookie' };
  }

  return { token: null, source: null };
}

function isTokenActiveForUser(payload, user) {
  if (!payload || !user) return false;
  if (Number(payload.tv ?? 0) !== Number(user.token_version ?? 0)) {
    return false;
  }
  if (payload.jti && revokedTokenModel.isTokenRevoked(payload.jti)) {
    return false;
  }
  return true;
}

export function authenticate(req, _res, next) {
  try {
    const { token, source } = extractTokenWithSource(req);
    if (!token) {
      return next(
        new AppError(401, 'UNAUTHORIZED', 'Authentication is required.')
      );
    }

    const payload = verifyToken(token);
    const user = userModel.findById(payload.sub);
    if (!user || !user.is_active) {
      return next(
        new AppError(
          401,
          'UNAUTHORIZED',
          'Account is inactive or no longer exists.'
        )
      );
    }

    if (!isTokenActiveForUser(payload, user)) {
      return next(
        new AppError(
          401,
          'INVALID_TOKEN',
          'Session token is invalid or has expired.'
        )
      );
    }

    req.user = user;
    req.authPayload = payload;
    req.authSource = source;
    return next();
  } catch {
    return next(
      new AppError(
        401,
        'INVALID_TOKEN',
        'Session token is invalid or has expired.'
      )
    );
  }
}

export function optionalAuth(req, _res, next) {
  req.user = null;
  req.authPayload = null;
  req.authSource = null;

  const { token, source } = extractTokenWithSource(req);
  if (!token) {
    return next();
  }

  try {
    const payload = verifyToken(token);
    const user = userModel.findById(payload.sub);
    if (user && user.is_active && isTokenActiveForUser(payload, user)) {
      req.user = user;
      req.authPayload = payload;
      req.authSource = source;
    }
  } catch {
    req.user = null;
    req.authPayload = null;
    req.authSource = null;
  }
  return next();
}

export function authorize(...roles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(
        new AppError(401, 'UNAUTHORIZED', 'Authentication is required.')
      );
    }
    if (!roles.includes(req.user.role)) {
      return next(
        new AppError(
          403,
          'FORBIDDEN',
          'You do not have permission to access this resource.'
        )
      );
    }
    return next();
  };
}
