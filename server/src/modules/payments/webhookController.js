import { env } from '../../config/env.js';
import { asyncHandler } from '../../middleware/validate.js';
import * as webhookService from './webhookService.js';

export const handleStripeWebhook = asyncHandler(async (req, res) => {
  const signature = req.get('stripe-signature');
  const webhookSecret = String(
    process.env.STRIPE_WEBHOOK_SECRET || env.stripeWebhookSecret || ''
  ).trim();
  const rawBody =
    Buffer.isBuffer(req.body) || typeof req.body === 'string' ? req.body : '';

  const payload = webhookService.processStripeWebhook({
    rawBody,
    signature,
    webhookSecret
  });

  return res.status(200).json(payload);
});
