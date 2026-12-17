import {
  env,
  isDeployedEnv,
  isPlaceholderSecret,
  normalizeResendApiKey,
  stripWrappingQuotes
} from '../../config/env.js';
import * as emailDeliveryRepository from './emailDeliveryRepository.js';
import { AppError } from '../../middleware/validate.js';

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const DEFAULT_MAX_ATTEMPTS = 3;
const MOCK_FALLBACK_FROM = 'Thames & Mayfair Cleaning <no-reply@example.com>';
const MAX_LOGGED_BODY_CHARS = 2000;

const capturedTestEmails = [];
let customFetchImpl = null;

export function setEmailFetchImpl(fn) {
  customFetchImpl = typeof fn === 'function' ? fn : null;
}

export function getCapturedTestEmails() {
  return [...capturedTestEmails];
}

export function clearCapturedTestEmails() {
  capturedTestEmails.length = 0;
}

export function maskEmailForLogs(email) {
  if (!email || typeof email !== 'string') return null;
  if (!isDeployedEnv(process.env.NODE_ENV || env.nodeEnv || 'development')) {
    return email;
  }
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  return `${local.slice(0, 1)}***@${domain}`;
}

function maskApiKeyForDiagnostics(apiKey) {
  const clean = String(apiKey || '').trim();
  if (!clean) return 'unset';
  const prefix = clean.startsWith('re_') ? 're_' : `${clean.slice(0, 2)}*`;
  return `${prefix}*** (len=${clean.length})`;
}

function isExampleDomainAddress(address) {
  const raw = stripWrappingQuotes(address).toLowerCase();
  if (!raw) return false;
  return /@example\.(com|org|net)\b/i.test(raw);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function resolveEmailRuntimeConfig() {
  const currentNodeEnv = stripWrappingQuotes(
    process.env.NODE_ENV || env.nodeEnv || 'development'
  ).toLowerCase() || 'development';
  const deployed = isDeployedEnv(currentNodeEnv);

  const explicitProvider = stripWrappingQuotes(
    process.env.EMAIL_PROVIDER ?? ''
  ).toLowerCase();
  const apiKey = normalizeResendApiKey(
    process.env.RESEND_API_KEY ?? env.resendApiKey ?? ''
  );
  const hasValidApiKey = Boolean(apiKey) && !isPlaceholderSecret(apiKey);

  const provider =
    explicitProvider ||
    (env.emailProvider && env.emailProvider !== 'mock'
      ? env.emailProvider
      : hasValidApiKey
        ? 'resend'
        : 'mock');

  const configuredFrom = stripWrappingQuotes(
    process.env.EMAIL_FROM ?? env.emailFrom ?? ''
  );
  const configuredReplyTo = stripWrappingQuotes(
    process.env.EMAIL_REPLY_TO ?? env.emailReplyTo ?? ''
  );

  // Never send placeholder @example.com reply_to addresses to Resend
  const replyTo =
    provider === 'resend' && isExampleDomainAddress(configuredReplyTo)
      ? ''
      : configuredReplyTo;

  return {
    currentNodeEnv,
    deployed,
    explicitProvider,
    provider,
    apiKey,
    hasValidApiKey,
    configuredFrom,
    from: configuredFrom || MOCK_FALLBACK_FROM,
    replyTo
  };
}

export function getEmailConfigDiagnostics() {
  const cfg = resolveEmailRuntimeConfig();
  return {
    provider: cfg.provider,
    from: cfg.configuredFrom || '(unset)',
    replyTo: cfg.replyTo || '(unset)',
    apiKeyConfigured: cfg.hasValidApiKey,
    apiKeyDiagnostic: maskApiKeyForDiagnostics(cfg.apiKey),
    nodeEnv: cfg.currentNodeEnv
  };
}

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRetryDelayMs(attempt, currentNodeEnv) {
  if (currentNodeEnv === 'test') return 1;
  return 250 * 2 ** (attempt - 1);
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function captureForTestIfEnabled(record) {
  if (String(process.env.NODE_ENV || '').trim().toLowerCase() === 'test') {
    capturedTestEmails.push({
      ...record,
      createdAt: new Date().toISOString()
    });
  }
}

function logNonSensitiveEmailSummary(
  prefix,
  {
    to,
    type,
    subject,
    bookingId,
    status,
    providerMessageId = null,
    from = null,
    error
  }
) {
  try {
    const payload = {
      timestamp: new Date().toISOString(),
      recipientEmail: maskEmailForLogs(to),
      type,
      subject,
      bookingId: bookingId ?? null,
      status
    };
    if (from) {
      payload.from = from;
    }
    if (providerMessageId) {
      payload.providerMessageId = providerMessageId;
    }
    if (error) {
      payload.error = error;
    }
    console.log(`${prefix} ${JSON.stringify(payload)}`);
  } catch {
    // Never let logging throw
  }
}

function logResendFailure({
  statusCode,
  statusText = null,
  responseBody = null,
  attempt = 1,
  totalAttempts = 1,
  from,
  recipient,
  type,
  apiKey,
  error
}) {
  try {
    const rawBodyStr =
      typeof responseBody === 'string'
        ? responseBody.slice(0, MAX_LOGGED_BODY_CHARS)
        : responseBody !== null && responseBody !== undefined
          ? JSON.stringify(responseBody).slice(0, MAX_LOGGED_BODY_CHARS)
          : '';

    let parsedBody = null;
    if (rawBodyStr) {
      try {
        parsedBody = JSON.parse(rawBodyStr);
      } catch {
        parsedBody = null;
      }
    }

    const structured = {
      timestamp: new Date().toISOString(),
      statusCode,
      status: statusCode,
      ...(statusText ? { statusText } : {}),
      attempt,
      totalAttempts,
      from: from || '(unset)',
      recipientEmail: maskEmailForLogs(recipient),
      type,
      apiKeyDiagnostic: maskApiKeyForDiagnostics(apiKey),
      responseBody: parsedBody ?? (rawBodyStr || null),
      error
    };

    console.error(`[RESEND-ERROR] ${JSON.stringify(structured)}`);
  } catch {
    // Never let error logging throw
  }
}

function safeRecordDelivery(entry) {
  try {
    return emailDeliveryRepository.recordEmailDelivery(entry);
  } catch (err) {
    if (
      String(err?.message || '').includes('no such table') ||
      String(err?.message || '').includes('database is not open')
    ) {
      return null;
    }
    throw err;
  }
}

export async function sendTransactionalEmail({
  to,
  type = 'transactional',
  subject,
  html = null,
  text = null,
  bookingId = null,
  from = null,
  replyTo = null,
  maxAttempts = DEFAULT_MAX_ATTEMPTS
}) {
  const recipient = stripWrappingQuotes(to).toLowerCase();
  if (!recipient) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Recipient email is required.');
  }

  const cleanType = String(type || 'transactional').trim();
  const cleanSubject = String(
    subject || 'Thames & Mayfair Cleaning Notification'
  ).trim();
  const textBody =
    text ??
    (html ? String(html).replace(/<[^>]+>/g, ' ').trim() : cleanSubject);
  const htmlBody =
    html ?? `<p>${escapeHtml(textBody).replace(/\n/g, '<br/>')}</p>`;

  const cfg = resolveEmailRuntimeConfig();
  const explicitFrom = from !== null && from !== undefined ? stripWrappingQuotes(from) : '';
  const sender = explicitFrom || cfg.configuredFrom;
  const replyAddress =
    replyTo !== null && replyTo !== undefined
      ? stripWrappingQuotes(replyTo)
      : cfg.replyTo;

  if (cfg.provider === 'mock') {
    const mockSender = sender || MOCK_FALLBACK_FROM;
    const delivery = safeRecordDelivery({
      provider: 'mock',
      providerMessageId: null,
      recipientEmail: recipient,
      type: cleanType,
      subject: cleanSubject,
      bookingId,
      status: 'mocked',
      attempts: 1,
      errorMessage: null
    });

    captureForTestIfEnabled({
      to: recipient,
      from: mockSender,
      type: cleanType,
      subject: cleanSubject,
      html: htmlBody,
      text: textBody,
      bookingId,
      status: 'mocked'
    });

    logNonSensitiveEmailSummary('[EMAIL-MOCK]', {
      to: recipient,
      type: cleanType,
      subject: cleanSubject,
      bookingId,
      status: 'mocked'
    });

    return {
      ok: true,
      provider: 'mock',
      status: 'mocked',
      delivery
    };
  }

  if (cfg.provider !== 'resend') {
    const errMessage = `Unsupported EMAIL_PROVIDER "${cfg.provider}". Expected "resend" or "mock".`;
    logResendFailure({
      statusCode: 'config_error',
      from: sender,
      recipient,
      type: cleanType,
      apiKey: cfg.apiKey,
      error: errMessage
    });
    const delivery = safeRecordDelivery({
      provider: cfg.provider || 'unknown',
      recipientEmail: recipient,
      type: cleanType,
      subject: cleanSubject,
      bookingId,
      status: 'failed',
      attempts: 1,
      errorMessage: errMessage
    });
    return {
      ok: false,
      provider: cfg.provider,
      status: 'failed',
      statusCode: null,
      responseBody: null,
      error: errMessage,
      delivery
    };
  }

  if (!cfg.hasValidApiKey) {
    const errMessage =
      'RESEND_API_KEY is missing or uses a placeholder value while EMAIL_PROVIDER=resend.';
    logResendFailure({
      statusCode: 'config_error',
      from: sender,
      recipient,
      type: cleanType,
      apiKey: cfg.apiKey,
      error: errMessage
    });
    safeRecordDelivery({
      provider: 'resend',
      recipientEmail: recipient,
      type: cleanType,
      subject: cleanSubject,
      bookingId,
      status: 'failed',
      attempts: 1,
      errorMessage: errMessage
    });
    logNonSensitiveEmailSummary('[EMAIL-FAILED]', {
      to: recipient,
      type: cleanType,
      subject: cleanSubject,
      bookingId,
      status: 'failed',
      error: errMessage
    });
    throw new AppError(502, 'EMAIL_DELIVERY_FAILED', errMessage);
  }

  if (!sender || isExampleDomainAddress(sender)) {
    const errMessage = !sender
      ? 'EMAIL_FROM is not configured while EMAIL_PROVIDER=resend. Set EMAIL_FROM in environment variables (e.g. "Thames & Mayfair Cleaning <onboarding@resend.dev>" or your verified custom domain).'
      : `EMAIL_FROM ("${sender}") uses a placeholder @example.com domain while EMAIL_PROVIDER=resend. Set EMAIL_FROM to a verified Resend sender address.`;
    logResendFailure({
      statusCode: 'config_error',
      from: sender,
      recipient,
      type: cleanType,
      apiKey: cfg.apiKey,
      error: errMessage
    });
    safeRecordDelivery({
      provider: 'resend',
      recipientEmail: recipient,
      type: cleanType,
      subject: cleanSubject,
      bookingId,
      status: 'failed',
      attempts: 1,
      errorMessage: errMessage
    });
    logNonSensitiveEmailSummary('[EMAIL-FAILED]', {
      to: recipient,
      type: cleanType,
      subject: cleanSubject,
      bookingId,
      status: 'failed',
      error: errMessage
    });
    throw new AppError(502, 'EMAIL_DELIVERY_FAILED', errMessage);
  }

  const fetchImpl = customFetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('Global fetch is unavailable for Resend email delivery.');
  }

  const totalAttempts = Math.max(1, Number(maxAttempts) || DEFAULT_MAX_ATTEMPTS);
  let lastErrorMessage = 'Unknown email delivery error';
  let lastStatusCode = null;
  let lastResponseBody = null;
  let attemptsUsed = 0;

  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    attemptsUsed = attempt;
    try {
      const requestPayload = {
        from: sender,
        to: [recipient],
        subject: cleanSubject,
        html: htmlBody,
        text: textBody,
        ...(replyAddress && !isExampleDomainAddress(replyAddress)
          ? { reply_to: replyAddress }
          : {})
      };

      const response = await fetchImpl(RESEND_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestPayload)
      });

      if (response.ok) {
        let data = {};
        try {
          data = await response.json();
        } catch {
          data = {};
        }

        const delivery = safeRecordDelivery({
          provider: 'resend',
          providerMessageId: data?.id ?? null,
          recipientEmail: recipient,
          type: cleanType,
          subject: cleanSubject,
          bookingId,
          status: 'sent',
          attempts: attemptsUsed,
          errorMessage: null
        });

        captureForTestIfEnabled({
          to: recipient,
          from: sender,
          type: cleanType,
          subject: cleanSubject,
          html: htmlBody,
          text: textBody,
          bookingId,
          status: 'sent',
          providerMessageId: data?.id ?? null
        });

        logNonSensitiveEmailSummary('[EMAIL-SENT]', {
          to: recipient,
          type: cleanType,
          subject: cleanSubject,
          bookingId,
          status: 'sent',
          providerMessageId: data?.id ?? null,
          from: sender
        });

        return {
          ok: true,
          provider: 'resend',
          status: 'sent',
          messageId: data?.id ?? null,
          attempts: attemptsUsed,
          delivery
        };
      }

      let errorBody = '';
      try {
        errorBody = await response.text();
      } catch {
        errorBody = '';
      }

      lastStatusCode = response.status;
      lastResponseBody = errorBody;
      lastErrorMessage = `Resend HTTP ${response.status}${errorBody ? `: ${errorBody.slice(0, MAX_LOGGED_BODY_CHARS)}` : ''}`;

      logResendFailure({
        statusCode: response.status,
        statusText: response.statusText || null,
        responseBody: errorBody,
        attempt,
        totalAttempts,
        from: sender,
        recipient,
        type: cleanType,
        apiKey: cfg.apiKey,
        error: lastErrorMessage
      });

      if (!isRetryableStatus(response.status) || attempt >= totalAttempts) {
        break;
      }
    } catch (err) {
      lastStatusCode = 'network_error';
      lastResponseBody = null;
      lastErrorMessage = err?.message || 'Resend network request failed';

      logResendFailure({
        statusCode: 'network_error',
        responseBody: null,
        attempt,
        totalAttempts,
        from: sender,
        recipient,
        type: cleanType,
        apiKey: cfg.apiKey,
        error: lastErrorMessage
      });

      if (attempt >= totalAttempts) {
        break;
      }
    }

    await sleep(getRetryDelayMs(attempt, cfg.currentNodeEnv));
  }

  const delivery = safeRecordDelivery({
    provider: 'resend',
    providerMessageId: null,
    recipientEmail: recipient,
    type: cleanType,
    subject: cleanSubject,
    bookingId,
    status: 'failed',
    attempts: attemptsUsed,
    errorMessage: lastErrorMessage
  });

  logNonSensitiveEmailSummary('[EMAIL-FAILED]', {
    to: recipient,
    type: cleanType,
    subject: cleanSubject,
    bookingId,
    status: 'failed',
    from: sender,
    error: lastErrorMessage
  });

  return {
    ok: false,
    provider: 'resend',
    status: 'failed',
    statusCode: lastStatusCode,
    responseBody: lastResponseBody,
    attempts: attemptsUsed,
    error: lastErrorMessage,
    delivery
  };
}

export async function sendPasswordResetEmail({
  to,
  fullName = null,
  otp = null,
  resetToken = null,
  expiresMinutes = 10
}) {
  const cleanName = fullName ? String(fullName).trim() : 'Valued Client';
  const code = String(otp ?? resetToken ?? '').trim();

  const subject = 'Your Thames & Mayfair Cleaning password reset code';
  const text =
    `Hello ${cleanName},\n\n` +
    `We received a request to reset your Thames & Mayfair Cleaning password.\n` +
    `Your 6-digit password reset code is: ${code}\n` +
    `This code expires in ${expiresMinutes} minutes.\n\n` +
    `If you did not request this change, you can safely ignore this email.`;
  const html =
    `<p>Hello ${escapeHtml(cleanName)},</p>` +
    `<p>We received a request to reset your Thames &amp; Mayfair Cleaning password.</p>` +
    `<p>Your 6-digit password reset code is: <strong style="font-size:1.25rem;letter-spacing:0.15em;">${escapeHtml(code)}</strong></p>` +
    `<p>This code expires in ${Number(expiresMinutes)} minutes.</p>` +
    `<p>If you did not request this change, you can safely ignore this email.</p>`;

  return sendTransactionalEmail({
    to,
    type: 'password_reset',
    subject,
    text,
    html
  });
}

export async function sendVerificationOtpEmail({
  to,
  fullName = null,
  otp,
  expiresMinutes = 10
}) {
  const cleanName = fullName ? String(fullName).trim() : 'Valued Client';
  const subject = 'Verify your Thames & Mayfair Cleaning email';
  const text =
    `Hello ${cleanName},\n\n` +
    `Your 6-digit email verification code is: ${otp}\n` +
    `This code expires in ${expiresMinutes} minutes.\n\n` +
    `If you did not request this verification code, please ignore this email.`;
  const html =
    `<p>Hello ${escapeHtml(cleanName)},</p>` +
    `<p>Your 6-digit email verification code is: <strong style="font-size:1.25rem;letter-spacing:0.15em;">${escapeHtml(otp)}</strong></p>` +
    `<p>This code expires in ${Number(expiresMinutes)} minutes.</p>` +
    `<p>If you did not request this verification code, please ignore this email.</p>`;

  return sendTransactionalEmail({
    to,
    type: 'email_verify',
    subject,
    text,
    html
  });
}

export async function sendGuestClaimOtpEmail({
  to,
  fullName = null,
  referenceCode,
  otp,
  expiresMinutes = 15
}) {
  const cleanName = fullName ? String(fullName).trim() : 'Valued Client';
  const cleanRef = String(referenceCode || '').trim().toUpperCase();
  const subject = `Verification code to claim booking ${cleanRef}`;
  const text =
    `Hello ${cleanName},\n\n` +
    `Use verification code ${otp} to claim guest booking ${cleanRef} into your account.\n` +
    `This code expires in ${expiresMinutes} minutes.\n\n` +
    `If you did not initiate this request, you can ignore this email.`;
  const html =
    `<p>Hello ${escapeHtml(cleanName)},</p>` +
    `<p>Use verification code <strong>${escapeHtml(otp)}</strong> to claim guest booking <strong>${escapeHtml(cleanRef)}</strong> into your account.</p>` +
    `<p>This code expires in ${Number(expiresMinutes)} minutes.</p>` +
    `<p>If you did not initiate this request, you can ignore this email.</p>`;

  return sendTransactionalEmail({
    to,
    type: 'guest_claim_otp',
    subject,
    text,
    html
  });
}
