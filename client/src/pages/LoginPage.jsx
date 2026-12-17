import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Briefcase,
  CheckCircle2,
  KeyRound,
  MailCheck
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import {
  forgotPassword,
  getGoogleOAuthUrl,
  resendEmailVerificationOtp,
  resetPassword
} from '../api/client.js';
import DemoCredentialsHint from '../components/DemoCredentialsHint.jsx';
import { getDashboardPathForRole } from '../components/ProtectedRoute.jsx';

function resolveModeFromParams(modeParam) {
  if (modeParam === 'register') return 'register';
  if (modeParam === 'staff') return 'staff';
  if (modeParam === 'verify-email') return 'verify-email';
  if (modeParam === 'reset') return 'reset';
  if (modeParam === 'forgot') return 'forgot';
  return 'login';
}

function mapOAuthErrorCode(code) {
  const normalized = String(code || '').trim();
  if (!normalized) return '';
  switch (normalized) {
    case 'staff_use_password':
      return 'Staff and manager accounts cannot sign in with Google. Please use Join as Staff with your email and password.';
    case 'access_denied':
      return 'Google sign-in was cancelled.';
    case 'google_not_configured':
      return 'Google Sign-In is currently unavailable in this environment. Please sign in with email and password.';
    case 'account_inactive':
      return 'This account has been deactivated. Please contact management.';
    case 'email_unverified':
      return 'Your Google account email is not verified.';
    case 'invalid_state':
    case 'oauth_failed':
    default:
      return 'Unable to complete Google sign-in. Please try again.';
  }
}

function sanitizeOtpInput(value) {
  return String(value || '')
    .replace(/\D/g, '')
    .slice(0, 6);
}

function GoogleIcon() {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width="18"
      height="18"
      viewBox="0 0 18 18"
      style={{ flexShrink: 0 }}
    >
      <path
        fill="#4285F4"
        d="M17.64 9.2045c0-.6381-.0573-1.2518-.1636-1.8409H9v3.4814h4.8436c-.2086 1.125-.8427 2.0782-1.7959 2.7164v2.2581h2.9087c1.7018-1.5668 2.6836-3.874 2.6836-6.615z"
      />
      <path
        fill="#34A853"
        d="M9 18c2.43 0 4.4673-.806 5.9564-2.1805l-2.9087-2.2581c-.8059.54-1.8368.859-3.0477.859-2.344 0-4.3282-1.5831-5.036-3.7104H.9574v2.3318C2.4382 15.9832 5.4818 18 9 18z"
      />
      <path
        fill="#FBBC05"
        d="M3.964 10.71c-.18-.54-.2822-1.1168-.2822-1.71s.1023-1.17.2823-1.71V4.9582H.9573A8.9965 8.9965 0 0 0 0 9c0 1.4523.3477 2.8268.9573 4.0418L3.964 10.71z"
      />
      <path
        fill="#EA4335"
        d="M9 3.5795c1.3214 0 2.5077.4541 3.4405 1.346l2.5813-2.5814C13.4632.8918 11.426 0 9 0 5.4818 0 2.4382 2.0168.9573 4.9582L3.964 7.29C4.6718 5.1627 6.6559 3.5795 9 3.5795z"
      />
    </svg>
  );
}

export default function LoginPage() {
  const { user, login, register, verifyEmail } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();

  const urlMode = searchParams.get('mode');
  const oauthError = searchParams.get('oauth_error');

  const [mode, setMode] = useState(() => resolveModeFromParams(urlMode));

  const [email, setEmail] = useState(
    String(location.state?.email || '').trim()
  );
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [defaultAddress, setDefaultAddress] = useState('');
  const [defaultPostcode, setDefaultPostcode] = useState('');
  const [guestRef, setGuestRef] = useState(
    String(location.state?.referenceCode || '').trim()
  );

  // Email verification OTP state
  const [verificationOtp, setVerificationOtp] = useState('');
  const [resendingVerifyOtp, setResendingVerifyOtp] = useState(false);

  // Forgot & reset password state (6-digit OTP)
  const [resetOtp, setResetOtp] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [googleRedirecting, setGoogleRedirecting] = useState(false);
  const [error, setError] = useState(() => mapOAuthErrorCode(oauthError));
  const [statusMessage, setStatusMessage] = useState('');

  const isBusy = submitting || googleRedirecting;

  useEffect(() => {
    if (
      urlMode === 'reset' ||
      urlMode === 'register' ||
      urlMode === 'staff' ||
      urlMode === 'forgot' ||
      urlMode === 'verify-email'
    ) {
      setMode(urlMode);
      if (!oauthError) {
        setError('');
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlMode]);

  useEffect(() => {
    if (oauthError) {
      setGoogleRedirecting(false);
      setStatusMessage('');
      setError(mapOAuthErrorCode(oauthError));
    }
  }, [oauthError]);

  useEffect(() => {
    if (user) {
      const target =
        mode === 'staff'
          ? getDashboardPathForRole(user.role)
          : location.state?.from?.pathname || getDashboardPathForRole(user.role);
      navigate(target, { replace: true });
    }
  }, [user, mode, navigate, location.state]);

  function clearOAuthErrorFromParams(nextMode = mode) {
    const nextParams = new URLSearchParams(searchParams);
    let changed = false;

    if (nextParams.has('oauth_error')) {
      nextParams.delete('oauth_error');
      changed = true;
    }

    if (
      nextParams.has('mode') &&
      nextParams.get('mode') !== nextMode
    ) {
      nextParams.delete('mode');
      changed = true;
    }

    if (changed) {
      setSearchParams(nextParams, { replace: true });
    }
  }

  function switchMode(nextMode) {
    setMode(nextMode);
    setError('');
    setStatusMessage('');
    clearOAuthErrorFromParams(nextMode);
  }

  function handleGoogleSignIn() {
    if (isBusy) return;
    setError('');
    setStatusMessage('');
    setGoogleRedirecting(true);
    window.location.assign(getGoogleOAuthUrl());
  }

  function handleDemoSelect(acct) {
    switchMode('login');
    setEmail(acct.email);
    setPassword(acct.password);
  }

  async function handleResendVerificationCode() {
    const cleanEmail = email.trim();
    if (!cleanEmail) {
      setError('Please enter your email address first.');
      return;
    }
    setError('');
    setStatusMessage('');
    setResendingVerifyOtp(true);
    try {
      const res = await resendEmailVerificationOtp(cleanEmail);
      setStatusMessage(
        res?.message ||
          'A fresh 6-digit verification code has been sent to your email address.'
      );
    } catch (err) {
      setError(err.message || 'Unable to resend verification code.');
    } finally {
      setResendingVerifyOtp(false);
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setStatusMessage('');
    if (searchParams.has('oauth_error')) {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete('oauth_error');
      setSearchParams(nextParams, { replace: true });
    }

    if (mode === 'verify-email') {
      const cleanEmail = email.trim();
      const cleanOtp = sanitizeOtpInput(verificationOtp);
      if (!cleanEmail) {
        setError('Please enter your email address.');
        return;
      }
      if (!/^\d{6}$/.test(cleanOtp)) {
        setError('Please enter the 6-digit verification code from your email.');
        return;
      }

      setSubmitting(true);
      try {
        const verifiedUser = await verifyEmail({
          email: cleanEmail,
          otp: cleanOtp
        });
        const cleanGuestRef = guestRef.trim();
        if (cleanGuestRef) {
          navigate('/customer', {
            replace: true,
            state: { openClaimRef: cleanGuestRef }
          });
          return;
        }
        const target =
          location.state?.from?.pathname ||
          getDashboardPathForRole(verifiedUser.role);
        navigate(target, { replace: true });
      } catch (err) {
        setError(
          err.message || 'Invalid or expired verification code. Please try again.'
        );
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (mode === 'forgot') {
      const cleanEmail = email.trim();
      if (!cleanEmail) {
        setError('Please enter your email address.');
        return;
      }
      setSubmitting(true);
      try {
        const res = await forgotPassword(cleanEmail);
        setEmail(cleanEmail);
        setResetOtp('');
        setNewPassword('');
        setConfirmNewPassword('');
        setMode('reset');
        setStatusMessage(
          res?.message ||
            'If an account is registered with that email address, a 6-digit password reset code has been sent. The code expires in 10 minutes.'
        );
      } catch (err) {
        setError(err.message || 'Unable to process password reset request.');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (mode === 'reset') {
      const cleanEmail = email.trim();
      const cleanOtp = sanitizeOtpInput(resetOtp);
      if (!cleanEmail) {
        setError('Please enter your email address.');
        return;
      }
      if (!/^\d{6}$/.test(cleanOtp)) {
        setError('Please enter the 6-digit OTP code from your email.');
        return;
      }
      if (newPassword.length < 12) {
        setError('Password must be at least 12 characters.');
        return;
      }
      if (newPassword !== confirmNewPassword) {
        setError('New password and confirmation do not match.');
        return;
      }
      setSubmitting(true);
      try {
        await resetPassword({
          email: cleanEmail,
          otp: cleanOtp,
          new_password: newPassword
        });
        setResetOtp('');
        setNewPassword('');
        setConfirmNewPassword('');
        setPassword('');
        setSearchParams({}, { replace: true });
        setMode('login');
        setStatusMessage(
          'Your password has been reset. Please sign in with your new password.'
        );
      } catch (err) {
        setError(
          err.message ||
            'Invalid or expired 6-digit OTP code. Please request a new code.'
        );
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (mode === 'register' && password.length < 12) {
      setError('Password must be at least 12 characters.');
      return;
    }

    setSubmitting(true);

    try {
      if (mode === 'staff') {
        const signedInUser = await login(email.trim(), password, {
          staffOnly: true
        });
        navigate(getDashboardPathForRole(signedInUser.role), { replace: true });
      } else if (mode === 'login') {
        const signedInUser = await login(email.trim(), password);
        const target =
          location.state?.from?.pathname ||
          getDashboardPathForRole(signedInUser.role);
        navigate(target, { replace: true });
      } else {
        const regResult = await register({
          email: email.trim(),
          password,
          full_name: fullName.trim(),
          phone: phone.trim() || undefined,
          default_address: defaultAddress.trim() || undefined,
          default_postcode: defaultPostcode.trim() || undefined
        });

        if (regResult?.requiresVerification) {
          setEmail(regResult.email || email.trim());
          setVerificationOtp('');
          setMode('verify-email');
          setStatusMessage(
            regResult.message ||
              'Account created. Enter the 6-digit verification code sent to your email.'
          );
          return;
        }

        const signedInUser = regResult?.user ?? regResult;
        const cleanGuestRef = guestRef.trim();
        if (cleanGuestRef) {
          navigate('/customer', {
            replace: true,
            state: { openClaimRef: cleanGuestRef }
          });
          return;
        }
        const target =
          location.state?.from?.pathname ||
          getDashboardPathForRole(signedInUser.role);
        navigate(target, { replace: true });
      }
    } catch (err) {
      if (
        mode === 'login' &&
        err?.status === 403 &&
        err?.code === 'EMAIL_NOT_VERIFIED'
      ) {
        if (err?.details?.email) {
          setEmail(err.details.email);
        }
        setVerificationOtp('');
        setMode('verify-email');
        setStatusMessage(
          err.message ||
            'Your email is not verified yet. We have sent a fresh 6-digit verification code to your email.'
        );
        return;
      }
      setError(err.message || 'Unable to sign in. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  const headerTitle =
    mode === 'staff'
      ? 'Staff & Operations Sign In'
      : mode === 'register'
        ? 'Create customer account'
        : mode === 'verify-email'
          ? 'Verify your email'
          : mode === 'forgot'
            ? 'Forgot your password?'
            : mode === 'reset'
              ? 'Reset your password'
              : 'Sign in to your account';

  const headerSubtitle =
    mode === 'staff'
      ? 'Sign in with your Thames & Mayfair cleaner or manager credentials.'
      : mode === 'register'
        ? 'Manage upcoming London appointments, reschedules, and invoices.'
        : mode === 'verify-email'
          ? 'Enter the 6-digit verification code sent to your email to activate your session.'
          : mode === 'forgot'
            ? 'Enter your registered email address and we will send a 6-digit verification code.'
            : mode === 'reset'
              ? 'Enter the 6-digit verification code sent to your email and choose a new password.'
              : 'Access bookings, cleaner schedules, or Mayfair dispatch operations.';

  return (
    <div className="auth-page">
      <div className="auth-shell">
        <div className="auth-header">
          <span className="auth-eyebrow">Thames &amp; Mayfair Portal</span>
          <h1>{headerTitle}</h1>
          <p className="text-sage">{headerSubtitle}</p>
        </div>

        <div className="card">
          <div className="card-body stack-md">
            {(mode === 'login' || mode === 'register') && (
              <div
                className="auth-mode-tabs"
                role="tablist"
                aria-label="Authentication mode"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'login'}
                  className={`auth-mode-tab ${mode === 'login' ? 'active' : ''}`}
                  onClick={() => switchMode('login')}
                  disabled={isBusy}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'register'}
                  className={`auth-mode-tab ${mode === 'register' ? 'active' : ''}`}
                  onClick={() => switchMode('register')}
                  disabled={isBusy}
                >
                  Register Customer
                </button>
              </div>
            )}

            {statusMessage && (
              <div className="alert alert-success" role="status">
                <CheckCircle2 size={18} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>{statusMessage}</span>
              </div>
            )}

            {error && (
              <div className="alert alert-error" role="alert">
                <AlertCircle size={18} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>{error}</span>
              </div>
            )}

            <form onSubmit={handleSubmit} className="stack-md">
              {mode === 'register' && (
                <>
                  <div className="field">
                    <label className="label" htmlFor="auth-full-name">
                      Full name
                    </label>
                    <input
                      id="auth-full-name"
                      type="text"
                      className="input"
                      placeholder="e.g. Charlotte Hughes"
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      required
                    />
                  </div>

                  <div className="form-grid">
                    <div className="field">
                      <label className="label" htmlFor="auth-phone">
                        UK Phone
                      </label>
                      <input
                        id="auth-phone"
                        type="tel"
                        className="input"
                        placeholder="+44 7700 900123"
                        value={phone}
                        onChange={(e) => setPhone(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label className="label" htmlFor="auth-postcode">
                        London Postcode
                      </label>
                      <input
                        id="auth-postcode"
                        type="text"
                        className="input"
                        placeholder="SW1X 8HT"
                        value={defaultPostcode}
                        onChange={(e) => setDefaultPostcode(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="field">
                    <label className="label" htmlFor="auth-address">
                      Default Address
                    </label>
                    <input
                      id="auth-address"
                      type="text"
                      className="input"
                      placeholder="14 Belgrave Square, London"
                      value={defaultAddress}
                      onChange={(e) => setDefaultAddress(e.target.value)}
                    />
                  </div>
                </>
              )}

              {(mode === 'login' ||
                mode === 'register' ||
                mode === 'staff' ||
                mode === 'forgot' ||
                mode === 'verify-email' ||
                mode === 'reset') && (
                <div className="field">
                  <label className="label" htmlFor="auth-email">
                    Email address
                  </label>
                  <input
                    id="auth-email"
                    type="email"
                    className="input"
                    autoComplete="email"
                    placeholder={
                      mode === 'staff'
                        ? 'name@thamesmayfair.co.uk'
                        : 'name@example.co.uk'
                    }
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                  />
                </div>
              )}

              {(mode === 'login' || mode === 'register' || mode === 'staff') && (
                <div className="field">
                  <div className="cluster-between">
                    <label className="label" htmlFor="auth-password">
                      Password
                    </label>
                    {(mode === 'login' || mode === 'staff') && (
                      <button
                        id="auth-forgot-password-link"
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: '0.15rem 0.4rem', fontSize: '0.8rem' }}
                        onClick={() => switchMode('forgot')}
                        disabled={isBusy}
                      >
                        Forgot password?
                      </button>
                    )}
                  </div>
                  <input
                    id="auth-password"
                    type="password"
                    className="input"
                    autoComplete={
                      mode === 'register' ? 'new-password' : 'current-password'
                    }
                    placeholder={
                      mode === 'register'
                        ? 'Minimum 12 characters'
                        : 'Enter your password'
                    }
                    minLength={mode === 'register' ? 12 : undefined}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                  />
                </div>
              )}

              {mode === 'register' && (
                <div className="field">
                  <label className="label" htmlFor="auth-guest-ref">
                    Guest Booking Reference (Optional)
                  </label>
                  <input
                    id="auth-guest-ref"
                    type="text"
                    className="input"
                    placeholder="e.g. TMC-2026-1008 to link after OTP verification"
                    value={guestRef}
                    onChange={(e) => setGuestRef(e.target.value)}
                  />
                </div>
              )}

              {mode === 'verify-email' && (
                <div className="field">
                  <label className="label" htmlFor="verify-email-otp-input">
                    6-Digit OTP Code
                  </label>
                  <input
                    id="verify-email-otp-input"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    pattern="[0-9]{6}"
                    className="input tabular-nums"
                    placeholder="6-digit code"
                    value={verificationOtp}
                    onChange={(e) =>
                      setVerificationOtp(sanitizeOtpInput(e.target.value))
                    }
                    required
                  />
                  <span className="text-muted" style={{ fontSize: '0.78rem' }}>
                    Codes expire after 10 minutes. Check spam/junk if you do not
                    see it shortly.
                  </span>
                </div>
              )}

              {mode === 'reset' && (
                <>
                  <div className="field">
                    <label className="label" htmlFor="reset-otp-input">
                      6-Digit OTP Code
                    </label>
                    <input
                      id="reset-otp-input"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      pattern="[0-9]{6}"
                      className="input tabular-nums"
                      placeholder="Enter 6-digit code"
                      value={resetOtp}
                      onChange={(e) =>
                        setResetOtp(sanitizeOtpInput(e.target.value))
                      }
                      required
                    />
                  </div>

                  <div className="field">
                    <label className="label" htmlFor="reset-new-password">
                      New Password
                    </label>
                    <input
                      id="reset-new-password"
                      type="password"
                      className="input"
                      autoComplete="new-password"
                      minLength={12}
                      placeholder="Minimum 12 characters"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      required
                    />
                    <span className="text-muted" style={{ fontSize: '0.78rem' }}>
                      Password policy: minimum 12 characters; mix uppercase,
                      lowercase, numbers, or symbols and avoid common passwords.
                    </span>
                  </div>

                  <div className="field">
                    <label className="label" htmlFor="reset-confirm-password">
                      Confirm New Password
                    </label>
                    <input
                      id="reset-confirm-password"
                      type="password"
                      className="input"
                      autoComplete="new-password"
                      minLength={12}
                      placeholder="Re-enter new password"
                      value={confirmNewPassword}
                      onChange={(e) => setConfirmNewPassword(e.target.value)}
                      required
                    />
                  </div>
                </>
              )}

              <button
                id="auth-submit-btn"
                type="submit"
                className="btn btn-primary btn-lg btn-block"
                disabled={isBusy}
              >
                {submitting ? (
                  'Please wait...'
                ) : mode === 'verify-email' ? (
                  <>
                    <MailCheck size={17} />
                    <span>Verify Email &amp; Sign In</span>
                  </>
                ) : mode === 'forgot' ? (
                  <>
                    <span>Send 6-Digit Reset Code</span>
                    <ArrowRight size={17} />
                  </>
                ) : mode === 'reset' ? (
                  <>
                    <KeyRound size={17} />
                    <span>Reset Password</span>
                  </>
                ) : mode === 'staff' ? (
                  <>
                    <span>Sign In as Staff</span>
                    <ArrowRight size={17} />
                  </>
                ) : (
                  <>
                    <span>
                      {mode === 'login' ? 'Sign In' : 'Create Account'}
                    </span>
                    <ArrowRight size={17} />
                  </>
                )}
              </button>

              {mode === 'staff' && (
                <div className="cluster-between" style={{ paddingTop: '0.25rem' }}>
                  <button
                    id="auth-back-to-customer-btn"
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => switchMode('login')}
                    disabled={isBusy}
                  >
                    <ArrowLeft size={15} />
                    <span>Back to Customer Sign In</span>
                  </button>
                </div>
              )}

              {mode === 'verify-email' && (
                <div className="cluster-between" style={{ paddingTop: '0.25rem' }}>
                  <button
                    id="auth-back-to-login-btn"
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => switchMode('login')}
                    disabled={isBusy}
                  >
                    <ArrowLeft size={15} />
                    <span>Back to Sign In</span>
                  </button>

                  <button
                    id="auth-resend-verify-otp-btn"
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={handleResendVerificationCode}
                    disabled={isBusy || resendingVerifyOtp}
                  >
                    <span>
                      {resendingVerifyOtp
                        ? 'Sending...'
                        : 'Resend 6-digit code'}
                    </span>
                  </button>
                </div>
              )}

              {(mode === 'forgot' || mode === 'reset') && (
                <div className="cluster-between" style={{ paddingTop: '0.25rem' }}>
                  <button
                    id="auth-back-to-login-btn"
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => switchMode('login')}
                    disabled={isBusy}
                  >
                    <ArrowLeft size={15} />
                    <span>Back to Sign In</span>
                  </button>

                  {mode === 'reset' && (
                    <button
                      id="auth-request-new-reset-btn"
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => switchMode('forgot')}
                      disabled={isBusy}
                    >
                      <span>Request a new code</span>
                    </button>
                  )}
                </div>
              )}
            </form>

            {(mode === 'login' || mode === 'register') && (
              <div className="auth-alt-actions">
                <div className="auth-divider" role="separator" aria-label="or">
                  <span>OR</span>
                </div>

                <button
                  id="auth-google-btn"
                  type="button"
                  className="btn btn-lg btn-block btn-google"
                  onClick={handleGoogleSignIn}
                  disabled={isBusy}
                >
                  <GoogleIcon />
                  <span>
                    {googleRedirecting
                      ? 'Redirecting to Google...'
                      : 'Continue with Google'}
                  </span>
                </button>

                <button
                  id="auth-join-staff-btn"
                  type="button"
                  className="btn btn-lg btn-block btn-join-staff"
                  onClick={() => switchMode('staff')}
                  disabled={isBusy}
                >
                  <Briefcase size={17} aria-hidden="true" />
                  <span>Join as Staff</span>
                </button>
              </div>
            )}

            {(import.meta.env.DEV ||
              import.meta.env.VITE_ENABLE_DEMO_LOGIN === 'true') &&
              mode === 'login' && (
                <DemoCredentialsHint onSelect={handleDemoSelect} />
              )}
          </div>
        </div>
      </div>
    </div>
  );
}
