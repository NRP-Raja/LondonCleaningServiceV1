import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { env, isDeployedEnv } from './config/env.js';
import { getDbHealth } from './config/db.js';
import { errorHandler } from './middleware/errorHandler.js';
import { AppError } from './middleware/validate.js';
import { apiRateLimiter } from './middleware/rateLimit.js';
import authRoutes from './routes/authRoutes.js';
import publicRoutes from './routes/publicRoutes.js';
import customerRoutes from './routes/customerRoutes.js';
import cleanerRoutes from './routes/cleanerRoutes.js';
import managerRoutes from './routes/managerRoutes.js';
import notificationRoutes from './routes/notificationRoutes.js';

const LOCAL_DEV_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;
const APP_VERSION = '1.0.0';

function checkUploadsWritable(uploadsDir) {
  try {
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.accessSync(uploadsDir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function buildHealthHandler(uploadsDir) {
  return (_req, res) => {
    const dbHealth = getDbHealth();
    const uploadsWritable = checkUploadsWritable(uploadsDir);
    const healthy = Boolean(dbHealth.ok && uploadsWritable);

    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      service: 'thames-mayfair-cleaning',
      version: APP_VERSION,
      environment: env.nodeEnv,
      db: dbHealth.ok,
      journalMode: dbHealth.journalMode,
      migrationsApplied: dbHealth.migrationsApplied,
      uploadsWritable,
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString()
    });
  };
}

export function createApp(options = {}) {
  const app = express();
  const allowedOrigins = Array.isArray(options.corsOrigins)
    ? options.corsOrigins.map((o) => String(o).trim().replace(/\/+$/, ''))
    : env.corsOrigins;

  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
          imgSrc: ["'self'", 'data:', 'blob:', ...allowedOrigins],
          connectSrc: ["'self'", ...allowedOrigins]
        }
      }
    })
  );

  app.use(
    cors({
      origin(requestOrigin, callback) {
        if (!requestOrigin) {
          return callback(null, true);
        }
        const normalized = String(requestOrigin).trim().replace(/\/+$/, '');
        if (allowedOrigins.includes(normalized)) {
          return callback(null, true);
        }
        if (!isDeployedEnv(env.nodeEnv) && LOCAL_DEV_ORIGIN_RE.test(normalized)) {
          return callback(null, true);
        }
        return callback(
          new AppError(
            403,
            'CORS_NOT_ALLOWED',
            'Cross-origin request blocked by CORS policy.'
          )
        );
      },
      credentials: true
    })
  );

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());

  fs.mkdirSync(env.uploadsDir, { recursive: true });
  app.use(
    '/uploads',
    express.static(env.uploadsDir, {
      index: false,
      dotfiles: 'ignore',
      fallthrough: true,
      setHeaders(res) {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, max-age=86400');
      }
    })
  );
  app.use('/uploads', (_req, res) => {
    res.status(404).json({
      error: {
        code: 'FILE_NOT_FOUND',
        message: 'Requested upload could not be found.',
        details: null
      }
    });
  });

  const healthHandler = buildHealthHandler(env.uploadsDir);
  app.get('/api/health', healthHandler);
  app.get('/healthz', healthHandler);

  app.use('/api', apiRateLimiter);
  app.use('/api/auth', authRoutes);
  app.use('/api/public', publicRoutes);
  app.use('/api/customer', customerRoutes);
  app.use('/api/cleaner', cleanerRoutes);
  app.use('/api/manager', managerRoutes);
  app.use('/api/notifications', notificationRoutes);

  app.use('/api', (_req, res) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'API endpoint not found.',
        details: null
      }
    });
  });

  const indexHtmlPath = path.join(env.clientDistDir, 'index.html');
  if (fs.existsSync(indexHtmlPath)) {
    const assetsDir = path.join(env.clientDistDir, 'assets');
    if (fs.existsSync(assetsDir)) {
      app.use(
        '/assets',
        express.static(assetsDir, {
          maxAge: '1y',
          immutable: true
        })
      );
    }

    app.use(
      express.static(env.clientDistDir, {
        index: false,
        maxAge: '1h',
        setHeaders(res, filePath) {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          }
        }
      })
    );

    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) {
        return next();
      }
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      return res.sendFile(indexHtmlPath);
    });
  } else if (isDeployedEnv(env.nodeEnv)) {
    console.warn(
      '[Warning] client/dist/index.html not found. Run "npm run build" before starting in production.'
    );
  }

  app.use(errorHandler);
  return app;
}
