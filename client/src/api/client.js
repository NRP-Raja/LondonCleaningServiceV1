const API_BASE_URL = String(import.meta.env.VITE_API_BASE_URL || '')
  .trim()
  .replace(/\/+$/, '');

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

async function request(path, options = {}) {
  const { body, headers = {}, params, ...rest } = options;
  const url = buildUrl(path, params);

  const isFormData =
    typeof FormData !== 'undefined' && body instanceof FormData;

  const finalHeaders = isFormData
    ? { ...headers }
    : { 'Content-Type': 'application/json', ...headers };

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
    throw await parseErrorResponse(res);
  }

  if (res.status === 204) return null;
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    return res.json();
  }
  return res.text();
}

export const api = {
  get: (path, params) => request(path, { method: 'GET', params }),
  post: (path, body) => request(path, { method: 'POST', body }),
  patch: (path, body) => request(path, { method: 'PATCH', body }),
  put: (path, body) => request(path, { method: 'PUT', body }),
  delete: (path) => request(path, { method: 'DELETE' }),
  upload: (path, formData, method = 'POST') =>
    request(path, { method, body: formData }),
  async download(path, fallbackFilename = 'export.xlsx', params) {
    const url = buildUrl(path, params);
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include'
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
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
