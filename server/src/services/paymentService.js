import crypto from 'node:crypto';
import { AppError } from '../middleware/validate.js';

const DECLINED_CARD_NUMBERS = new Set(['4000000000000002']);

function detectCardBrand(digits) {
  if (digits.startsWith('4')) return 'Visa';
  if (digits.startsWith('5') || digits.startsWith('2')) return 'Mastercard';
  if (digits.startsWith('3')) return 'Amex';
  return 'Card';
}

export class PaymentProvider {
  createPaymentIntent(_payload) {
    throw new Error('createPaymentIntent() must be implemented by provider');
  }

  refundPayment(_payload) {
    throw new Error('refundPayment() must be implemented by provider');
  }
}

export class SimulatedStripeProvider extends PaymentProvider {
  createPaymentIntent({
    amountPence,
    currency = 'GBP',
    cardNumber,
    expiryMonth,
    expiryYear,
    cvc
  }) {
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
      throw new AppError(400, 'INVALID_CVC', 'Please enter a valid 3 or 4 digit CVC.');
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

export const paymentProvider = new SimulatedStripeProvider();

export function createPaymentIntent(payload) {
  return paymentProvider.createPaymentIntent(payload);
}

export function refundPayment(payload) {
  return paymentProvider.refundPayment(payload);
}
