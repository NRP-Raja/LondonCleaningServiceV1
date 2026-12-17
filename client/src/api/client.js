const API_BASE_URL = String(import.meta.env.VITE_API_BASE_URL || '')
  .trim()
  .replace(/\/+$/, '');

const CSRF_HEADERS = Object.freeze({
  'X-Requested-With': 'XMLHttpRequest'
});

const AUTH_401_IGNORED_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/verify-email',
  '/api/auth/verify-email/resend',
  '/api/auth/session'
]);

const unauthorizedListeners = new Set();

export function onUnauthorized(listener) {
  if (typeof listener !== 'function') {
    return () => {};
  }
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

function getNormalizedPathname(path) {
  const raw = String(path || '').trim();
  try {
    const parsed = new URL(raw, 'http://localhost');
    return parsed.pathname.replace(/\/+$/, '') || '/';
  } catch {
    return raw.split('?')[0].replace(/\/+$/, '') || '/';
  }
}

function notifyUnauthorized(path, error) {
  const pathname = getNormalizedPathname(path);
  if (AUTH_401_IGNORED_PATHS.has(pathname)) {
    return;
  }
  if (
    pathname === '/api/auth/change-password' &&
    error?.code === 'INVALID_CREDENTIALS'
  ) {
    return;
  }
  for (const listener of unauthorizedListeners) {
    try {
      listener(error, pathname);
    } catch {
      // Keep API error handling isolated from listener errors
    }
  }
}

export function resolveAssetUrl(assetPath) {
  if (!assetPath) return '';
  if (/^(https?:|data:|blob:)/i.test(assetPath)) return assetPath;
  if (!API_BASE_URL) return assetPath;
  const normalized = assetPath.startsWith('/') ? assetPath : `/${assetPath}`;
  return `${API_BASE_URL}${normalized}`;
}

function buildUrl(path, params) {
  const fullPath =
    API_BASE_URL && path.startsWith('/') ? `${API_BASE_URL}${path}` : path;
  if (!params || typeof params !== 'object') return fullPath;
  const search = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val === undefined || val === null || val === '') continue;
    search.set(key, String(val));
  }
  const qs = search.toString();
  if (!qs) return fullPath;
  return `${fullPath}${fullPath.includes('?') ? '&' : '?'}${qs}`;
}

export const DEFAULT_TIMEOUT_MS = 20000;

export class ApiError extends Error {
  constructor(
    message,
    { status = 0, code = 'REQUEST_FAILED', details = null, retryAfterSeconds } = {}
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    if (retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = retryAfterSeconds;
    }
  }
}

async function parseErrorResponse(res) {
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  const message =
    payload?.error?.message ||
    payload?.message ||
    `Request failed (${res.status})`;
  const retryAfterHeader = res.headers.get('Retry-After');
  let retryAfterSeconds;
  if (retryAfterHeader) {
    const parsedRetry = Number.parseInt(retryAfterHeader, 10);
    if (Number.isFinite(parsedRetry)) {
      retryAfterSeconds = parsedRetry;
    }
  }
  return new ApiError(message, {
    status: res.status,
    code: payload?.error?.code || 'REQUEST_FAILED',
    details: payload?.error?.details ?? null,
    retryAfterSeconds
  });
}

function createRequestAbortControl(timeoutMs, callerSignal) {
  const controller = new AbortController();
  let timedOut = false;
  let timeoutId;
  let onCallerAbort;

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      onCallerAbort = () => controller.abort(callerSignal.reason);
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
      if (callerSignal && onCallerAbort) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    }
  };
}

export function createIdempotencyKey() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  const ts = Date.now().toString(16);
  const randA = Math.random().toString(16).slice(2, 10);
  const randB = Math.random().toString(16).slice(2, 10);
  return `idem-${ts}-${randA}-${randB}`;
}

async function request(path, options = {}) {
  const {
    body,
    headers,
    params,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal: callerSignal,
    ...rest
  } = options;
  const safeHeaders = headers && typeof headers === 'object' ? headers : {};
  const url = buildUrl(path, params);

  const isFormData =
    typeof FormData !== 'undefined' && body instanceof FormData;

  const finalHeaders = isFormData
    ? { ...safeHeaders, ...CSRF_HEADERS }
    : { 'Content-Type': 'application/json', ...safeHeaders, ...CSRF_HEADERS };

  const abortControl = createRequestAbortControl(timeoutMs, callerSignal);

  let res;
  try {
    res = await fetch(url, {
      credentials: 'include',
      headers: finalHeaders,
      body:
        body === undefined
          ? undefined
          : isFormData
            ? body
            : JSON.stringify(body),
      signal: abortControl.signal,
      ...rest
    });
  } catch (err) {
    if (abortControl.didTimeout()) {
      throw new ApiError('Request timed out. Please try again.', {
        status: 408,
        code: 'REQUEST_TIMEOUT'
      });
    }
    throw err;
  } finally {
    abortControl.cleanup();
  }

  if (!res.ok) {
    const err = await parseErrorResponse(res);
    if (res.status === 401) {
      notifyUnauthorized(path, err);
    }
    throw err;
  }

  if (res.status === 204) return null;
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    return res.json();
  }
  return res.text();
}

export const api = {
  get: (path, params, options) =>
    request(path, { ...(options || {}), method: 'GET', params }),
  post: (path, body, options) =>
    request(path, { ...(options || {}), method: 'POST', body }),
  patch: (path, body, options) =>
    request(path, { ...(options || {}), method: 'PATCH', body }),
  put: (path, body, options) =>
    request(path, { ...(options || {}), method: 'PUT', body }),
  delete: (path, options) =>
    request(path, { ...(options || {}), method: 'DELETE' }),
  upload: (path, formData, method = 'POST', options) =>
    request(path, { ...(options || {}), method, body: formData }),
  async download(path, fallbackFilename = 'export.xlsx', params, options = {}) {
    const { timeoutMs = DEFAULT_TIMEOUT_MS, signal: callerSignal } = options || {};
    const url = buildUrl(path, params);
    const abortControl = createRequestAbortControl(timeoutMs, callerSignal);
    let res;
    try {
      res = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: { ...CSRF_HEADERS },
        signal: abortControl.signal
      });
    } catch (err) {
      if (abortControl.didTimeout()) {
        throw new ApiError('Request timed out. Please try again.', {
          status: 408,
          code: 'REQUEST_TIMEOUT'
        });
      }
      throw err;
    } finally {
      abortControl.cleanup();
    }
    if (!res.ok) {
      const err = await parseErrorResponse(res);
      if (res.status === 401) {
        notifyUnauthorized(path, err);
      }
      throw err;
    }

    const disposition = res.headers.get('content-disposition') || '';
    const match = /filename="?([^";]+)"?/i.exec(disposition);
    const filename = match?.[1] || fallbackFilename;

    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objectUrl);
  }
};

export function getGoogleOAuthUrl() {
  return API_BASE_URL ? `${API_BASE_URL}/api/auth/google` : '/api/auth/google';
}

export function forgotPassword(email) {
  return api.post('/api/auth/forgot-password', { email });
}

export function resetPassword({ email, otp, new_password }) {
  return api.post('/api/auth/reset-password', { email, otp, new_password });
}

export function verifyEmailOtp({ email, otp }) {
  return api.post('/api/auth/verify-email', { email, otp });
}

export function resendEmailVerificationOtp(email) {
  return api.post('/api/auth/verify-email/resend', { email });
}

export function changePassword({ currentPassword, newPassword }) {
  return api.post('/api/auth/change-password', {
    currentPassword,
    newPassword
  });
}

export function requestEmailVerification() {
  return api.post('/api/auth/verify-email/request');
}

export function confirmEmailVerification(otp) {
  return api.post('/api/auth/verify-email/confirm', { otp });
}

export function requestGuestClaimOtp(referenceCode) {
  return api.post('/api/auth/claim-guest/request-otp', {
    reference_code: referenceCode
  });
}

export function claimGuestBookings({ referenceCode, email, otp }) {
  return api.post('/api/auth/claim-guest', {
    reference_code: referenceCode,
    ...(email ? { email } : {}),
    otp
  });
}

export function getCheckoutStatus(sessionId) {
  return api.get('/api/public/bookings/checkout-status', {
    session_id: sessionId
  });
}

export function reconcilePayments(options = {}) {
  return api.post('/api/manager/payments/reconcile', options);
}

const gbpFormatter = new Intl.NumberFormat('en-GB', {
  style: 'currency',
  currency: 'GBP',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

export function formatGBP(pence) {
  const numeric = Number(pence || 0);
  if (!Number.isFinite(numeric)) return '£0.00';
  return gbpFormatter.format(numeric / 100);
}

export const LONDON_TIMEZONE = 'Europe/London';

const londonDateIsoFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: LONDON_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

const londonPartsFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: LONDON_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23'
});

function getLondonParts(date) {
  const parts = londonPartsFormatter.formatToParts(date);
  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = Number(part.value);
    }
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second
  };
}

function isRealCalendarDate(dateStr) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

export function getLondonTodayIso(now = new Date()) {
  const target = now instanceof Date ? now : new Date(now);
  return londonDateIsoFormatter.format(target);
}

export function getLondonDateDaysAhead(days = 1, now = new Date()) {
  const todayIso = getLondonTodayIso(now);
  const [year, month, day] = todayIso.split('-').map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + Number(days || 0)));
  return shifted.toISOString().slice(0, 10);
}

export function getLondonNowTimestamp(now = new Date()) {
  const target = now instanceof Date ? now : new Date(now);
  return target.getTime();
}

export function parseLondonDateTime(dateStr, timeStr) {
  const cleanDate = String(dateStr || '').trim();
  const cleanTime = String(timeStr || '').trim();
  if (!isRealCalendarDate(cleanDate)) return null;

  const timeMatch = /^(\d{2}):(\d{2})$/.exec(cleanTime);
  if (!timeMatch) return null;
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

  const [year, month, day] = cleanDate.split('-').map(Number);
  const baseUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);

  // Check BST (UTC+1) first, then GMT (UTC+0)
  const candidates = [new Date(baseUtcMs - 60 * 60 * 1000), new Date(baseUtcMs)];
  const matches = candidates.filter((candidate) => {
    const p = getLondonParts(candidate);
    return (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute
    );
  });

  if (matches.length === 0) {
    // Non-existent wall time during UK spring-forward DST transition
    return null;
  }
  return matches[0];
}

export function getScheduledWindowStatus(
  scheduledDate,
  scheduledTime,
  cleanerAcknowledged,
  status,
  options = {}
) {
  const {
    startedAt = null,
    now = new Date(),
    onTheWayLeadMins = 120,
    inProgressLeadMins = 15,
    minCompleteElapsedMins = 10
  } = options || {};

  const nowMs = getLondonNowTimestamp(now);
  const scheduledAt = parseLondonDateTime(scheduledDate, scheduledTime);
  const scheduledMs = scheduledAt ? scheduledAt.getTime() : null;
  const minutesUntilStart =
    scheduledMs !== null ? Math.ceil((scheduledMs - nowMs) / 60000) : null;

  let onTheWay = { allowed: true, code: null, reason: '' };
  if (!cleanerAcknowledged) {
    onTheWay = {
      allowed: false,
      code: 'JOB_NOT_ACKNOWLEDGED',
      reason: 'Acknowledge job first'
    };
  } else if (scheduledMs !== null && nowMs < scheduledMs - onTheWayLeadMins * 60000) {
    onTheWay = {
      allowed: false,
      code: 'SCHEDULE_WINDOW_BLOCKED',
      reason: 'Available 2h before scheduled London time'
    };
  }

  let inProgress = { allowed: true, code: null, reason: '' };
  if (scheduledMs !== null && nowMs < scheduledMs - inProgressLeadMins * 60000) {
    inProgress = {
      allowed: false,
      code: 'SCHEDULE_WINDOW_BLOCKED',
      reason: `Available ${inProgressLeadMins}m before scheduled London time`
    };
  }

  let completed = { allowed: true, code: null, reason: '' };
  if (scheduledMs !== null && nowMs < scheduledMs) {
    completed = {
      allowed: false,
      code: 'SCHEDULE_WINDOW_BLOCKED',
      reason: 'Available after scheduled London start time'
    };
  } else if (startedAt) {
    const rawStarted = String(startedAt).trim();
    const normalizedStarted = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(rawStarted)
      ? `${rawStarted.replace(' ', 'T')}Z`
      : rawStarted;
    const startedDate = new Date(normalizedStarted);
    if (
      !Number.isNaN(startedDate.getTime()) &&
      nowMs - startedDate.getTime() < minCompleteElapsedMins * 60000
    ) {
      completed = {
        allowed: false,
        code: 'SCHEDULE_WINDOW_BLOCKED',
        reason: `Available ${minCompleteElapsedMins}m after starting cleaning`
      };
    }
  }

  let nextStatus = null;
  let activeCheck = { allowed: true, code: null, reason: '' };
  if (status === 'assigned' || status === 'rescheduled') {
    nextStatus = 'on_the_way';
    activeCheck = onTheWay;
  } else if (status === 'on_the_way') {
    nextStatus = 'in_progress';
    activeCheck = inProgress;
  } else if (status === 'in_progress') {
    nextStatus = 'completed';
    activeCheck = completed;
  }

  return {
    scheduledAt,
    nowMs,
    minutesUntilStart,
    nextStatus,
    allowed: activeCheck.allowed,
    code: activeCheck.code,
    reason: activeCheck.reason,
    onTheWay,
    inProgress,
    completed
  };
}

export function formatDate(dateStr) {
  if (!dateStr) return '—';
  const raw = String(dateStr).trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? new Date(`${raw}T12:00:00Z`)
    : new Date(raw);

  if (Number.isNaN(parsed.getTime())) return raw;

  return new Intl.DateTimeFormat('en-GB', {
    timeZone: LONDON_TIMEZONE,
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  }).format(parsed);
}

export function formatDateTime(dateStr) {
  if (!dateStr) return '—';
  const raw = String(dateStr).trim();
  const normalized =
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
      ? `${raw.replace(' ', 'T')}Z`
      : raw;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return raw;

  return new Intl.DateTimeFormat('en-GB', {
    timeZone: LONDON_TIMEZONE,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(parsed);
}
