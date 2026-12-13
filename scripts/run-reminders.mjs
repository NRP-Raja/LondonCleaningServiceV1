import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { initDb, checkpointAndCloseDb } from '../server/src/config/db.js';
import { runMigrations } from '../server/src/db/migrate.js';
import { dispatchUpcomingReminders } from '../server/src/services/notificationService.js';

export function runRemindersJob({ now = new Date() } = {}) {
  initDb();
  try {
    runMigrations();
    const result = dispatchUpcomingReminders(now);
    return result;
  } finally {
    checkpointAndCloseDb();
  }
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    const result = runRemindersJob();
    console.log(
      `[jobs:reminders] Dispatched ${result.sentCount} appointment reminder(s).`
    );
  } catch (err) {
    console.error(`[jobs:reminders] Failed: ${err.message}`);
    process.exit(1);
  }
}
