import { Router } from 'express';
import express from 'express';
import * as webhookController from '../controllers/webhookController.js';

const router = Router();

router.post(
  '/stripe',
  express.raw({ type: 'application/json', limit: '1mb' }),
  webhookController.handleStripeWebhook
);

export default router;
