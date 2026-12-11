import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { AlertCircle, ArrowRight, ShieldCheck } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../api/client.js';
import DemoCredentialsHint from '../components/DemoCredentialsHint.jsx';
import { getDashboardPathForRole } from '../components/ProtectedRoute.jsx';

export default function LoginPage() {
  const { user, login, register } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();

  const initialMode =
    searchParams.get('mode') === 'register' ? 'register' : 'login';
  const [mode, setMode] = useState(initialMode);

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

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (user) {
      const target =
        location.state?.from?.pathname || getDashboardPathForRole(user.role);
      navigate(target, { replace: true });
    }
  }, [user, navigate, location.state]);

  function handleDemoSelect(acct) {
    setMode('login');
    setError('');
    setEmail(acct.email);
    setPassword(acct.password);
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');

    if (mode === 'register' && password.length < 12) {
      setError('Password must be at least 12 characters.');
      return;
    }

    setSubmitting(true);

    try {
      let signedInUser;
      if (mode === 'login') {
        signedInUser = await login(email.trim(), password);
      } else {
        signedInUser = await register({
          email: email.trim(),
          password,
          full_name: fullName.trim(),
          phone: phone.trim() || undefined,
          default_address: defaultAddress.trim() || undefined,
          default_postcode: defaultPostcode.trim() || undefined
        });

        // Only claim a guest booking when an explicit reference code was supplied
        const cleanGuestRef = guestRef.trim();
        if (cleanGuestRef) {
          try {
            await api.post('/api/auth/claim-guest', {
              reference_code: cleanGuestRef,
              email: email.trim()
            });
          } catch {
            // Non-blocking: customer can still claim from dashboard
          }
        }
      }

      const target =
        location.state?.from?.pathname ||
        getDashboardPathForRole(signedInUser.role);
      navigate(target, { replace: true });
    } catch (err) {
      setError(err.message || 'Unable to sign in. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="auth-page">
      <div className="auth-shell">
        <div className="auth-header">
          <span className="auth-eyebrow">Thames &amp; Mayfair Portal</span>
          <h1>
            {mode === 'login' ? 'Sign in to your account' : 'Create customer account'}
          </h1>
          <p className="text-sage">
            {mode === 'login'
              ? 'Access bookings, cleaner schedules, or Mayfair dispatch operations.'
              : 'Manage upcoming London appointments, reschedules, and invoices.'}
          </p>
        </div>

        <div className="card">
          <div className="card-body stack-md">
            <div className="auth-mode-tabs" role="tablist" aria-label="Authentication mode">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'login'}
                className={`auth-mode-tab ${mode === 'login' ? 'active' : ''}`}
                onClick={() => {
                  setMode('login');
                  setError('');
                }}
              >
                Sign In
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'register'}
                className={`auth-mode-tab ${mode === 'register' ? 'active' : ''}`}
                onClick={() => {
                  setMode('register');
                  setError('');
                }}
              >
                Register Customer
              </button>
            </div>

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

              <div className="field">
                <label className="label" htmlFor="auth-password">
                  Password
                </label>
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

              {mode === 'register' && (
                <div className="field">
                  <label className="label" htmlFor="auth-guest-ref">
                    Guest Booking Reference (Optional)
                  </label>
                  <input
                    id="auth-guest-ref"
                    type="text"
                    className="input"
                    placeholder="e.g. TMC-2026-1008 to link an existing booking"
                    value={guestRef}
                    onChange={(e) => setGuestRef(e.target.value)}
                  />
                </div>
              )}

              <button
                type="submit"
                className="btn btn-primary btn-lg btn-block"
                disabled={submitting}
              >
                {submitting ? (
                  'Please wait...'
                ) : (
                  <>
                    <span>
                      {mode === 'login' ? 'Sign In' : 'Create Account'}
                    </span>
                    <ArrowRight size={17} />
                  </>
                )}
              </button>
            </form>

            {(import.meta.env.DEV ||
              import.meta.env.VITE_ENABLE_DEMO_LOGIN === 'true') &&
              mode === 'login' && (
                <DemoCredentialsHint onSelect={handleDemoSelect} />
              )}
          </div>

          <div className="card-footer cluster text-sage" style={{ fontSize: '0.8rem' }}>
            <ShieldCheck size={15} className="text-forest" />
            <span>
              Protected by HTTP-only session cookies and role-isolated access control.
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
