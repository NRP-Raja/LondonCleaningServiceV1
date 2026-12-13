import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { withTransaction } from '../config/db.js';
import { asyncHandler } from '../middleware/validate.js';
import * as bookingModel from '../models/bookingModel.js';
import * as paymentModel from '../models/paymentModel.js';
import * as webhookEventModel from '../models/webhookEventModel.js';
import * as paymentService from '../services/paymentService.js';
import * as workflowService from '../services/workflowService.js';
import * as notificationService from '../services/notificationService.js';

function resolveStripePaymentIntentId(obj) {
  if (!obj) return null;
  if (typeof obj.payment_intent === 'string' && obj.payment_intent.trim()) {
    return obj.payment_intent.trim();
  }
  if (
    obj.payment_intent &&
    typeof obj.payment_intent === 'object' &&
    typeof obj.payment_intent.id === 'string'
  ) {
    return obj.payment_intent.id.trim();
  }
  return null;
}

function findPaymentForStripeObject(obj, { sessionId = null, paymentIntentId = null, chargeId = null } = {}) {
  if (sessionId) {
    const bySession = paymentModel.findPaymentByCheckoutSessionId(sessionId);
    if (bySession) return bySession;
  }
  if (paymentIntentId) {
    const byPi = paymentModel.findPaymentByProviderId(paymentIntentId);
    if (byPi) return byPi;
  }
  if (chargeId) {
    const byCharge = paymentModel.findPaymentByProviderId(chargeId);
    if (byCharge) return byCharge;
  }
  const rawBookingId = obj?.metadata?.booking_id ?? obj?.metadata?.bookingId;
  const bookingId = Number(rawBookingId);
  if (Number.isInteger(bookingId) && bookingId > 0) {
    return paymentModel.findPaymentByBookingId(bookingId);
  }
  return null;
}

export const handleStripeWebhook = asyncHandler(async (req, res) => {
  const signature = req.get('stripe-signature');
  const webhookSecret = String(
    process.env.STRIPE_WEBHOOK_SECRET || env.stripeWebhookSecret || ''
  ).trim();
  const rawBody =
    Buffer.isBuffer(req.body) || typeof req.body === 'string' ? req.body : '';

  const event = paymentService.constructWebhookEvent(
    rawBody,
    signature,
    webhookSecret
  );

  const payloadHash = crypto
    .createHash('sha256')
    .update(Buffer.isBuffer(rawBody) ? rawBody : String(rawBody || ''))
    .digest('hex');

  const claim = withTransaction(() =>
    webhookEventModel.claimWebhookEvent({
      provider: 'stripe',
      providerEventId: event.id,
      eventType: event.type,
      payloadHash
    })
  );

  if (!claim.claimed) {
    return res.status(200).json({ received: true, duplicate: true });
  }

  let result;
  try {
    result = withTransaction(() => {
      const obj = event?.data?.object || {};

      if (event.type === 'checkout.session.completed') {
        if (obj.payment_status === 'unpaid') {
          webhookEventModel.markWebhookEvent({
            id: claim.event.id,
            status: 'ignored',
            errorMessage: 'Checkout session completed with unpaid status.'
          });
          return { ignored: true, shouldNotify: false };
        }

        const sessionId = obj.id ? String(obj.id).trim() : null;
        const piId = resolveStripePaymentIntentId(obj);
        const payment = findPaymentForStripeObject(obj, {
          sessionId,
          paymentIntentId: piId
        });

        if (!payment) {
          webhookEventModel.markWebhookEvent({
            id: claim.event.id,
            status: 'ignored',
            errorMessage: 'No matching payment record for checkout session.'
          });
          return { ignored: true, shouldNotify: false };
        }

        const booking = bookingModel.findBookingById(payment.booking_id);
        const settled = workflowService.settleStripePaymentInTx({
          payment,
          booking,
          providerPaymentId: piId,
          checkoutSessionId: sessionId,
          paymentIntentStatus: 'succeeded',
          eventType: event.type,
          providerEventId: event.id,
          action: 'payment.webhook_confirmed'
        });

        webhookEventModel.markWebhookEvent({
          id: claim.event.id,
          status: 'processed',
          bookingId: booking?.id ?? payment.booking_id,
          paymentId: payment.id
        });

        return {
          ignored: false,
          shouldNotify: settled.shouldNotify,
          updatedBooking: settled.updatedBooking,
          updatedPayment: settled.updatedPayment
        };
      }

      if (event.type === 'payment_intent.succeeded') {
        const piId = obj.id ? String(obj.id).trim() : null;
        const payment = findPaymentForStripeObject(obj, {
          paymentIntentId: piId
        });

        if (!payment) {
          webhookEventModel.markWebhookEvent({
            id: claim.event.id,
            status: 'ignored',
            errorMessage: 'No matching payment record for payment_intent.succeeded.'
          });
          return { ignored: true, shouldNotify: false };
        }

        const booking = bookingModel.findBookingById(payment.booking_id);
        const settled = workflowService.settleStripePaymentInTx({
          payment,
          booking,
          providerPaymentId: piId,
          paymentIntentStatus: 'succeeded',
          eventType: event.type,
          providerEventId: event.id,
          action: 'payment.webhook_confirmed'
        });

        webhookEventModel.markWebhookEvent({
          id: claim.event.id,
          status: 'processed',
          bookingId: booking?.id ?? payment.booking_id,
          paymentId: payment.id
        });

        return {
          ignored: false,
          shouldNotify: settled.shouldNotify,
          updatedBooking: settled.updatedBooking,
          updatedPayment: settled.updatedPayment
        };
      }

      if (event.type === 'payment_intent.payment_failed') {
        const piId = obj.id ? String(obj.id).trim() : null;
        const payment = findPaymentForStripeObject(obj, {
          paymentIntentId: piId
        });

        if (!payment) {
          webhookEventModel.markWebhookEvent({
            id: claim.event.id,
            status: 'ignored',
            errorMessage: 'No matching payment record for payment_intent.payment_failed.'
          });
          return { ignored: true, shouldNotify: false };
        }

        const booking = bookingModel.findBookingById(payment.booking_id);
        workflowService.failStripePaymentInTx({
          payment,
          booking,
          providerPaymentId: piId,
          paymentIntentStatus: 'failed',
          failureCode: obj.last_payment_error?.code || null,
          failureMessage: obj.last_payment_error?.message || null,
          eventType: event.type,
          providerEventId: event.id,
          action: 'payment.webhook_failed'
        });

        webhookEventModel.markWebhookEvent({
          id: claim.event.id,
          status: 'processed',
          bookingId: booking?.id ?? payment.booking_id,
          paymentId: payment.id
        });

        return { ignored: false, shouldNotify: false };
      }

      if (event.type === 'charge.refunded') {
        const piId = resolveStripePaymentIntentId(obj);
        const chargeId = obj.id ? String(obj.id).trim() : null;
        const payment = findPaymentForStripeObject(obj, {
          paymentIntentId: piId,
          chargeId
        });

        if (!payment) {
          webhookEventModel.markWebhookEvent({
            id: claim.event.id,
            status: 'ignored',
            errorMessage: 'No matching payment record for charge.refunded.'
          });
          return { ignored: true, shouldNotify: false };
        }

        const booking = bookingModel.findBookingById(payment.booking_id);
        workflowService.reconcileStripeRefundsInTx({
          payment,
          booking,
          chargeObject: obj,
          providerEventId: event.id
        });

        webhookEventModel.markWebhookEvent({
          id: claim.event.id,
          status: 'processed',
          bookingId: booking?.id ?? payment.booking_id,
          paymentId: payment.id
        });

        return { ignored: false, shouldNotify: false };
      }

      webhookEventModel.markWebhookEvent({
        id: claim.event.id,
        status: 'ignored'
      });
      return { ignored: true, shouldNotify: false };
    });
  } catch (err) {
    try {
      webhookEventModel.markWebhookEvent({
        id: claim.event.id,
        status: 'failed',
        errorMessage: err?.message || 'Webhook processing error.'
      });
    } catch {
      // Preserve original error
    }
    throw err;
  }

  if (result.shouldNotify && result.updatedBooking && result.updatedPayment) {
    notificationService.notifyBookingConfirmed(
      result.updatedBooking,
      result.updatedPayment
    );
    notificationService.notifyManagersNewBooking(result.updatedBooking);
  }

  if (result.ignored) {
    return res.status(200).json({ received: true, ignored: true });
  }

  return res.status(200).json({ received: true });
});
