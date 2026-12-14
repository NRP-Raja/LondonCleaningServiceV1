import crypto from 'node:crypto';
import Stripe from 'stripe';
import { withTransaction } from '../../config/db.js';
import {
  env,
  isDeployedEnv,
  isPlaceholderSecret,
  validatePaymentConfig
} from '../../config/env.js';
import { AppError } from '../../middleware/validate.js';
import * as bookingRepository from '../bookings/bookingRepository.js';
import * as paymentRepository from './paymentRepository.js';
import * as idempotencyRepository from './idempotencyRepository.js';
import * as auditRepository from '../audit/auditRepository.js';
import * as notificationService from '../notifications/notificationService.js';

const DECLINED_CARD_NUMBERS = new Set(['4000000000000002']);

function detectCardBrand(digits) {
  if (digits.startsWith('4')) return 'Visa';
  if (digits.startsWith('5') || digits.startsWith('2')) return 'Mastercard';
  if (digits.startsWith('3')) return 'Amex';
  return 'Card';
}

function assertSimulatedAllowed() {
  const currentNodeEnv = process.env.NODE_ENV || 'development';
  if (isDeployedEnv(currentNodeEnv)) {
    throw new AppError(
      500,
      'PAYMENT_CONFIG_ERROR',
      'SimulatedStripeProvider is forbidden in deployed environments (staging/production).'
    );
  }
}

export class PaymentProvider {
  createPaymentIntent(_payload) {
    throw new Error('createPaymentIntent() must be implemented by provider');
  }

  createCheckoutSession(_payload) {
    throw new Error('createCheckoutSession() must be implemented by provider');
  }

  refundPayment(_payload) {
    throw new Error('refundPayment() must be implemented by provider');
  }

  retrievePaymentIntent(_providerPaymentId) {
    throw new Error('retrievePaymentIntent() must be implemented by provider');
  }

  retrieveCheckoutSession(_sessionId) {
    throw new Error('retrieveCheckoutSession() must be implemented by provider');
  }

  constructWebhookEvent(_rawBody, _signature, _webhookSecret) {
    throw new Error('constructWebhookEvent() must be implemented by provider');
  }
}

export class SimulatedStripeProvider extends PaymentProvider {
  constructor() {
    super();
    assertSimulatedAllowed();
    this.mode = 'simulated';
  }

  createPaymentIntent({
    amountPence,
    currency = 'GBP',
    cardNumber,
    expiryMonth,
    expiryYear,
    cvc
  }) {
    assertSimulatedAllowed();

    const amount = Number(amountPence);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new AppError(
        400,
        'INVALID_AMOUNT',
        'Payment amount must be greater than zero.'
      );
    }

    const digits = String(cardNumber || '').replace(/\D/g, '');
    if (DECLINED_CARD_NUMBERS.has(digits)) {
      throw new AppError(
        402,
        'CARD_DECLINED',
        'Your card was declined. Please verify your card details or try another card.'
      );
    }

    if (digits.length < 13 || digits.length > 19) {
      throw new AppError(
        400,
        'INVALID_CARD',
        'Please enter a valid 13 to 19 digit card number.'
      );
    }

    if (expiryMonth !== undefined && expiryYear !== undefined) {
      const month = Number(expiryMonth);
      let year = Number(expiryYear);
      if (year < 100) year += 2000;
      const now = new Date();
      const currentYear = now.getUTCFullYear();
      const currentMonth = now.getUTCMonth() + 1;
      if (
        !Number.isInteger(month) ||
        month < 1 ||
        month > 12 ||
        !Number.isInteger(year) ||
        year < currentYear ||
        (year === currentYear && month < currentMonth)
      ) {
        throw new AppError(
          400,
          'EXPIRED_CARD',
          'Card expiry date is invalid or expired.'
        );
      }
    }

    if (cvc !== undefined && !/^\d{3,4}$/.test(String(cvc).trim())) {
      throw new AppError(
        400,
        'INVALID_CVC',
        'Please enter a valid 3 or 4 digit CVC.'
      );
    }

    const providerPaymentId = `sim_pi_${crypto.randomBytes(10).toString('hex')}`;
    return {
      provider: 'simulated_stripe',
      providerPaymentId,
      amountPence: Math.round(amount),
      currency,
      status: 'succeeded',
      cardBrand: detectCardBrand(digits),
      cardLast4: digits.slice(-4)
    };
  }

  refundPayment({ payment, amountPence, reason = 'Booking cancellation' }) {
    assertSimulatedAllowed();

    if (!payment) {
      throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment record not found.');
    }
    if (!['succeeded', 'partially_refunded'].includes(payment.status)) {
      throw new AppError(
        400,
        'PAYMENT_NOT_REFUNDABLE',
        `Payment in status "${payment.status}" cannot be refunded.`
      );
    }

    const alreadyRefunded = Number(payment.refunded_amount_pence || 0);
    const remaining = Number(payment.amount_pence) - alreadyRefunded;
    const requested =
      amountPence !== undefined ? Math.round(Number(amountPence)) : remaining;

    if (!Number.isFinite(requested) || requested <= 0 || requested > remaining) {
      throw new AppError(
        400,
        'INVALID_REFUND_AMOUNT',
        `Refund amount must be between 1 and ${remaining} pence.`
      );
    }

    const refundedAmountPence = alreadyRefunded + requested;
    const status =
      refundedAmountPence >= Number(payment.amount_pence)
        ? 'refunded'
        : 'partially_refunded';

    return {
      providerRefundId: `sim_re_${crypto.randomBytes(10).toString('hex')}`,
      refundIncrementPence: requested,
      refundedAmountPence,
      status,
      refundReason: reason,
      refundedAt: new Date().toISOString()
    };
  }
}

export class StripePaymentProvider extends PaymentProvider {
  constructor(secretKey, options = {}) {
    super();
    const cleanKey = String(secretKey || '').trim();
    if (!cleanKey || isPlaceholderSecret(cleanKey)) {
      throw new AppError(
        500,
        'PAYMENT_CONFIG_ERROR',
        'A valid non-placeholder STRIPE_SECRET_KEY is required for StripePaymentProvider.'
      );
    }
    this.mode = 'stripe';
    this.secretKey = cleanKey;
    this.stripe = options.stripeClient || new Stripe(cleanKey);
  }

  createPaymentIntent() {
    throw new AppError(
      400,
      'CHECKOUT_SESSION_REQUIRED',
      'Direct card charges are disabled in Stripe Checkout mode. Use createCheckoutSession().'
    );
  }

  async createCheckoutSession({
    booking,
    amountPence,
    currency = 'gbp',
    customerEmail,
    successUrl,
    cancelUrl,
    idempotencyKey
  }) {
    const amount = Math.round(Number(amountPence));
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new AppError(
        400,
        'INVALID_AMOUNT',
        'Payment amount must be greater than zero.'
      );
    }
    if (!successUrl || !cancelUrl) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'Stripe Checkout requires both successUrl and cancelUrl.'
      );
    }

    const serviceLabel = booking?.service_name
      ? `${booking.service_name} (${booking.reference_code})`
      : `Thames & Mayfair Cleaning (${booking?.reference_code || 'Booking'})`;
    const slotDescription =
      booking?.scheduled_date && booking?.scheduled_time
        ? `Scheduled for ${booking.scheduled_date} at ${booking.scheduled_time}${booking.postcode ? ` (${booking.postcode})` : ''}`
        : undefined;

    const sessionParams = {
      mode: 'payment',
      line_items: [
        {
          price_data: {
            currency: String(currency || 'gbp').trim().toLowerCase(),
            unit_amount: amount,
            product_data: {
              name: serviceLabel,
              ...(slotDescription ? { description: slotDescription } : {})
            }
          },
          quantity: 1
        }
      ],
      ...(customerEmail ? { customer_email: String(customerEmail).trim() } : {}),
      ...(booking?.reference_code
        ? { client_reference_id: String(booking.reference_code) }
        : {}),
      metadata: {
        booking_id: String(booking?.id ?? ''),
        reference_code: String(booking?.reference_code ?? '')
      },
      payment_intent_data: {
        metadata: {
          booking_id: String(booking?.id ?? ''),
          reference_code: String(booking?.reference_code ?? '')
        }
      },
      success_url: successUrl,
      cancel_url: cancelUrl
    };

    try {
      const requestOpts = idempotencyKey
        ? { idempotencyKey: String(idempotencyKey).slice(0, 255) }
        : undefined;
      const session = await this.stripe.checkout.sessions.create(
        sessionParams,
        requestOpts
      );
      const paymentIntentId =
        typeof session.payment_intent === 'string'
          ? session.payment_intent
          : session.payment_intent?.id ?? null;

      return {
        provider: 'stripe',
        checkoutSessionId: session.id,
        checkoutUrl: session.url,
        paymentIntentId,
        paymentIntentStatus: session.payment_status || 'unpaid',
        amountPence: session.amount_total ?? amount,
        currency: String(session.currency || currency || 'gbp').toUpperCase()
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err?.type === 'StripeCardError') {
        throw new AppError(
          402,
          'CARD_DECLINED',
          err.message || 'Your card was declined.'
        );
      }
      throw new AppError(
        502,
        'STRIPE_CHECKOUT_ERROR',
        'Unable to create Stripe Checkout session. Please try again.'
      );
    }
  }

  async refundPayment({
    payment,
    amountPence,
    reason = 'Booking cancellation',
    idempotencyKey
  }) {
    if (!payment) {
      throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment record not found.');
    }
    if (!['succeeded', 'partially_refunded'].includes(payment.status)) {
      throw new AppError(
        400,
        'PAYMENT_NOT_REFUNDABLE',
        `Payment in status "${payment.status}" cannot be refunded.`
      );
    }
    if (
      !payment.provider_payment_id ||
      String(payment.provider_payment_id).startsWith('stripe_pending_')
    ) {
      throw new AppError(
        400,
        'PAYMENT_NOT_REFUNDABLE',
        'Payment does not have a settled Stripe PaymentIntent or Charge ID.'
      );
    }

    const alreadyRefunded = Number(payment.refunded_amount_pence || 0);
    const remaining = Number(payment.amount_pence) - alreadyRefunded;
    const requested =
      amountPence !== undefined ? Math.round(Number(amountPence)) : remaining;

    if (!Number.isFinite(requested) || requested <= 0 || requested > remaining) {
      throw new AppError(
        400,
        'INVALID_REFUND_AMOUNT',
        `Refund amount must be between 1 and ${remaining} pence.`
      );
    }

    const providerId = String(payment.provider_payment_id).trim();
    const stripeReason = ['duplicate', 'fraudulent', 'requested_by_customer'].includes(
      String(reason || '').trim().toLowerCase()
    )
      ? String(reason).trim().toLowerCase()
      : 'requested_by_customer';

    const refundParams = {
      ...(providerId.startsWith('ch_')
        ? { charge: providerId }
        : { payment_intent: providerId }),
      amount: requested,
      reason: stripeReason,
      metadata: {
        booking_id: String(payment.booking_id ?? ''),
        payment_id: String(payment.id ?? ''),
        reason: String(reason || '').slice(0, 450)
      }
    };

    try {
      const requestOpts = idempotencyKey
        ? { idempotencyKey: String(idempotencyKey).slice(0, 255) }
        : undefined;
      const refund = await this.stripe.refunds.create(refundParams, requestOpts);
      const refundedAmountPence = alreadyRefunded + requested;
      const status =
        refundedAmountPence >= Number(payment.amount_pence)
          ? 'refunded'
          : 'partially_refunded';

      return {
        providerRefundId: refund.id,
        refundIncrementPence: requested,
        refundedAmountPence,
        status,
        refundReason: reason,
        refundedAt: new Date().toISOString()
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(
        502,
        'STRIPE_REFUND_ERROR',
        'Unable to process refund with Stripe. Please try again or reconcile.'
      );
    }
  }

  async retrievePaymentIntent(providerPaymentId) {
    if (!providerPaymentId) {
      throw new AppError(400, 'VALIDATION_ERROR', 'providerPaymentId is required.');
    }
    try {
      return await this.stripe.paymentIntents.retrieve(String(providerPaymentId).trim());
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(
        502,
        'STRIPE_API_ERROR',
        'Unable to retrieve Stripe PaymentIntent.'
      );
    }
  }

  async retrieveCheckoutSession(sessionId) {
    if (!sessionId) {
      throw new AppError(400, 'VALIDATION_ERROR', 'sessionId is required.');
    }
    try {
      return await this.stripe.checkout.sessions.retrieve(String(sessionId).trim(), {
        expand: ['payment_intent']
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(
        502,
        'STRIPE_API_ERROR',
        'Unable to retrieve Stripe Checkout session.'
      );
    }
  }

  constructWebhookEvent(rawBody, signature, webhookSecret) {
    const cleanSignature = String(signature || '').trim();
    const cleanSecret = String(webhookSecret || '').trim();
    if (!cleanSignature || !cleanSecret) {
      throw new AppError(
        400,
        'INVALID_WEBHOOK_SIGNATURE',
        'Missing Stripe webhook signature or webhook secret.'
      );
    }
    try {
      return this.stripe.webhooks.constructEvent(rawBody, cleanSignature, cleanSecret);
    } catch {
      throw new AppError(
        400,
        'INVALID_WEBHOOK_SIGNATURE',
        'Invalid Stripe webhook signature.'
      );
    }
  }
}

let testProviderOverride = null;
let cachedSimulatedProvider = null;
let cachedStripeProvider = null;
let cachedStripeKey = '';

function getSimulatedProvider() {
  assertSimulatedAllowed();
  if (!cachedSimulatedProvider) {
    cachedSimulatedProvider = new SimulatedStripeProvider();
  }
  return cachedSimulatedProvider;
}

function getStripeProvider(secretKey) {
  if (!cachedStripeProvider || cachedStripeKey !== secretKey) {
    cachedStripeProvider = new StripePaymentProvider(secretKey);
    cachedStripeKey = secretKey;
  }
  return cachedStripeProvider;
}

export function setPaymentProviderForTest(provider) {
  testProviderOverride = provider || null;
}

export function getPaymentMode() {
  if (testProviderOverride) {
    if (
      testProviderOverride instanceof SimulatedStripeProvider ||
      testProviderOverride.mode === 'simulated'
    ) {
      assertSimulatedAllowed();
      return 'simulated';
    }
    return 'stripe';
  }

  const currentNodeEnv =
    String(process.env.NODE_ENV || env.nodeEnv || 'development').trim() ||
    'development';
  const cfg = validatePaymentConfig(process.env, currentNodeEnv);
  return cfg.paymentProvider;
}

export function getPaymentProvider() {
  if (testProviderOverride) {
    if (testProviderOverride instanceof SimulatedStripeProvider) {
      assertSimulatedAllowed();
    }
    return testProviderOverride;
  }

  const currentNodeEnv =
    String(process.env.NODE_ENV || env.nodeEnv || 'development').trim() ||
    'development';
  const cfg = validatePaymentConfig(process.env, currentNodeEnv);

  if (cfg.paymentProvider === 'simulated') {
    return getSimulatedProvider();
  }

  return getStripeProvider(cfg.stripeSecretKey);
}

export const paymentProvider = new Proxy(
  {},
  {
    get(_target, prop) {
      const provider = getPaymentProvider();
      const val = provider[prop];
      return typeof val === 'function' ? val.bind(provider) : val;
    }
  }
);

export function createPaymentIntent(payload) {
  return getPaymentProvider().createPaymentIntent(payload);
}

export function createCheckoutSession(payload) {
  return getPaymentProvider().createCheckoutSession(payload);
}

export function refundPayment(payload) {
  return getPaymentProvider().refundPayment(payload);
}

export function retrievePaymentIntent(providerPaymentId) {
  return getPaymentProvider().retrievePaymentIntent(providerPaymentId);
}

export function retrieveCheckoutSession(sessionId) {
  return getPaymentProvider().retrieveCheckoutSession(sessionId);
}

export function constructWebhookEvent(rawBody, signature, webhookSecret) {
  if (
    testProviderOverride &&
    typeof testProviderOverride.constructWebhookEvent === 'function'
  ) {
    return testProviderOverride.constructWebhookEvent(
      rawBody,
      signature,
      webhookSecret
    );
  }

  const cleanSignature = String(signature || '').trim();
  const cleanSecret = String(webhookSecret || '').trim();
  if (!cleanSignature || !cleanSecret) {
    throw new AppError(
      400,
      'INVALID_WEBHOOK_SIGNATURE',
      'Missing Stripe webhook signature or webhook secret.'
    );
  }

  try {
    return Stripe.webhooks.constructEvent(rawBody, cleanSignature, cleanSecret);
  } catch {
    throw new AppError(
      400,
      'INVALID_WEBHOOK_SIGNATURE',
      'Invalid Stripe webhook signature.'
    );
  }
}

function parseOptionalExpectedVersion(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1) {
    throw new AppError(
      400,
      'INVALID_VERSION',
      'expected_version must be a positive integer.'
    );
  }
  return num;
}

function buildSafeBookingSnapshot(booking) {
  if (!booking) return null;
  return {
    id: booking.id,
    reference_code: booking.reference_code,
    status: booking.status,
    version: Number(booking.version ?? 1),
    cleaner_id: booking.cleaner_id ?? null,
    cleaner_acknowledged: Boolean(booking.cleaner_acknowledged),
    acknowledged_at: booking.acknowledged_at ?? null,
    on_the_way_at: booking.on_the_way_at ?? null,
    started_at: booking.started_at ?? null,
    completed_at: booking.completed_at ?? null,
    scheduled_date: booking.scheduled_date,
    scheduled_time: booking.scheduled_time,
    original_scheduled_date:
      booking.original_scheduled_date ?? booking.scheduled_date,
    original_scheduled_time:
      booking.original_scheduled_time ?? booking.scheduled_time,
    reschedule_count: Number(booking.reschedule_count ?? 0),
    cancellation_reason: booking.cancellation_reason ?? null
  };
}

function buildSafePaymentSnapshot(payment) {
  if (!payment) return null;
  return {
    id: payment.id,
    booking_id: payment.booking_id,
    status: payment.status,
    amount_pence: Number(payment.amount_pence ?? 0),
    refunded_amount_pence: Number(payment.refunded_amount_pence ?? 0),
    version: Number(payment.version ?? 1)
  };
}

function commitManualRefundInTx({
  payment,
  booking,
  refundResult,
  actorUser,
  idempotencyKey,
  idempotencyScope,
  requestHash,
  expectedPaymentVersion,
  expectedRefundedAmountPence
}) {
  const beforePayment = buildSafePaymentSnapshot(payment);
  const existingRefund = paymentRepository.findRefundByProviderRefundId(
    refundResult.providerRefundId
  );

  const savedPayment = paymentRepository.updatePayment(
    payment.id,
    {
      status: refundResult.status,
      refunded_amount_pence: refundResult.refundedAmountPence,
      refund_reason: refundResult.refundReason,
      refunded_at: refundResult.refundedAt
    },
    {
      expectedVersion: expectedPaymentVersion ?? payment.version,
      expectedRefundedAmountPence:
        expectedRefundedAmountPence ?? payment.refunded_amount_pence ?? 0
    }
  );

  const refundRecord =
    existingRefund ||
    paymentRepository.createRefundRecord({
      paymentId: payment.id,
      bookingId: payment.booking_id,
      providerRefundId: refundResult.providerRefundId,
      amountPence: refundResult.refundIncrementPence,
      currency: payment.currency || 'GBP',
      reason: refundResult.refundReason,
      actorUserId: actorUser?.id ?? null,
      actorRole: actorUser?.role ?? 'manager',
      idempotencyKey
    });

  if (booking) {
    bookingRepository.addBookingEvent({
      bookingId: booking.id,
      actorUserId: actorUser?.id ?? null,
      actorRole: actorUser?.role ?? 'manager',
      eventType: 'refund_issued',
      fromStatus: booking.status,
      toStatus: booking.status,
      metadata: {
        payment_id: payment.id,
        refund_id: refundRecord.id,
        provider_refund_id: refundResult.providerRefundId,
        refund_increment_pence: refundResult.refundIncrementPence,
        total_refunded_pence: refundResult.refundedAmountPence,
        reason: refundResult.refundReason
      }
    });
  }

  auditRepository.recordAuditLog({
    actorUserId: actorUser?.id ?? null,
    actorRole: actorUser?.role ?? 'manager',
    action: 'payment.refund',
    targetType: 'payment',
    targetId: payment.id,
    beforeState: beforePayment,
    afterState: buildSafePaymentSnapshot(savedPayment),
    reason: refundResult.refundReason,
    metadata: {
      booking_id: payment.booking_id,
      reference_code: booking?.reference_code ?? null,
      refund_id: refundRecord.id,
      provider_refund_id: refundResult.providerRefundId,
      refund_increment_pence: refundResult.refundIncrementPence,
      total_refunded_pence: refundResult.refundedAmountPence
    }
  });

  const responseBody = {
    payment: savedPayment,
    refund: {
      ...refundResult,
      refundId: refundRecord.id
    }
  };

  if (idempotencyKey) {
    idempotencyRepository.saveIdempotencyRecord({
      scope: idempotencyScope,
      key: idempotencyKey,
      requestHash,
      statusCode: 200,
      responseBody
    });
  }

  return {
    completed: true,
    replayed: false,
    statusCode: 200,
    responseBody,
    booking,
    updatedPayment: savedPayment,
    refundResult
  };
}

export async function issueManualRefund({
  paymentId,
  actorUser,
  amountPence = undefined,
  reason = 'Manager manual refund',
  expectedVersion = undefined,
  idempotencyKey = null
}) {
  const parsedPaymentId = Number(paymentId);
  const normalizedKey = idempotencyRepository.normalizeIdempotencyKey(idempotencyKey);
  const parsedExpectedVersion = parseOptionalExpectedVersion(expectedVersion);
  const cleanReason = reason ? String(reason).trim() : 'Manager manual refund';
  const idempotencyScope = `payment:refund:${parsedPaymentId}`;

  const requestHash = normalizedKey
    ? idempotencyRepository.computeRequestHash({
        paymentId: parsedPaymentId,
        amountPence: amountPence ?? null,
        reason: cleanReason,
        expectedVersion: parsedExpectedVersion ?? null
      })
    : null;

  const tx1Result = withTransaction(() => {
    const payment = paymentRepository.findPaymentById(parsedPaymentId);
    if (!payment) {
      throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment record not found.');
    }

    if (normalizedKey) {
      const existingRecord = idempotencyRepository.findValidIdempotencyRecord(
        idempotencyScope,
        normalizedKey
      );
      if (existingRecord) {
        if (existingRecord.request_hash !== requestHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
            'This Idempotency-Key was already used with a different refund payload.'
          );
        }
        return {
          completed: true,
          replayed: true,
          statusCode: existingRecord.status_code,
          responseBody: existingRecord.response_body
        };
      }
    }

    if (
      parsedExpectedVersion !== undefined &&
      Number(payment.version) !== parsedExpectedVersion
    ) {
      throw new AppError(
        409,
        'CONCURRENT_MODIFICATION',
        'Payment was modified concurrently. Please refresh and retry.'
      );
    }

    if (!['succeeded', 'partially_refunded'].includes(payment.status)) {
      throw new AppError(
        400,
        'PAYMENT_NOT_REFUNDABLE',
        `Payment in status "${payment.status}" cannot be refunded.`
      );
    }

    const alreadyRefunded = Number(payment.refunded_amount_pence || 0);
    const remaining = Number(payment.amount_pence) - alreadyRefunded;
    const requested =
      amountPence !== undefined ? Math.round(Number(amountPence)) : remaining;

    if (!Number.isFinite(requested) || requested <= 0 || requested > remaining) {
      throw new AppError(
        400,
        'INVALID_REFUND_AMOUNT',
        `Refund amount must be between 1 and ${remaining} pence.`
      );
    }

    const booking = bookingRepository.findBookingById(payment.booking_id);

    if (payment.provider === 'stripe') {
      return {
        completed: false,
        replayed: false,
        payment,
        booking,
        requestedAmountPence: requested
      };
    }

    const refundResult = refundPayment({
      payment,
      amountPence: requested,
      reason: cleanReason
    });

    return commitManualRefundInTx({
      payment,
      booking,
      refundResult,
      actorUser,
      idempotencyKey: normalizedKey,
      idempotencyScope,
      requestHash,
      expectedPaymentVersion: payment.version,
      expectedRefundedAmountPence: alreadyRefunded
    });
  });

  if (tx1Result.replayed) {
    return {
      replayed: true,
      statusCode: tx1Result.statusCode,
      responseBody: tx1Result.responseBody
    };
  }

  let finalResult = tx1Result;
  if (!tx1Result.completed) {
    const refundResult = await refundPayment({
      payment: tx1Result.payment,
      amountPence: tx1Result.requestedAmountPence,
      reason: cleanReason,
      idempotencyKey: normalizedKey
        ? `manual_refund_${parsedPaymentId}_${normalizedKey}`
        : `manual_refund_${parsedPaymentId}_v${tx1Result.payment.version}_${tx1Result.requestedAmountPence}`
    });

    finalResult = withTransaction(() => {
      const freshPayment = paymentRepository.findPaymentById(parsedPaymentId);
      if (!freshPayment) {
        throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment record not found.');
      }
      const freshBooking = bookingRepository.findBookingById(freshPayment.booking_id);
      return commitManualRefundInTx({
        payment: freshPayment,
        booking: freshBooking,
        refundResult,
        actorUser,
        idempotencyKey: normalizedKey,
        idempotencyScope,
        requestHash,
        expectedPaymentVersion: tx1Result.payment.version,
        expectedRefundedAmountPence: tx1Result.payment.refunded_amount_pence ?? 0
      });
    });
  }

  if (finalResult.booking) {
    notificationService.notifyRefundProcessed(
      finalResult.booking,
      finalResult.updatedPayment,
      finalResult.refundResult.refundIncrementPence
    );
  }

  return {
    replayed: false,
    statusCode: finalResult.statusCode,
    responseBody: finalResult.responseBody
  };
}

export function settleStripePaymentInTx({
  payment,
  booking,
  providerPaymentId = null,
  checkoutSessionId = null,
  paymentIntentStatus = 'succeeded',
  eventType = null,
  providerEventId = null,
  actorUser = null,
  action = 'payment.webhook_confirmed',
  markReconciled = false
}) {
  if (!payment) {
    return { updatedPayment: null, updatedBooking: booking ?? null, shouldNotify: false };
  }

  const nowIso = new Date().toISOString();
  const beforePayment = buildSafePaymentSnapshot(payment);
  const beforeBooking = buildSafeBookingSnapshot(booking);
  let updatedPayment = payment;
  let updatedBooking = booking;
  let shouldNotify = false;

  const canSettlePayment =
    payment.status === 'pending' ||
    (payment.status === 'failed' && booking?.status === 'pending');

  if (canSettlePayment) {
    const nextProviderPaymentId =
      providerPaymentId || payment.provider_payment_id;
    const nextSessionId =
      checkoutSessionId || payment.provider_checkout_session_id || null;

    updatedPayment = paymentRepository.updatePayment(
      payment.id,
      {
        status: 'succeeded',
        provider_payment_id: nextProviderPaymentId,
        provider_checkout_session_id: nextSessionId,
        payment_intent_status: paymentIntentStatus || 'succeeded',
        settled_at: payment.settled_at || nowIso,
        ...(markReconciled ? { reconciled_at: nowIso } : {})
      },
      { expectedVersion: payment.version }
    );
  } else if (payment.status === 'succeeded') {
    const patch = {};
    if (
      providerPaymentId &&
      String(payment.provider_payment_id || '').startsWith('stripe_pending_')
    ) {
      patch.provider_payment_id = providerPaymentId;
    }
    if (checkoutSessionId && !payment.provider_checkout_session_id) {
      patch.provider_checkout_session_id = checkoutSessionId;
    }
    if (!payment.settled_at) {
      patch.settled_at = nowIso;
    }
    if (markReconciled && !payment.reconciled_at) {
      patch.reconciled_at = nowIso;
    }
    if (Object.keys(patch).length > 0) {
      updatedPayment = paymentRepository.updatePayment(payment.id, patch, {
        expectedVersion: payment.version
      });
    }
  }

  if (booking && booking.status === 'pending') {
    updatedBooking = bookingRepository.updateBooking(
      booking.id,
      { status: 'confirmed' },
      { expectedVersion: booking.version, expectedStatus: 'pending' }
    );

    bookingRepository.addBookingEvent({
      bookingId: booking.id,
      actorUserId: actorUser?.id ?? null,
      actorRole: actorUser?.role ?? 'system',
      eventType: 'payment_confirmed',
      fromStatus: 'pending',
      toStatus: 'confirmed',
      metadata: {
        provider: 'stripe',
        provider_payment_id: updatedPayment.provider_payment_id,
        provider_checkout_session_id:
          updatedPayment.provider_checkout_session_id ?? null,
        amount_pence: updatedPayment.amount_pence,
        ...(providerEventId ? { provider_event_id: providerEventId } : {})
      }
    });

    auditRepository.recordAuditLog({
      actorUserId: actorUser?.id ?? null,
      actorRole: actorUser?.role ?? 'system',
      action,
      targetType: 'payment',
      targetId: updatedPayment.id,
      beforeState: {
        booking: beforeBooking,
        payment: beforePayment
      },
      afterState: {
        booking: buildSafeBookingSnapshot(updatedBooking),
        payment: buildSafePaymentSnapshot(updatedPayment)
      },
      metadata: {
        booking_id: booking.id,
        reference_code: booking.reference_code,
        ...(eventType ? { event_type: eventType } : {}),
        ...(providerEventId ? { provider_event_id: providerEventId } : {})
      }
    });

    shouldNotify = true;
  }

  return { updatedPayment, updatedBooking, shouldNotify };
}

export function failStripePaymentInTx({
  payment,
  booking,
  providerPaymentId = null,
  paymentIntentStatus = 'failed',
  failureCode = null,
  failureMessage = null,
  eventType = null,
  providerEventId = null,
  actorUser = null,
  action = 'payment.webhook_failed',
  markReconciled = false
}) {
  if (!payment || payment.status !== 'pending') {
    return {
      updatedPayment: payment ?? null,
      updatedBooking: booking ?? null,
      changed: false
    };
  }

  const nowIso = new Date().toISOString();
  const beforePayment = buildSafePaymentSnapshot(payment);

  const updatedPayment = paymentRepository.updatePayment(
    payment.id,
    {
      status: 'failed',
      provider_payment_id: providerPaymentId || payment.provider_payment_id,
      payment_intent_status: paymentIntentStatus || 'failed',
      ...(markReconciled ? { reconciled_at: nowIso } : {})
    },
    { expectedVersion: payment.version }
  );

  if (booking) {
    bookingRepository.addBookingEvent({
      bookingId: booking.id,
      actorUserId: actorUser?.id ?? null,
      actorRole: actorUser?.role ?? 'system',
      eventType: 'payment_failed',
      fromStatus: booking.status,
      toStatus: booking.status,
      metadata: {
        provider: 'stripe',
        provider_payment_id: updatedPayment.provider_payment_id,
        failure_code: failureCode || null,
        failure_message: failureMessage || null,
        ...(providerEventId ? { provider_event_id: providerEventId } : {})
      }
    });
  }

  auditRepository.recordAuditLog({
    actorUserId: actorUser?.id ?? null,
    actorRole: actorUser?.role ?? 'system',
    action,
    targetType: 'payment',
    targetId: updatedPayment.id,
    beforeState: beforePayment,
    afterState: buildSafePaymentSnapshot(updatedPayment),
    metadata: {
      booking_id: booking?.id ?? payment.booking_id,
      reference_code: booking?.reference_code ?? null,
      failure_code: failureCode || null,
      ...(eventType ? { event_type: eventType } : {}),
      ...(providerEventId ? { provider_event_id: providerEventId } : {})
    }
  });

  return {
    updatedPayment,
    updatedBooking: booking ?? null,
    changed: true
  };
}

export function reconcileStripeRefundsInTx({
  payment,
  booking,
  chargeObject = {},
  providerEventId = null,
  actorUser = null
}) {
  if (!payment) {
    return { updatedPayment: null, newRefundCount: 0 };
  }

  const beforePayment = buildSafePaymentSnapshot(payment);
  const stripeRefunds = Array.isArray(chargeObject?.refunds?.data)
    ? chargeObject.refunds.data
    : [];
  let newRefundCount = 0;

  for (const sr of stripeRefunds) {
    if (sr?.status && !['succeeded', 'pending'].includes(sr.status)) {
      continue;
    }
    const refundId = String(sr?.id || '').trim();
    if (!refundId) continue;

    const existing = paymentRepository.findRefundByProviderRefundId(refundId);
    if (!existing) {
      const amount = Math.round(Number(sr.amount || 0));
      if (amount > 0) {
        paymentRepository.createRefundRecord({
          paymentId: payment.id,
          bookingId: payment.booking_id,
          providerRefundId: refundId,
          amountPence: amount,
          currency: String(sr.currency || payment.currency || 'GBP').toUpperCase(),
          reason: sr.metadata?.reason || sr.reason || 'Stripe refund webhook',
          actorUserId: actorUser?.id ?? null,
          actorRole: actorUser?.role ?? 'system'
        });
        newRefundCount += 1;
      }
    }
  }

  if (
    stripeRefunds.length === 0 &&
    Number(chargeObject?.amount_refunded || 0) >
      Number(payment.refunded_amount_pence || 0) &&
    providerEventId
  ) {
    const fallbackRefundId = `stripe_wh_ref_${providerEventId}`;
    const existing = paymentRepository.findRefundByProviderRefundId(fallbackRefundId);
    if (!existing) {
      const delta =
        Math.round(Number(chargeObject.amount_refunded)) -
        Number(payment.refunded_amount_pence || 0);
      if (delta > 0) {
        paymentRepository.createRefundRecord({
          paymentId: payment.id,
          bookingId: payment.booking_id,
          providerRefundId: fallbackRefundId,
          amountPence: delta,
          currency: String(
            chargeObject.currency || payment.currency || 'GBP'
          ).toUpperCase(),
          reason: 'Stripe refund webhook',
          actorUserId: actorUser?.id ?? null,
          actorRole: actorUser?.role ?? 'system'
        });
        newRefundCount += 1;
      }
    }
  }

  const allRefunds = paymentRepository.listRefundsForPayment(payment.id);
  const sumRefunds = allRefunds.reduce(
    (acc, r) => acc + Number(r.amount_pence || 0),
    0
  );
  const reportedRefunded = Number.isFinite(Number(chargeObject?.amount_refunded))
    ? Math.round(Number(chargeObject.amount_refunded))
    : 0;
  const targetRefundedPence = Math.min(
    Number(payment.amount_pence || 0),
    Math.max(sumRefunds, reportedRefunded)
  );

  let nextStatus = payment.status;
  if (targetRefundedPence >= Number(payment.amount_pence || 0) && targetRefundedPence > 0) {
    nextStatus = 'refunded';
  } else if (targetRefundedPence > 0) {
    nextStatus = 'partially_refunded';
  }

  let updatedPayment = payment;
  const amountChanged =
    targetRefundedPence !== Number(payment.refunded_amount_pence || 0);
  const statusChanged = nextStatus !== payment.status;

  if (amountChanged || statusChanged) {
    updatedPayment = paymentRepository.updatePayment(
      payment.id,
      {
        status: nextStatus,
        refunded_amount_pence: targetRefundedPence,
        refund_reason: payment.refund_reason || 'Stripe refund',
        refunded_at: payment.refunded_at || new Date().toISOString()
      },
      { expectedVersion: payment.version }
    );

    if (booking) {
      bookingRepository.addBookingEvent({
        bookingId: booking.id,
        actorUserId: actorUser?.id ?? null,
        actorRole: actorUser?.role ?? 'system',
        eventType: 'refund_reconciled',
        fromStatus: booking.status,
        toStatus: booking.status,
        metadata: {
          payment_id: payment.id,
          refunded_amount_pence: targetRefundedPence,
          new_refunds_inserted: newRefundCount,
          ...(providerEventId ? { provider_event_id: providerEventId } : {})
        }
      });
    }

    auditRepository.recordAuditLog({
      actorUserId: actorUser?.id ?? null,
      actorRole: actorUser?.role ?? 'system',
      action: 'payment.webhook_refunded',
      targetType: 'payment',
      targetId: payment.id,
      beforeState: beforePayment,
      afterState: buildSafePaymentSnapshot(updatedPayment),
      metadata: {
        booking_id: payment.booking_id,
        reference_code: booking?.reference_code ?? null,
        refunded_amount_pence: targetRefundedPence,
        new_refunds_inserted: newRefundCount,
        ...(providerEventId ? { provider_event_id: providerEventId } : {})
      }
    });
  }

  return { updatedPayment, newRefundCount };
}

export async function reconcileStaleStripePayments({
  actorUser = null,
  olderThanMinutes = 15
} = {}) {
  const stalePayments = paymentRepository.listStalePendingStripePayments({
    olderThanMinutes
  });

  const results = [];
  const notificationsToSend = [];
  let settledCount = 0;
  let failedCount = 0;
  let unchangedCount = 0;
  let errorCount = 0;

  for (const stale of stalePayments) {
    let outcome = 'unchanged';
    let providerPaymentId = stale.provider_payment_id;
    let paymentIntentStatus = stale.payment_intent_status;
    let failureCode = null;
    let failureMessage = null;

    try {
      if (stale.provider_checkout_session_id) {
        const session = await retrieveCheckoutSession(
          stale.provider_checkout_session_id
        );
        const piObj =
          session?.payment_intent && typeof session.payment_intent === 'object'
            ? session.payment_intent
            : null;
        const resolvedPiId =
          typeof session?.payment_intent === 'string'
            ? session.payment_intent
            : piObj?.id ?? null;
        if (resolvedPiId) {
          providerPaymentId = resolvedPiId;
        }

        if (
          session?.payment_status === 'paid' ||
          piObj?.status === 'succeeded'
        ) {
          outcome = 'succeeded';
          paymentIntentStatus = 'succeeded';
        } else if (
          session?.status === 'expired' ||
          piObj?.status === 'canceled'
        ) {
          outcome = 'failed';
          paymentIntentStatus =
            session?.status === 'expired' ? 'expired' : 'canceled';
          failureCode = piObj?.last_payment_error?.code || session?.status || 'expired';
          failureMessage =
            piObj?.last_payment_error?.message ||
            'Checkout session expired before payment completion.';
        } else if (resolvedPiId && !piObj) {
          const pi = await retrievePaymentIntent(resolvedPiId);
          paymentIntentStatus = pi?.status || paymentIntentStatus;
          if (pi?.status === 'succeeded') {
            outcome = 'succeeded';
          } else if (pi?.status === 'canceled' || pi?.last_payment_error) {
            outcome = 'failed';
            failureCode = pi?.last_payment_error?.code || pi?.status || 'failed';
            failureMessage =
              pi?.last_payment_error?.message || 'Stripe PaymentIntent failed.';
          }
        }
      } else if (
        stale.provider_payment_id &&
        !String(stale.provider_payment_id).startsWith('stripe_pending_')
      ) {
        const pi = await retrievePaymentIntent(stale.provider_payment_id);
        paymentIntentStatus = pi?.status || paymentIntentStatus;
        if (pi?.status === 'succeeded') {
          outcome = 'succeeded';
        } else if (pi?.status === 'canceled' || pi?.last_payment_error) {
          outcome = 'failed';
          failureCode = pi?.last_payment_error?.code || pi?.status || 'failed';
          failureMessage =
            pi?.last_payment_error?.message || 'Stripe PaymentIntent failed.';
        }
      }
    } catch (err) {
      errorCount += 1;
      results.push({
        paymentId: stale.id,
        bookingId: stale.booking_id,
        referenceCode: stale.reference_code,
        outcome: 'error',
        error: err?.message || 'Failed to inspect Stripe session/payment status.'
      });
      continue;
    }

    const txResult = withTransaction(() => {
      const freshPayment = paymentRepository.findPaymentById(stale.id);
      if (!freshPayment || freshPayment.status !== 'pending') {
        return { outcome: 'unchanged', shouldNotify: false };
      }
      const freshBooking = bookingRepository.findBookingById(freshPayment.booking_id);

      if (outcome === 'succeeded') {
        const res = settleStripePaymentInTx({
          payment: freshPayment,
          booking: freshBooking,
          providerPaymentId,
          checkoutSessionId: freshPayment.provider_checkout_session_id,
          paymentIntentStatus: 'succeeded',
          actorUser,
          action: 'payment.reconciled_confirmed',
          markReconciled: true
        });
        return {
          outcome: 'settled',
          shouldNotify: res.shouldNotify,
          booking: res.updatedBooking,
          payment: res.updatedPayment
        };
      }

      if (outcome === 'failed') {
        const res = failStripePaymentInTx({
          payment: freshPayment,
          booking: freshBooking,
          providerPaymentId,
          paymentIntentStatus,
          failureCode,
          failureMessage,
          actorUser,
          action: 'payment.reconciled_failed',
          markReconciled: true
        });
        return {
          outcome: res.changed ? 'failed' : 'unchanged',
          shouldNotify: false,
          booking: res.updatedBooking,
          payment: res.updatedPayment
        };
      }

      paymentRepository.updatePayment(
        freshPayment.id,
        {
          ...(providerPaymentId &&
          String(freshPayment.provider_payment_id || '').startsWith('stripe_pending_')
            ? { provider_payment_id: providerPaymentId }
            : {}),
          ...(paymentIntentStatus
            ? { payment_intent_status: paymentIntentStatus }
            : {}),
          reconciled_at: new Date().toISOString()
        },
        { expectedVersion: freshPayment.version }
      );
      return { outcome: 'unchanged', shouldNotify: false };
    });

    if (txResult.outcome === 'settled') {
      settledCount += 1;
    } else if (txResult.outcome === 'failed') {
      failedCount += 1;
    } else {
      unchangedCount += 1;
    }

    if (txResult.shouldNotify && txResult.booking && txResult.payment) {
      notificationsToSend.push({
        booking: txResult.booking,
        payment: txResult.payment
      });
    }

    results.push({
      paymentId: stale.id,
      bookingId: stale.booking_id,
      referenceCode: stale.reference_code,
      outcome: txResult.outcome
    });
  }

  for (const item of notificationsToSend) {
    notificationService.notifyBookingConfirmed(item.booking, item.payment);
    notificationService.notifyManagersNewBooking(item.booking);
  }

  return {
    scannedCount: stalePayments.length,
    settledCount,
    failedCount,
    unchangedCount,
    errorCount,
    results
  };
}
