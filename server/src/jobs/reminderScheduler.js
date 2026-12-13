import { env } from '../config/env.js';
import { dispatchUpcomingReminders } from '../services/notificationService.js';

let activeTimer = null;
let isRunning = false;

export async function runReminderTick({
  runFn = dispatchUpcomingReminders,
  now = new Date(),
  logger = console
} = {}) {
  if (isRunning) {
    return { skipped: true, reason: 'already_running' };
  }

  isRunning = true;
  try {
    const result = await Promise.resolve(runFn(now));
    return {
      skipped: false,
      ok: true,
      result
    };
  } catch (err) {
    try {
      logger?.error?.(
        `[ReminderScheduler] Tick failed: ${err?.message || 'Unknown error'}`
      );
    } catch {
      // Never let logger failure propagate
    }
    return {
      skipped: false,
      ok: false,
      error: err?.message || 'Unknown error'
    };
  } finally {
    isRunning = false;
  }
}

export function startReminderScheduler({
  intervalMs = env.reminderIntervalMs,
  runFn = dispatchUpcomingReminders,
  runImmediately = false,
  logger = console
} = {}) {
  if (activeTimer) {
    return {
      started: false,
      alreadyActive: true,
      intervalMs,
      stop: stopReminderScheduler
    };
  }

  const parsedInterval = Number(intervalMs);
  const safeIntervalMs =
    Number.isFinite(parsedInterval) && parsedInterval >= 50
      ? Math.floor(parsedInterval)
      : 900000;

  activeTimer = setInterval(() => {
    void runReminderTick({ runFn, logger });
  }, safeIntervalMs);

  if (typeof activeTimer.unref === 'function') {
    activeTimer.unref();
  }

  if (runImmediately) {
    void runReminderTick({ runFn, logger });
  }

  return {
    started: true,
    alreadyActive: false,
    intervalMs: safeIntervalMs,
    stop: stopReminderScheduler
  };
}

export function stopReminderScheduler() {
  if (activeTimer) {
    clearInterval(activeTimer);
    activeTimer = null;
    return true;
  }
  return false;
}

export function getReminderSchedulerState() {
  return {
    active: Boolean(activeTimer),
    running: isRunning
  };
}
