import { Router } from 'express';
import * as customerController from '../controllers/customerController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

router.use(authenticate, authorize('customer'));

router.get('/bookings', customerController.listCustomerBookings);
router.get('/bookings/:id', customerController.getCustomerBooking);
router.post('/bookings/:id/cancel', customerController.cancelCustomerBooking);
router.post(
  '/bookings/:id/reschedule',
  customerController.rescheduleCustomerBooking
);

export default router;
