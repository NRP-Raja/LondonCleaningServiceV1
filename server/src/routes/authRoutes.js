import { Router } from 'express';
import * as authController from '../controllers/authController.js';
import { authenticate, optionalAuth } from '../middleware/auth.js';
import { authRateLimiter } from '../middleware/rateLimit.js';

const router = Router();

router.post('/register', authRateLimiter, authController.register);
router.post('/login', authRateLimiter, authController.login);
router.post('/logout', authController.logout);
router.get('/session', optionalAuth, authController.session);
router.get('/me', authenticate, authController.me);
router.post('/claim-guest', authRateLimiter, authenticate, authController.claimGuest);

export default router;
