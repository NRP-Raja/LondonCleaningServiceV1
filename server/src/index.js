import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { env, validatePaymentConfig } from './config/env.js';
import { checkpointAndCloseDb } from './config/db.js';
import { runMigrations } from './db/migrate.js';
import { bootstrapInitialManager, seedBaseline } from './db/seed.js';
import { createApp } from './app.js';
import { getEmailConfigDiagnostics } from './modules/notifications/emailService.js';
import {
  startReminderScheduler,
  stopReminderScheduler
} from './jobs/reminderScheduler.js';

export function startServer() {
  validatePaymentConfig(process.env, env.nodeEnv);
  if (env.nodeEnv !== 'test') {
    console.log(
      `[EMAIL-CONFIG] ${JSON.stringify(getEmailConfigDiagnostics())}`
    );
  }
  fs.mkdirSync(env.uploadsDir, { recursive: true });
  runMigrations();
  seedBaseline();

  const bootstrapResult = bootstrapInitialManager();
  if (bootstrapResult.created) {
    console.log(
      `Bootstrapped initial manager account (${bootstrapResult.email}).`
    );
  }

  const app = createApp();
  const server = app.listen(env.port, env.host, () => {
    console.log(
      `Thames & Mayfair Cleaning API listening on http://${env.host}:${env.port} (${env.nodeEnv})`
    );
  });

  if (env.nodeEnv !== 'test' && env.reminderCronEnabled) {
    startReminderScheduler({
      intervalMs: env.reminderIntervalMs,
      runImmediately: true
    });
  }

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}. Stopping jobs, closing server and checkpointing SQLite WAL...`);

    stopReminderScheduler();

    const forceTimer = setTimeout(() => {
      checkpointAndCloseDb();
      process.exit(1);
    }, 10000);
    forceTimer.unref();

    server.close(() => {
      clearTimeout(forceTimer);
      checkpointAndCloseDb();
      process.exit(0);
    });
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));

  return server;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  startServer();
}
