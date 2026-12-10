import { Router } from 'express';
import * as notificationController from '../controllers/notificationController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

router.get('/', authenticate, notificationController.listNotifications);
router.patch(
  '/read-all',
  authenticate,
  notificationController.markAllNotificationsRead
);
router.patch(
  '/:id/read',
  authenticate,
  notificationController.markNotificationRead
);
router.post(
  '/reminders/run',
  authenticate,
  authorize('manager'),
  notificationController.runReminders
);

export default router;
