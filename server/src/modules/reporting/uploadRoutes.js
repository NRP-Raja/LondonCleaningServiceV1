import { Router } from 'express';
import { optionalAuth } from '../../middleware/auth.js';
import { photoDownloadRateLimiter } from '../../middleware/rateLimit.js';
import { serveAuthorizedUpload } from './uploadController.js';

const router = Router();

router.get(
  '/:filename',
  photoDownloadRateLimiter,
  optionalAuth,
  serveAuthorizedUpload
);

export default router;
