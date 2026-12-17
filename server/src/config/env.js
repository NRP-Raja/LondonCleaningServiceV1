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
  'replace_with_64_hex_chars_from_openssl_rand_hex_32',
  'secret',
  'changeme',
  'dev-secret',
  'test-secret',
  'jwt_secret'
]);

const PLACEHOLDER_SECRET_PATTERNS = [
  /^(replace[-_]?with|change[-_]?me|your[-_]?secret|example|placeholder)/i,
  /^(sk|pk|whsec|re)_(test|live)?_?(replace|placeholder|example|changeme|your)/i,
  /replace[-_]?me/i,
  /openssl[-_]?rand/i
];

export function isPlaceholderSecret(value) {
  const trimmed = stripWrappingQuotes(value);
  if (!trimmed) return true;
  if (WEAK_SECRETS.has(trimmed.toLowerCase())) return true;
  return PLACEHOLDER_SECRET_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function stripWrappingQuotes(value) {
  let trimmed = String(value ?? '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function normalizeResendApiKey(value) {
  let cleaned = stripWrappingQuotes(value);
  if (/^bearer\s+/i.test(cleaned)) {
    cleaned = stripWrappingQuotes(cleaned.replace(/^bearer\s+/i, ''));
  }
  return cleaned;
}

export function isDeployedEnv(currentEnv = 'development') {
  const normalized =
    String(currentEnv || '').trim().toLowerCase() || 'development';
  return normalized !== 'development' && normalized !== 'test';
}

export function validatePaymentConfig(
  envVars = process.env,
  currentEnv = 'development'
) {
  const rawProvider = String(envVars?.PAYMENT_PROVIDER || '')
    .trim()
    .toLowerCase();
  const stripeSecretKey = String(envVars?.STRIPE_SECRET_KEY || '').trim();
  const stripePublishableKey = String(
    envVars?.STRIPE_PUBLISHABLE_KEY || ''
  ).trim();
  const stripeWebhookSecret = String(
    envVars?.STRIPE_WEBHOOK_SECRET || ''
  ).trim();
  const deployed = isDeployedEnv(currentEnv);

  const hasValidStripeSecret =
    Boolean(stripeSecretKey) && !isPlaceholderSecret(stripeSecretKey);

  const paymentProvider =
    rawProvider || (deployed || hasValidStripeSecret ? 'stripe' : 'simulated');

  if (!['simulated', 'stripe'].includes(paymentProvider)) {
    throw new Error(
      `Unsupported PAYMENT_PROVIDER "${paymentProvider}". Expected "simulated" or "stripe".`
    );
  }

  if (deployed && paymentProvider === 'simulated') {
    throw new Error(
      'Simulated payment provider is forbidden in deployed environments (staging/production). Configure PAYMENT_PROVIDER=stripe with real Stripe keys.'
    );
  }

  if (deployed) {
    if (!stripeSecretKey || isPlaceholderSecret(stripeSecretKey)) {
      throw new Error(
        'STRIPE_SECRET_KEY is required and must not be a placeholder in deployed environments (staging/production).'
      );
    }
    if (!stripeWebhookSecret || isPlaceholderSecret(stripeWebhookSecret)) {
      throw new Error(
        'STRIPE_WEBHOOK_SECRET is required and must not be a placeholder in deployed environments (staging/production).'
      );
    }
  } else if (paymentProvider === 'stripe' && (!stripeSecretKey || isPlaceholderSecret(stripeSecretKey))) {
    throw new Error(
      'STRIPE_SECRET_KEY is required when PAYMENT_PROVIDER=stripe.'
    );
  }

  return {
    paymentProvider,
    stripeSecretKey,
    stripePublishableKey,
    stripeWebhookSecret
  };
}

export function validateProductionJwtSecret(secret) {
  const trimmed = String(secret || '').trim();
  if (!trimmed) {
    throw new Error(
      'JWT_SECRET environment variable is required in deployed environments (staging/production). Generate one with: openssl rand -hex 32'
    );
  }
  if (trimmed.length < 32) {
    throw new Error(
      'JWT_SECRET must be at least 32 characters long in deployed environments (staging/production). Generate one with: openssl rand -hex 32'
    );
  }
  if (isPlaceholderSecret(trimmed)) {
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

  if (origins.size === 0 && !isDeployedEnv(currentEnv)) {
    origins.add('http://localhost:5173');
    origins.add('http://127.0.0.1:5173');
  }

  return Array.from(origins);
}

function resolveFromRoot(targetPath, defaultRel, rootDir = ROOT_DIR) {
  const raw = String(targetPath || '').trim() || defaultRel;
  if (raw === ':memory:') return ':memory:';
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rootDir, raw);
}

function isPathInsideDir(targetPath, dirPath) {
  const relative = path.relative(dirPath, targetPath);
  if (!relative) return true;
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !relative.startsWith('../') &&
    !path.isAbsolute(relative)
  );
}

export function resolveStoragePaths(
  envVars = process.env,
  rootDir = ROOT_DIR,
  currentEnv = 'development'
) {
  const volumeDirRaw = String(
    envVars.DATA_DIR || envVars.RAILWAY_VOLUME_MOUNT_PATH || ''
  ).trim();
  const volumeDir = volumeDirRaw
    ? path.isAbsolute(volumeDirRaw)
      ? path.resolve(volumeDirRaw)
      : path.resolve(rootDir, volumeDirRaw)
    : '';

  const defaultDbPath = volumeDir
    ? path.join(volumeDir, 'db', 'cleaning.db')
    : './server/data/cleaning.db';

  const defaultUploadsDir = volumeDir
    ? path.join(volumeDir, 'uploads')
    : './server/uploads';

  const explicitDbPath = String(envVars.DB_PATH || '').trim();
  const explicitUploadsDir = String(envVars.UPLOADS_DIR || '').trim();

  const dbPath = resolveFromRoot(explicitDbPath, defaultDbPath, rootDir);
  const uploadsDir = resolveFromRoot(
    explicitUploadsDir,
    defaultUploadsDir,
    rootDir
  );

  const outsideOverrides = [];
  if (volumeDir) {
    if (
      explicitDbPath &&
      explicitDbPath !== ':memory:' &&
      !isPathInsideDir(dbPath, volumeDir)
    ) {
      outsideOverrides.push(`DB_PATH (${dbPath})`);
    }
    if (explicitUploadsDir && !isPathInsideDir(uploadsDir, volumeDir)) {
      outsideOverrides.push(`UPLOADS_DIR (${uploadsDir})`);
    }
  }

  if (outsideOverrides.length > 0) {
    const message =
      `${outsideOverrides.join(' and ')} override DATA_DIR/RAILWAY_VOLUME_MOUNT_PATH (${volumeDir}) ` +
      'and resolve outside the persistent volume, which risks ephemeral container disk data loss. ' +
      'Unset DB_PATH/UPLOADS_DIR or point them inside DATA_DIR.';

    if (isDeployedEnv(currentEnv)) {
      throw new Error(message);
    }

    const normalizedEnv =
      String(currentEnv || '').trim().toLowerCase() || 'development';
    if (normalizedEnv === 'development') {
      console.warn(`[Config Warning] ${message}`);
    }
  }

  return { volumeDir, dbPath, uploadsDir };
}

const nodeEnv = process.env.NODE_ENV || 'development';
const isDeployed = isDeployedEnv(nodeEnv);
const devFallbackSecret = !isDeployed
  ? crypto.randomBytes(32).toString('hex')
  : '';

const rawJwtSecret = process.env.JWT_SECRET || devFallbackSecret;
const jwtSecret = isDeployed
  ? validateProductionJwtSecret(rawJwtSecret)
  : rawJwtSecret;

const { volumeDir, dbPath, uploadsDir } = resolveStoragePaths(
  process.env,
  ROOT_DIR,
  nodeEnv
);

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
  cookieSecure = isDeployed;
}
if (cookieSameSite === 'none') {
  cookieSecure = true;
}

const corsOrigins = buildCorsOrigins(process.env, nodeEnv);

const rawPaymentProvider = String(process.env.PAYMENT_PROVIDER || '')
  .trim()
  .toLowerCase();
const stripeSecretKey = String(process.env.STRIPE_SECRET_KEY || '').trim();
const stripePublishableKey = String(
  process.env.STRIPE_PUBLISHABLE_KEY || ''
).trim();
const stripeWebhookSecret = String(
  process.env.STRIPE_WEBHOOK_SECRET || ''
).trim();
const paymentProvider =
  rawPaymentProvider ||
  (isDeployed || (stripeSecretKey && !isPlaceholderSecret(stripeSecretKey))
    ? 'stripe'
    : 'simulated');

let emailProviderOverride;
let resendApiKeyOverride;
let emailFromOverride;
let emailReplyToOverride;

function resolveEmailProviderFromEnv(envVars = process.env) {
  const raw = stripWrappingQuotes(envVars?.EMAIL_PROVIDER).toLowerCase();
  if (raw) return raw;
  const key = normalizeResendApiKey(envVars?.RESEND_API_KEY);
  return key && !isPlaceholderSecret(key) ? 'resend' : 'mock';
}

const r2AccountId = String(process.env.R2_ACCOUNT_ID || '').trim();
const r2EndpointRaw = String(process.env.R2_ENDPOINT || '').trim();
const r2Endpoint =
  r2EndpointRaw ||
  (r2AccountId && !isPlaceholderSecret(r2AccountId)
    ? `https://${r2AccountId}.r2.cloudflarestorage.com`
    : '');

const reminderCronEnabled =
  String(process.env.REMINDER_CRON_ENABLED ?? 'true')
    .trim()
    .toLowerCase() !== 'false';
const parsedReminderInterval = Number(process.env.REMINDER_INTERVAL_MS);
const reminderIntervalMs =
  Number.isFinite(parsedReminderInterval) && parsedReminderInterval >= 1000
    ? Math.floor(parsedReminderInterval)
    : 900000;

let googleClientIdOverride;
let googleClientSecretOverride;
let googleCallbackUrlOverride;

export const env = {
  host: process.env.HOST || '0.0.0.0',
  port: Number(process.env.PORT) || 4000,
  nodeEnv,
  isDeployed,
  jwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  get googleClientId() {
    return googleClientIdOverride !== undefined
      ? googleClientIdOverride
      : String(process.env.GOOGLE_CLIENT_ID || '').trim();
  },
  set googleClientId(value) {
    googleClientIdOverride =
      value === undefined ? undefined : String(value || '').trim();
  },
  get googleClientSecret() {
    return googleClientSecretOverride !== undefined
      ? googleClientSecretOverride
      : String(process.env.GOOGLE_CLIENT_SECRET || '').trim();
  },
  set googleClientSecret(value) {
    googleClientSecretOverride =
      value === undefined ? undefined : String(value || '').trim();
  },
  get googleCallbackUrl() {
    return googleCallbackUrlOverride !== undefined
      ? googleCallbackUrlOverride
      : String(process.env.GOOGLE_CALLBACK_URL || '').trim();
  },
  set googleCallbackUrl(value) {
    googleCallbackUrlOverride =
      value === undefined ? undefined : String(value || '').trim();
  },
  volumeDir,
  dbPath,
  uploadsDir,
  clientUrl: corsOrigins[0] || 'http://localhost:5173',
  corsOrigins,
  cookieSameSite,
  cookieSecure,
  rootDir: ROOT_DIR,
  serverDir: SERVER_DIR,
  clientDistDir: path.join(ROOT_DIR, 'client', 'dist'),
  paymentProvider,
  stripeSecretKey,
  stripePublishableKey,
  stripeWebhookSecret,
  get emailProvider() {
    return emailProviderOverride !== undefined
      ? emailProviderOverride
      : resolveEmailProviderFromEnv(process.env);
  },
  set emailProvider(value) {
    emailProviderOverride =
      value === undefined ? undefined : stripWrappingQuotes(value).toLowerCase();
  },
  get resendApiKey() {
    return resendApiKeyOverride !== undefined
      ? resendApiKeyOverride
      : normalizeResendApiKey(process.env.RESEND_API_KEY);
  },
  set resendApiKey(value) {
    resendApiKeyOverride =
      value === undefined ? undefined : normalizeResendApiKey(value);
  },
  get emailFrom() {
    return emailFromOverride !== undefined
      ? emailFromOverride
      : stripWrappingQuotes(process.env.EMAIL_FROM);
  },
  set emailFrom(value) {
    emailFromOverride =
      value === undefined ? undefined : stripWrappingQuotes(value);
  },
  get emailReplyTo() {
    return emailReplyToOverride !== undefined
      ? emailReplyToOverride
      : stripWrappingQuotes(process.env.EMAIL_REPLY_TO);
  },
  set emailReplyTo(value) {
    emailReplyToOverride =
      value === undefined ? undefined : stripWrappingQuotes(value);
  },
  r2: {
    accountId: r2AccountId,
    accessKeyId: String(process.env.R2_ACCESS_KEY_ID || '').trim(),
    secretAccessKey: String(process.env.R2_SECRET_ACCESS_KEY || '').trim(),
    bucket: String(process.env.R2_BUCKET || '').trim(),
    endpoint: r2Endpoint,
    backupPrefix: String(process.env.R2_BACKUP_PREFIX || 'backups')
      .trim()
      .replace(/^\/+|\/+$/g, ''),
    retentionDays: Math.max(
      1,
      Number(process.env.BACKUP_RETENTION_DAYS) || 30
    )
  },
  reminderCronEnabled,
  reminderIntervalMs
};
