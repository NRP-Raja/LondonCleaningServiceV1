import { Router } from 'express';
import { authenticate, authorize } from '../middleware/auth.js';
import { exportRateLimiter } from '../middleware/rateLimit.js';
import * as managerController from '../controllers/managerController.js';

const router = Router();

router.use(authenticate, authorize('manager'));

router.get('/overview', managerController.getOverview);

router.get('/bookings', managerController.listBookings);
router.get('/bookings/:id', managerController.getBookingDetail);
router.patch('/bookings/:id/assign', managerController.assignCleanerToBooking);
router.post('/bookings/:id/status', managerController.overrideBookingStatus);
router.post('/bookings/:id/cancel', managerController.cancelBooking);
router.post('/bookings/:id/reschedule', managerController.rescheduleBooking);

router.get('/customers', managerController.listCustomers);
router.post('/customers', managerController.createCustomer);
router.patch('/customers/:id', managerController.updateCustomer);

router.get('/cleaners', managerController.listCleaners);
router.post('/cleaners', managerController.createCleaner);
router.patch('/cleaners/:id', managerController.updateCleaner);
router.put(
  '/cleaners/:id/availability',
  managerController.updateCleanerAvailability
);

router.get('/services', managerController.listServicesAndConfig);
router.patch('/services/:id', managerController.updateService);
router.patch('/addons/:id', managerController.updateAddon);
router.get('/settings', managerController.getSettings);
router.put('/settings', managerController.updateSettings);

router.get('/financials', managerController.getFinancials);
router.post('/payments/reconcile', managerController.reconcilePayments);
router.post('/payments/:id/refund', managerController.refundPaymentById);

router.get('/reports', managerController.listReports);
router.patch('/reports/:id', managerController.updateReportStatus);

router.get('/exports/bookings', exportRateLimiter, managerController.exportBookings);
router.get('/exports/financials', exportRateLimiter, managerController.exportFinancials);

export default router;
