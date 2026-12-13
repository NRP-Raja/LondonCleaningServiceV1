import { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  MailCheck,
  ShieldCheck,
  X
} from 'lucide-react';
import {
  changePassword,
  confirmEmailVerification,
  formatDateTime,
  requestEmailVerification
} from '../api/client.js';
import { useAuth } from '../context/AuthContext.jsx';

export default function AccountSecurityModal({ isOpen, onClose }) {
  const { user, updateUser, refreshUser } = useAuth();

  // Email verification state
  const [otpSent, setOtpSent] = useState(false);
  const [otp, setOtp] = useState('');
  const [sendingOtp, setSendingOtp] = useState(false);
  const [verifyingOtp, setVerifyingOtp] = useState(false);
  const [verifyError, setVerifyError] = useState('');
  const [verifyMessage, setVerifyMessage] = useState('');

  // Change password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState('');
  const [passwordMessage, setPasswordMessage] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    setVerifyError('');
    setVerifyMessage('');
    setPasswordError('');
    setPasswordMessage('');
    setOtp('');
    setOtpSent(false);
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return undefined;
    function handleKeyDown(e) {
      if (e.key === 'Escape') {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen || !user) {
    return null;
  }

  const isEmailVerified = Boolean(user.email_verified_at);

  async function handleSendVerificationOtp() {
    setVerifyError('');
    setVerifyMessage('');
    setSendingOtp(true);
    try {
      const res = await requestEmailVerification();
      if (res?.alreadyVerified) {
        await refreshUser();
        setOtpSent(false);
        setVerifyMessage('Your email address is already verified.');
        return;
      }
      setOtpSent(true);
      setVerifyMessage(
        'A 6-digit verification code has been sent to your email address.'
      );
    } catch (err) {
      setVerifyError(err.message || 'Unable to send verification code.');
    } finally {
      setSendingOtp(false);
    }
  }

  async function handleVerifyEmailSubmit(e) {
    e.preventDefault();
    setVerifyError('');
    setVerifyMessage('');

    const cleanOtp = otp.trim();
    if (!/^\d{6}$/.test(cleanOtp)) {
      setVerifyError('Please enter the 6-digit verification code.');
      return;
    }

    setVerifyingOtp(true);
    try {
      const res = await confirmEmailVerification(cleanOtp);
      if (res?.user) {
        updateUser(res.user);
      } else {
        await refreshUser();
      }
      setOtp('');
      setOtpSent(false);
      setVerifyMessage('Your email address is now verified.');
    } catch (err) {
      setVerifyError(err.message || 'Unable to verify email code.');
    } finally {
      setVerifyingOtp(false);
    }
  }

  async function handleChangePasswordSubmit(e) {
    e.preventDefault();
    setPasswordError('');
    setPasswordMessage('');

    if (!currentPassword) {
      setPasswordError('Please enter your current password.');
      return;
    }
    if (newPassword.length < 12) {
      setPasswordError('New password must be at least 12 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError('New password and confirmation do not match.');
      return;
    }
    if (newPassword === currentPassword) {
      setPasswordError(
        'New password must be different from your current password.'
      );
      return;
    }

    setChangingPassword(true);
    try {
      const res = await changePassword({ currentPassword, newPassword });
      if (res?.user) {
        updateUser(res.user);
      } else {
        await refreshUser();
      }
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPasswordMessage(
        'Password updated. Active sessions have been refreshed.'
      );
    } catch (err) {
      setPasswordError(err.message || 'Unable to update password.');
    } finally {
      setChangingPassword(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="account-security-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <span className="eyebrow-brass">Account Protection</span>
            <h3 id="account-security-modal-title">Account Security</h3>
          </div>
          <button
            id="security-modal-close-btn"
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onClose}
            aria-label="Close modal"
          >
            <X size={18} />
          </button>
        </div>

        <div className="modal-body stack-lg">
          {/* Email Verification Section */}
          <section className="card-subtle" aria-labelledby="security-email-heading">
            <div className="card-body stack-sm">
              <div className="cluster-between">
                <div className="cluster" style={{ gap: '0.5rem' }}>
                  <MailCheck size={17} className="text-forest" aria-hidden="true" />
                  <h4 id="security-email-heading">Email Verification</h4>
                </div>
                {isEmailVerified ? (
                  <span
                    id="security-email-verified-badge"
                    className="badge badge-success"
                  >
                    <CheckCircle2 size={13} aria-hidden="true" />
                    <span>Verified</span>
                  </span>
                ) : (
                  <span
                    id="security-email-unverified-badge"
                    className="badge badge-warning"
                  >
                    Unverified
                  </span>
                )}
              </div>

              <p className="text-sage" style={{ fontSize: '0.86rem' }}>
                Signed in as <strong>{user.email}</strong>
                {isEmailVerified && user.email_verified_at
                  ? ` · Verified ${formatDateTime(user.email_verified_at)}`
                  : ''}
              </p>

              {verifyError && (
                <div className="alert alert-error" role="alert">
                  <AlertCircle size={17} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{verifyError}</span>
                </div>
              )}

              {verifyMessage && (
                <div className="alert alert-success" role="status">
                  <CheckCircle2 size={17} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{verifyMessage}</span>
                </div>
              )}

              {!isEmailVerified && (
                <>
                  {!otpSent ? (
                    <div>
                      <button
                        id="security-send-verify-otp-btn"
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={handleSendVerificationOtp}
                        disabled={sendingOtp}
                      >
                        {sendingOtp
                          ? 'Sending Code...'
                          : 'Send Verification Code'}
                      </button>
                    </div>
                  ) : (
                    <form
                      id="security-verify-email-form"
                      className="stack-sm"
                      onSubmit={handleVerifyEmailSubmit}
                    >
                      <div className="field">
                        <label className="label" htmlFor="security-verify-otp-input">
                          6-Digit Verification Code
                        </label>
                        <input
                          id="security-verify-otp-input"
                          type="text"
                          inputMode="numeric"
                          pattern="\d{6}"
                          maxLength={6}
                          className="input tabular-nums"
                          placeholder="123456"
                          value={otp}
                          onChange={(e) =>
                            setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))
                          }
                          required
                        />
                      </div>

                      <div className="cluster">
                        <button
                          id="security-confirm-verify-btn"
                          type="submit"
                          className="btn btn-primary btn-sm"
                          disabled={verifyingOtp || otp.trim().length !== 6}
                        >
                          {verifyingOtp ? 'Verifying...' : 'Verify Email'}
                        </button>
                        <button
                          id="security-resend-verify-otp-btn"
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={handleSendVerificationOtp}
                          disabled={sendingOtp || verifyingOtp}
                        >
                          {sendingOtp ? 'Sending...' : 'Resend Code'}
                        </button>
                      </div>
                    </form>
                  )}
                </>
              )}
            </div>
          </section>

          {/* Change Password Section */}
          <section className="card-subtle" aria-labelledby="security-password-heading">
            <div className="card-body stack-md">
              <div className="cluster" style={{ gap: '0.5rem' }}>
                <KeyRound size={17} className="text-forest" aria-hidden="true" />
                <h4 id="security-password-heading">Change Password</h4>
              </div>

              {passwordError && (
                <div className="alert alert-error" role="alert">
                  <AlertCircle size={17} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{passwordError}</span>
                </div>
              )}

              {passwordMessage && (
                <div className="alert alert-success" role="status">
                  <CheckCircle2 size={17} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{passwordMessage}</span>
                </div>
              )}

              <form
                id="security-change-password-form"
                className="stack-sm"
                onSubmit={handleChangePasswordSubmit}
              >
                <div className="field">
                  <label className="label" htmlFor="security-current-password">
                    Current Password
                  </label>
                  <input
                    id="security-current-password"
                    type="password"
                    autoComplete="current-password"
                    className="input"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    required
                  />
                </div>

                <div className="field">
                  <label className="label" htmlFor="security-new-password">
                    New Password
                  </label>
                  <input
                    id="security-new-password"
                    type="password"
                    autoComplete="new-password"
                    minLength={12}
                    className="input"
                    placeholder="Minimum 12 characters"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    required
                  />
                  <span className="text-muted" style={{ fontSize: '0.78rem' }}>
                    Use at least 12 characters with mixed uppercase, lowercase,
                    numbers, or symbols. Changing your password revokes other
                    active sessions.
                  </span>
                </div>

                <div className="field">
                  <label className="label" htmlFor="security-confirm-password">
                    Confirm New Password
                  </label>
                  <input
                    id="security-confirm-password"
                    type="password"
                    autoComplete="new-password"
                    minLength={12}
                    className="input"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    required
                  />
                </div>

                <div>
                  <button
                    id="security-change-password-submit"
                    type="submit"
                    className="btn btn-primary"
                    disabled={changingPassword}
                  >
                    <ShieldCheck size={15} aria-hidden="true" />
                    <span>
                      {changingPassword ? 'Updating Password...' : 'Update Password'}
                    </span>
                  </button>
                </div>
              </form>
            </div>
          </section>
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onClose}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
