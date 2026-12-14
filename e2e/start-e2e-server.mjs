import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const clientIndexPath = path.join(ROOT_DIR, 'client', 'dist', 'index.html');
if (!fs.existsSync(clientIndexPath)) {
  console.error(
    'client/dist/index.html is missing. Run "npm run build:client" before running E2E tests.'
  );
  process.exit(1);
}

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmc-e2e-'));
const port = Number(process.env.E2E_PORT || 4179);
const host = '127.0.0.1';

process.env.DATA_DIR = tempDataDir;
process.env.DB_PATH = path.join(tempDataDir, 'db', 'cleaning.db');
process.env.UPLOADS_DIR = path.join(tempDataDir, 'uploads');
process.env.HOST = host;
process.env.PORT = String(port);
process.env.NODE_ENV = 'development';
process.env.PAYMENT_PROVIDER = 'simulated';
process.env.EMAIL_PROVIDER = 'mock';
process.env.REMINDER_CRON_ENABLED = 'false';
process.env.CORS_ORIGINS = `http://${host}:${port},http://localhost:${port}`;

const { env } = await import('../server/src/config/env.js');
const { initDb, checkpointAndCloseDb } = await import('../server/src/config/db.js');
const { runMigrations } = await import('../server/src/db/migrate.js');
const { runSeed } = await import('../server/src/db/seed.js');
const { createApp } = await import('../server/src/app.js');

fs.mkdirSync(env.uploadsDir, { recursive: true });
initDb(env.dbPath);
runMigrations();
runSeed();

const app = createApp({ corsOrigins: env.corsOrigins });
const server = app.listen(env.port, env.host, () => {
  console.log(
    `E2E server listening on http://${env.host}:${env.port} with isolated DATA_DIR=${tempDataDir}`
  );
});

let cleanedUp = false;
function cleanupTempDir() {
  if (cleanedUp) return;
  cleanedUp = true;
  try {
    checkpointAndCloseDb();
  } catch {
    // Ignore already closed DB
  }
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup on Windows
  }
}

function shutdown(signal) {
  console.log(`E2E server shutting down (${signal})...`);
  const forceExitTimer = setTimeout(() => {
    cleanupTempDir();
    process.exit(0);
  }, 3000);
  forceExitTimer.unref();

  server.close(() => {
    clearTimeout(forceExitTimer);
    cleanupTempDir();
    process.exit(0);
  });
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('exit', cleanupTempDir);
