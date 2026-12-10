import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SERVER_DIR = path.resolve(__dirname, '../..');
const ROOT_DIR = path.resolve(SERVER_DIR, '..');

dotenv.config({ path: path.join(ROOT_DIR, '.env') });

const WEAK_SECRETS = new Set([
  'change_me_in_production',
  'replace-with-strong-random-secret',
  'replace-with-strong-secret',
  'secret',
  'changeme',
  'dev-secret',
  'test-secret',
  'jwt_secret'
]);

export function validateProductionJwtSecret(secret) {
  const trimmed = String(secret || '').trim();
  if (!trimmed) {
    throw new Error(
      'JWT_SECRET environment variable is required in production. Generate one with: openssl rand -hex 32'
    );
  }
  if (trimmed.length < 32) {
    throw new Error(
      'JWT_SECRET must be at least 32 characters long in production. Generate one with: openssl rand -hex 32'
    );
  }
  if (WEAK_SECRETS.has(trimmed.toLowerCase())) {
    throw new Error(
      'JWT_SECRET uses an insecure placeholder value. Generate a strong secret with: openssl rand -hex 32'
    );
  }
  return trimmed;
}

function normalizeOrigin(origin) {
  if (!origin) return null;
  let value = String(origin).trim().replace(/\/+$/, '');
  if (!value) return null;
  if (!/^https?:\/\//i.test(value)) {
    value = `https://${value}`;
  }
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

export function buildCorsOrigins(envVars = process.env, currentEnv = 'development') {
  const origins = new Set();

  if (envVars.CORS_ORIGINS) {
    for (const part of String(envVars.CORS_ORIGINS).split(',')) {
      const normalized = normalizeOrigin(part);
      if (normalized) origins.add(normalized);
    }
  }

  for (const candidate of [
    envVars.CLIENT_URL,
    envVars.RAILWAY_STATIC_URL,
    envVars.RAILWAY_PUBLIC_DOMAIN
      ? `https://${String(envVars.RAILWAY_PUBLIC_DOMAIN).replace(/^https?:\/\//i, '')}`
      : null
  ]) {
    const normalized = normalizeOrigin(candidate);
    if (normalized) origins.add(normalized);
  }

  if (origins.size === 0 && currentEnv !== 'production') {
    origins.add('http://localhost:5173');
    origins.add('http://127.0.0.1:5173');
  }

  return Array.from(origins);
}

const nodeEnv = process.env.NODE_ENV || 'development';
const devFallbackSecret =
  nodeEnv !== 'production' ? crypto.randomBytes(32).toString('hex') : '';

const rawJwtSecret = process.env.JWT_SECRET || devFallbackSecret;
const jwtSecret =
  nodeEnv === 'production'
    ? validateProductionJwtSecret(rawJwtSecret)
    : rawJwtSecret;

function resolveFromRoot(targetPath, defaultRel) {
  const raw = targetPath || defaultRel;
  if (raw === ':memory:') return ':memory:';
  return path.isAbsolute(raw) ? raw : path.resolve(ROOT_DIR, raw);
}

const volumeDirRaw = String(
  process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || ''
).trim();
const volumeDir = volumeDirRaw
  ? path.isAbsolute(volumeDirRaw)
    ? volumeDirRaw
    : path.resolve(ROOT_DIR, volumeDirRaw)
  : '';

const defaultDbPath = volumeDir
  ? path.join(volumeDir, 'db', 'cleaning.db')
  : './server/data/cleaning.db';

const defaultUploadsDir = volumeDir
  ? path.join(volumeDir, 'uploads')
  : './server/uploads';

const rawSameSite = String(process.env.COOKIE_SAME_SITE || 'lax')
  .trim()
  .toLowerCase();
const cookieSameSite = ['lax', 'strict', 'none'].includes(rawSameSite)
  ? rawSameSite
  : 'lax';

let cookieSecure;
if (process.env.COOKIE_SECURE === 'true') {
  cookieSecure = true;
} else if (process.env.COOKIE_SECURE === 'false') {
  cookieSecure = false;
} else {
  cookieSecure = nodeEnv === 'production';
}
if (cookieSameSite === 'none') {
  cookieSecure = true;
}

const corsOrigins = buildCorsOrigins(process.env, nodeEnv);

export const env = {
  host: process.env.HOST || '0.0.0.0',
  port: Number(process.env.PORT) || 4000,
  nodeEnv,
  jwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  volumeDir,
  dbPath: resolveFromRoot(process.env.DB_PATH, defaultDbPath),
  uploadsDir: resolveFromRoot(process.env.UPLOADS_DIR, defaultUploadsDir),
  clientUrl: corsOrigins[0] || 'http://localhost:5173',
  corsOrigins,
  cookieSameSite,
  cookieSecure,
  rootDir: ROOT_DIR,
  serverDir: SERVER_DIR,
  clientDistDir: path.join(ROOT_DIR, 'client', 'dist')
};
