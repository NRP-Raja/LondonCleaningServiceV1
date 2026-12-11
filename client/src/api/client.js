const API_BASE_URL = String(import.meta.env.VITE_API_BASE_URL || '')
  .trim()
  .replace(/\/+$/, '');

const CSRF_HEADERS = Object.freeze({
  'X-Requested-With': 'XMLHttpRequest'
});

const AUTH_401_IGNORED_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/register',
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
  const err = new Error(message);
  err.status = res.status;
  err.code = payload?.error?.code || 'REQUEST_FAILED';
  err.details = payload?.error?.details ?? null;
  return err;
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
  const { body, headers, params, ...rest } = options;
  const safeHeaders = headers && typeof headers === 'object' ? headers : {};
  const url = buildUrl(path, params);

  const isFormData =
    typeof FormData !== 'undefined' && body instanceof FormData;

  const finalHeaders = isFormData
    ? { ...safeHeaders, ...CSRF_HEADERS }
    : { 'Content-Type': 'application/json', ...safeHeaders, ...CSRF_HEADERS };

  const res = await fetch(url, {
    credentials: 'include',
    headers: finalHeaders,
    body:
      body === undefined
        ? undefined
        : isFormData
          ? body
          : JSON.stringify(body),
    ...rest
  });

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
  upload: (path, formData, method = 'POST') =>
    request(path, { method, body: formData }),
  async download(path, fallbackFilename = 'export.xlsx', params) {
    const url = buildUrl(path, params);
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: { ...CSRF_HEADERS }
    });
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

export function formatDate(dateStr) {
  if (!dateStr) return '—';
  const raw = String(dateStr).trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? new Date(`${raw}T12:00:00`)
    : new Date(raw);

  if (Number.isNaN(parsed.getTime())) return raw;

  return new Intl.DateTimeFormat('en-GB', {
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
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(parsed);
}
