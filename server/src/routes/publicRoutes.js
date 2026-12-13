import { Router } from 'express';
import * as publicBookingController from '../controllers/publicBookingController.js';
import { optionalAuth } from '../middleware/auth.js';
import {
  bookingCreateRateLimiter,
  guestLookupRateLimiter
} from '../middleware/rateLimit.js';

const router = Router();

router.get('/catalog', publicBookingController.getCatalog);
router.get('/bookings/checkout-status', publicBookingController.getCheckoutStatus);
router.post('/quote', publicBookingController.computeQuote);
router.post(
  '/bookings',
  bookingCreateRateLimiter,
  optionalAuth,
  publicBookingController.createPublicBooking
);
router.post('/guest-lookup', guestLookupRateLimiter, publicBookingController.guestLookup);
router.post(
  '/guest-bookings/:reference/cancel',
  guestLookupRateLimiter,
  publicBookingController.cancelGuestBooking
);
router.post(
  '/guest-bookings/:reference/reschedule',
  guestLookupRateLimiter,
  publicBookingController.rescheduleGuestBooking
);

export default router;
