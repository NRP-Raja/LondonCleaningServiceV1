import crypto from 'node:crypto';
import { withTransaction } from '../../config/db.js';
import * as bookingRepository from '../bookings/bookingRepository.js';
import * as paymentRepository from './paymentRepository.js';
import * as webhookEventRepository from './webhookEventRepository.js';
import * as paymentService from './paymentService.js';
import * as notificationService from '../notifications/notificationService.js';

export {
  settleStripePaymentInTx,
  failStripePaymentInTx,
  reconcileStripeRefundsInTx
} from './paymentService.js';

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

function findPaymentForStripeObject(
  obj,
  { sessionId = null, paymentIntentId = null, chargeId = null } = {}
) {
  if (sessionId) {
    const bySession = paymentRepository.findPaymentByCheckoutSessionId(sessionId);
    if (bySession) return bySession;
  }
  if (paymentIntentId) {
    const byPi = paymentRepository.findPaymentByProviderId(paymentIntentId);
    if (byPi) return byPi;
  }
  if (chargeId) {
    const byCharge = paymentRepository.findPaymentByProviderId(chargeId);
    if (byCharge) return byCharge;
  }
  const rawBookingId = obj?.metadata?.booking_id ?? obj?.metadata?.bookingId;
  const bookingId = Number(rawBookingId);
  if (Number.isInteger(bookingId) && bookingId > 0) {
    return paymentRepository.findPaymentByBookingId(bookingId);
  }
  return null;
}

export function processStripeWebhook({ rawBody, signature, webhookSecret }) {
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
    webhookEventRepository.claimWebhookEvent({
      provider: 'stripe',
      providerEventId: event.id,
      eventType: event.type,
      payloadHash
    })
  );

  if (!claim.claimed) {
    return { received: true, duplicate: true };
  }

  let result;
  try {
    result = withTransaction(() => {
      const obj = event?.data?.object || {};

      if (event.type === 'checkout.session.completed') {
        if (obj.payment_status === 'unpaid') {
          webhookEventRepository.markWebhookEvent({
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
          webhookEventRepository.markWebhookEvent({
            id: claim.event.id,
            status: 'ignored',
            errorMessage: 'No matching payment record for checkout session.'
          });
          return { ignored: true, shouldNotify: false };
        }

        const booking = bookingRepository.findBookingById(payment.booking_id);
        const settled = paymentService.settleStripePaymentInTx({
          payment,
          booking,
          providerPaymentId: piId,
          checkoutSessionId: sessionId,
          paymentIntentStatus: 'succeeded',
          eventType: event.type,
          providerEventId: event.id,
          action: 'payment.webhook_confirmed'
        });

        webhookEventRepository.markWebhookEvent({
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
          webhookEventRepository.markWebhookEvent({
            id: claim.event.id,
            status: 'ignored',
            errorMessage: 'No matching payment record for payment_intent.succeeded.'
          });
          return { ignored: true, shouldNotify: false };
        }

        const booking = bookingRepository.findBookingById(payment.booking_id);
        const settled = paymentService.settleStripePaymentInTx({
          payment,
          booking,
          providerPaymentId: piId,
          paymentIntentStatus: 'succeeded',
          eventType: event.type,
          providerEventId: event.id,
          action: 'payment.webhook_confirmed'
        });

        webhookEventRepository.markWebhookEvent({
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
          webhookEventRepository.markWebhookEvent({
            id: claim.event.id,
            status: 'ignored',
            errorMessage: 'No matching payment record for payment_intent.payment_failed.'
          });
          return { ignored: true, shouldNotify: false };
        }

        const booking = bookingRepository.findBookingById(payment.booking_id);
        paymentService.failStripePaymentInTx({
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

        webhookEventRepository.markWebhookEvent({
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
          webhookEventRepository.markWebhookEvent({
            id: claim.event.id,
            status: 'ignored',
            errorMessage: 'No matching payment record for charge.refunded.'
          });
          return { ignored: true, shouldNotify: false };
        }

        const booking = bookingRepository.findBookingById(payment.booking_id);
        paymentService.reconcileStripeRefundsInTx({
          payment,
          booking,
          chargeObject: obj,
          providerEventId: event.id
        });

        webhookEventRepository.markWebhookEvent({
          id: claim.event.id,
          status: 'processed',
          bookingId: booking?.id ?? payment.booking_id,
          paymentId: payment.id
        });

        return { ignored: false, shouldNotify: false };
      }

      webhookEventRepository.markWebhookEvent({
        id: claim.event.id,
        status: 'ignored'
      });
      return { ignored: true, shouldNotify: false };
    });
  } catch (err) {
    try {
      webhookEventRepository.markWebhookEvent({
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
    return { received: true, ignored: true };
  }

  return { received: true };
}
