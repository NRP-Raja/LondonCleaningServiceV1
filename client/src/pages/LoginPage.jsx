import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  KeyRound,
  MailCheck
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import {
  forgotPassword,
  resendEmailVerificationOtp,
  resetPassword
} from '../api/client.js';
import DemoCredentialsHint from '../components/DemoCredentialsHint.jsx';
import { getDashboardPathForRole } from '../components/ProtectedRoute.jsx';

function resolveModeFromParams(modeParam) {
  if (modeParam === 'register') return 'register';
  if (modeParam === 'verify-email') return 'verify-email';
  if (modeParam === 'reset') return 'reset';
  if (modeParam === 'forgot') return 'forgot';
  return 'login';
}

function sanitizeOtpInput(value) {
  return String(value || '')
    .replace(/\D/g, '')
    .slice(0, 6);
}

export default function LoginPage() {
  const { user, login, register, verifyEmail } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();

  const urlMode = searchParams.get('mode');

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
  const [error, setError] = useState('');
  const [statusMessage, setStatusMessage] = useState('');

  useEffect(() => {
    if (urlMode === 'reset') {
      setMode('reset');
      setError('');
    } else if (urlMode === 'register') {
      setMode('register');
      setError('');
    } else if (urlMode === 'forgot') {
      setMode('forgot');
      setError('');
    } else if (urlMode === 'verify-email') {
      setMode('verify-email');
      setError('');
    }
  }, [urlMode]);

  useEffect(() => {
    if (user) {
      const target =
        location.state?.from?.pathname || getDashboardPathForRole(user.role);
      navigate(target, { replace: true });
    }
  }, [user, navigate, location.state]);

  function switchMode(nextMode) {
    setMode(nextMode);
    setError('');
    setStatusMessage('');
    if (
      nextMode === 'login' &&
      (urlMode === 'reset' || urlMode === 'forgot' || urlMode === 'verify-email')
    ) {
      setSearchParams({}, { replace: true });
    }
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
        await forgotPassword(cleanEmail);
        setEmail(cleanEmail);
        setResetOtp('');
        setNewPassword('');
        setConfirmNewPassword('');
        setMode('reset');
        setStatusMessage(
          'If an active account matches that email address, we sent a 6-digit password reset code. Enter it below to set a new password.'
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
      if (mode === 'login') {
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
    mode === 'register'
      ? 'Create customer account'
      : mode === 'verify-email'
        ? 'Verify your email'
        : mode === 'forgot'
          ? 'Recover your password'
          : mode === 'reset'
            ? 'Enter reset code'
            : 'Sign in to your account';

  const headerSubtitle =
    mode === 'register'
      ? 'Manage upcoming London appointments, reschedules, and invoices.'
      : mode === 'verify-email'
        ? 'Enter the 6-digit verification code sent to your email to activate your session.'
        : mode === 'forgot'
          ? 'Enter your account email to receive a 6-digit password reset code.'
          : mode === 'reset'
            ? 'Enter the 6-digit OTP code from your email and choose a new password.'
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
                >
                  Sign In
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'register'}
                  className={`auth-mode-tab ${mode === 'register' ? 'active' : ''}`}
                  onClick={() => switchMode('register')}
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
                    placeholder="name@example.co.uk"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                  />
                </div>
              )}

              {(mode === 'login' || mode === 'register') && (
                <div className="field">
                  <div className="cluster-between">
                    <label className="label" htmlFor="auth-password">
                      Password
                    </label>
                    {mode === 'login' && (
                      <button
                        id="auth-forgot-password-link"
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: '0.15rem 0.4rem', fontSize: '0.8rem' }}
                        onClick={() => switchMode('forgot')}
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
                      mode === 'login' ? 'current-password' : 'new-password'
                    }
                    placeholder={
                      mode === 'login'
                        ? 'Enter your password'
                        : 'Minimum 12 characters'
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
                disabled={submitting}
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
                ) : (
                  <>
                    <span>
                      {mode === 'login' ? 'Sign In' : 'Create Account'}
                    </span>
                    <ArrowRight size={17} />
                  </>
                )}
              </button>

              {mode === 'verify-email' && (
                <div className="cluster-between" style={{ paddingTop: '0.25rem' }}>
                  <button
                    id="auth-back-to-login-btn"
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => switchMode('login')}
                  >
                    <ArrowLeft size={15} />
                    <span>Back to Sign In</span>
                  </button>

                  <button
                    id="auth-resend-verify-otp-btn"
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={handleResendVerificationCode}
                    disabled={resendingVerifyOtp}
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
                    >
                      <span>Request a new code</span>
                    </button>
                  )}
                </div>
              )}
            </form>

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
