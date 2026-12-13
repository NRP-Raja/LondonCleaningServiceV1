import crypto from 'node:crypto';
import Stripe from 'stripe';
import {
  env,
  isDeployedEnv,
  isPlaceholderSecret,
  validatePaymentConfig
} from '../config/env.js';
import { AppError } from '../middleware/validate.js';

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
