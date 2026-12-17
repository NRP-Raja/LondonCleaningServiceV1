import { Router } from 'express';
import * as authController from './authController.js';
import { authenticate, optionalAuth } from '../../middleware/auth.js';
import { authRateLimiter } from '../../middleware/rateLimit.js';

const router = Router();

router.post('/register', authRateLimiter, authController.register);
router.post('/verify-email', authRateLimiter, authController.verifyEmail);
router.post('/verify-email/resend', authRateLimiter, authController.resendVerificationEmail);
router.post('/login', authRateLimiter, authController.login);
router.get('/providers', authController.providers);
router.get('/google', authRateLimiter, authController.googleOAuthStart);
router.get('/callback/google', authRateLimiter, authController.googleOAuthCallback);
router.post('/logout', authController.logout);
router.get('/session', optionalAuth, authController.session);
router.get('/me', authenticate, authController.me);
router.post('/forgot-password', authRateLimiter, authController.forgotPassword);
router.post('/reset-password', authRateLimiter, authController.resetPassword);
router.post('/change-password', authRateLimiter, authenticate, authController.changePassword);
router.post('/verify-email/request', authRateLimiter, authenticate, authController.requestEmailVerification);
router.post('/verify-email/confirm', authRateLimiter, authenticate, authController.confirmEmailVerification);
router.post('/claim-guest/request-otp', authRateLimiter, authenticate, authController.requestGuestClaimOtp);
router.post('/claim-guest', authRateLimiter, authenticate, authController.claimGuest);

export default router;
