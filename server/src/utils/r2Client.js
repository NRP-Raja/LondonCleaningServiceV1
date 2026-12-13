import crypto from 'node:crypto';
import { env, isPlaceholderSecret } from '../config/env.js';

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function encodeCanonicalPath(pathname) {
  return pathname
    .split('/')
    .map((seg) => encodeRfc3986(seg))
    .join('/');
}

function formatAmzDate(date = new Date()) {
  const iso = date.toISOString();
  const amzDate = iso.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const dateStamp = amzDate.slice(0, 8);
  return { amzDate, dateStamp };
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

export function parseListObjectsXml(xmlText) {
  const results = [];
  const contentsRe = /<Contents>([\s\S]*?)<\/Contents>/g;
  let match;
  while ((match = contentsRe.exec(String(xmlText || ''))) !== null) {
    const block = match[1];
    const keyMatch = /<Key>([\s\S]*?)<\/Key>/.exec(block);
    const modifiedMatch = /<LastModified>([\s\S]*?)<\/LastModified>/.exec(block);
    const sizeMatch = /<Size>([\s\S]*?)<\/Size>/.exec(block);
    const etagMatch = /<ETag>([\s\S]*?)<\/ETag>/.exec(block);
    if (keyMatch) {
      results.push({
        key: decodeXmlEntities(keyMatch[1].trim()),
        lastModified: modifiedMatch ? modifiedMatch[1].trim() : null,
        size: sizeMatch ? Number(sizeMatch[1].trim()) : 0,
        etag: etagMatch ? decodeXmlEntities(etagMatch[1].trim()).replace(/^"|"$/g, '') : null
      });
    }
  }
  return results;
}

export function signR2Request({
  method,
  url,
  body = '',
  accessKeyId,
  secretAccessKey,
  region = 'auto',
  service = 's3',
  date = new Date(),
  extraHeaders = {}
}) {
  const targetUrl = url instanceof URL ? url : new URL(url);
  const { amzDate, dateStamp } = formatAmzDate(date);
  const payloadBuffer =
    body === null || body === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(String(body), 'utf8');
  const payloadHash = sha256Hex(payloadBuffer);

  const canonicalUri = encodeCanonicalPath(targetUrl.pathname || '/');
  const queryEntries = [];
  for (const [k, v] of targetUrl.searchParams.entries()) {
    queryEntries.push([encodeRfc3986(k), encodeRfc3986(v)]);
  }
  queryEntries.sort((a, b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])
  );
  const canonicalQueryString = queryEntries
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const headerMap = new Map();
  headerMap.set('host', targetUrl.host);
  headerMap.set('x-amz-content-sha256', payloadHash);
  headerMap.set('x-amz-date', amzDate);

  for (const [k, v] of Object.entries(extraHeaders || {})) {
    if (v !== undefined && v !== null) {
      headerMap.set(k.toLowerCase(), String(v).trim());
    }
  }

  const sortedHeaderKeys = Array.from(headerMap.keys()).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((k) => `${k}:${headerMap.get(k)}\n`)
    .join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalRequest = [
    String(method || 'GET').toUpperCase(),
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest)
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto
    .createHmac('sha256', kSigning)
    .update(stringToSign)
    .digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const headers = {
    Authorization: authorization,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash
  };
  for (const [k, v] of Object.entries(extraHeaders || {})) {
    if (v !== undefined && v !== null) {
      headers[k] = String(v).trim();
    }
  }

  return {
    headers,
    amzDate,
    dateStamp,
    payloadHash,
    canonicalRequest,
    stringToSign,
    signature
  };
}

export function resolveR2Config(overrides = {}) {
  const accountId = String(
    overrides.accountId ?? process.env.R2_ACCOUNT_ID ?? env.r2.accountId ?? ''
  ).trim();
  const accessKeyId = String(
    overrides.accessKeyId ?? process.env.R2_ACCESS_KEY_ID ?? env.r2.accessKeyId ?? ''
  ).trim();
  const secretAccessKey = String(
    overrides.secretAccessKey ??
      process.env.R2_SECRET_ACCESS_KEY ??
      env.r2.secretAccessKey ??
      ''
  ).trim();
  const bucket = String(
    overrides.bucket ?? process.env.R2_BUCKET ?? env.r2.bucket ?? ''
  ).trim();
  const rawEndpoint = String(
    overrides.endpoint ?? process.env.R2_ENDPOINT ?? env.r2.endpoint ?? ''
  ).trim();

  const endpoint = (
    rawEndpoint ||
    (accountId && !isPlaceholderSecret(accountId)
      ? `https://${accountId}.r2.cloudflarestorage.com`
      : '')
  ).replace(/\/+$/, '');

  if (
    !accessKeyId ||
    isPlaceholderSecret(accessKeyId) ||
    !secretAccessKey ||
    isPlaceholderSecret(secretAccessKey) ||
    !bucket ||
    !endpoint ||
    endpoint.includes('replace_with_account_id')
  ) {
    throw new Error(
      'Cloudflare R2 credentials are not configured. Set R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, and R2_ENDPOINT (or R2_ACCOUNT_ID).'
    );
  }

  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucket,
    endpoint,
    region: String(overrides.region || 'auto').trim(),
    service: String(overrides.service || 's3').trim()
  };
}

export function createR2Client(options = {}) {
  const cfg = resolveR2Config(options);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('Global fetch is unavailable for Cloudflare R2 requests.');
  }

  function buildObjectUrl(key, searchParams = null) {
    const cleanKey = String(key || '').replace(/^\/+/, '');
    const pathPart = cleanKey
      ? `/${encodeURIComponent(cfg.bucket)}/${cleanKey
          .split('/')
          .map((seg) => encodeURIComponent(seg))
          .join('/')}`
      : `/${encodeURIComponent(cfg.bucket)}`;
    const url = new URL(`${cfg.endpoint}${pathPart}`);
    if (searchParams) {
      for (const [k, v] of Object.entries(searchParams)) {
        if (v !== undefined && v !== null && v !== '') {
          url.searchParams.set(k, String(v));
        }
      }
    }
    return url;
  }

  async function request({
    method,
    key = '',
    searchParams = null,
    body = null,
    extraHeaders = {}
  }) {
    const url = buildObjectUrl(key, searchParams);
    const signed = signR2Request({
      method,
      url,
      body,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      region: cfg.region,
      service: cfg.service,
      extraHeaders
    });

    const response = await fetchImpl(url.toString(), {
      method,
      headers: signed.headers,
      ...(body !== null && body !== undefined && !['GET', 'HEAD'].includes(method)
        ? { body }
        : {})
    });

    if (!response.ok) {
      let detail = '';
      try {
        detail = await response.text();
      } catch {
        detail = '';
      }
      throw new Error(
        `R2 ${method} ${url.pathname} failed with HTTP ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ''}`
      );
    }

    return response;
  }

  return {
    bucket: cfg.bucket,
    endpoint: cfg.endpoint,

    async putObject({
      key,
      body,
      contentType = 'application/octet-stream',
      metadata = {}
    }) {
      const extraHeaders = {
        'Content-Type': contentType
      };
      for (const [k, v] of Object.entries(metadata || {})) {
        if (v !== undefined && v !== null) {
          extraHeaders[`x-amz-meta-${String(k).toLowerCase()}`] = String(v);
        }
      }
      const response = await request({
        method: 'PUT',
        key,
        body,
        extraHeaders
      });
      return {
        key,
        status: response.status,
        etag: response.headers.get('etag')?.replace(/^"|"$/g, '') || null
      };
    },

    async getObject({ key }) {
      const response = await request({
        method: 'GET',
        key
      });
      const arrayBuf = await response.arrayBuffer();
      return {
        key,
        status: response.status,
        body: Buffer.from(arrayBuf),
        contentType: response.headers.get('content-type') || null,
        etag: response.headers.get('etag')?.replace(/^"|"$/g, '') || null
      };
    },

    async listObjects({ prefix = '', maxKeys = 1000 } = {}) {
      const response = await request({
        method: 'GET',
        key: '',
        searchParams: {
          'list-type': '2',
          'max-keys': String(maxKeys),
          ...(prefix ? { prefix } : {})
        }
      });
      const xml = await response.text();
      return parseListObjectsXml(xml);
    },

    async deleteObject({ key }) {
      const response = await request({
        method: 'DELETE',
        key
      });
      return {
        key,
        deleted: true,
        status: response.status
      };
    }
  };
}
