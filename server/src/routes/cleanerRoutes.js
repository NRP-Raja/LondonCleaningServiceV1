import { Router } from 'express';
import { authenticate, authorize } from '../middleware/auth.js';
import { uploadPhoto } from '../middleware/upload.js';
import * as cleanerController from '../controllers/cleanerController.js';

const router = Router();

router.use(authenticate, authorize('cleaner'));

router.get('/jobs', cleanerController.listJobs);
router.get('/jobs/:id', cleanerController.getJobById);
router.post('/jobs/:id/acknowledge', cleanerController.acknowledgeJob);
router.patch('/jobs/:id/status', cleanerController.updateJobStatus);
router.post(
  '/jobs/:id/reports',
  cleanerController.verifyJobOwnership,
  uploadPhoto.single('photo'),
  cleanerController.submitJobReport
);

router.get('/availability', cleanerController.getAvailability);
router.put('/availability', cleanerController.updateAvailability);

export default router;
