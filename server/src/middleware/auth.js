import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import * as userModel from '../models/userModel.js';
import { AppError } from './validate.js';

export const COOKIE_NAME = 'tmc_token';

export function signToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
      email: user.email
    },
    env.jwtSecret,
    { expiresIn: env.jwtExpiresIn }
  );
}

export function setAuthCookie(res, token) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: env.cookieSameSite,
    secure: env.cookieSecure,
    maxAge: 7 * 24 * 60 * 60 * 1000,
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

function extractToken(req) {
  if (req.cookies && req.cookies[COOKIE_NAME]) {
    return req.cookies[COOKIE_NAME];
  }
  const authHeader = req.headers?.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return null;
}

export function authenticate(req, _res, next) {
  try {
    const token = extractToken(req);
    if (!token) {
      return next(
        new AppError(401, 'UNAUTHORIZED', 'Authentication is required.')
      );
    }

    const payload = jwt.verify(token, env.jwtSecret);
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

    req.user = user;
    return next();
  } catch (err) {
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
  const token = extractToken(req);
  if (!token) {
    req.user = null;
    return next();
  }

  try {
    const payload = jwt.verify(token, env.jwtSecret);
    const user = userModel.findById(payload.sub);
    req.user = user && user.is_active ? user : null;
  } catch {
    req.user = null;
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
