import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  Clock,
  MapPin,
  Search,
  ShieldCheck,
  Sparkles,
  Star
} from 'lucide-react';
import { api, formatGBP } from '../api/client.js';
import { useAuth } from '../context/AuthContext.jsx';

const UK_POSTCODE_REGEX = /^[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}$/i;
const SAMPLE_POSTCODES = ['SW1A 1AA', 'W1U 4PR', 'E14 5AB', 'SW7 2AZ'];

function normalizeUkPostcode(raw) {
  const cleaned = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  if (cleaned.length <= 3) return cleaned;
  return `${cleaned.slice(0, -3)} ${cleaned.slice(-3)}`;
}

function formatDuration(mins) {
  const total = Number(mins || 0);
  const hours = Math.floor(total / 60);
  const rem = total % 60;
  if (!hours) return `${rem} mins`;
  if (!rem) return `${hours} hr${hours > 1 ? 's' : ''}`;
  return `${hours}h ${rem}m`;
}

function getServiceCategory(slug) {
  if (slug === 'office') return 'Commercial Workspace';
  if (slug === 'deep') return 'Seasonal Restoration';
  return 'Residential Care';
}

export default function HomePage() {
  const navigate = useNavigate();
  const { user } = useAuth();

  const [postcode, setPostcode] = useState('');
  const [postcodeError, setPostcodeError] = useState('');

  const [catalog, setCatalog] = useState({
    services: [],
    addons: [],
    policy: {
      freeCancelHours: 24,
      partialCancelHours: 12,
      partialRefundPercent: 50,
      minRescheduleHours: 12
    }
  });
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [catalogError, setCatalogError] = useState('');

  useEffect(() => {
    let active = true;
    async function loadCatalog() {
      try {
        const data = await api.get('/api/public/catalog');
        if (!active) return;
        setCatalog({
          services: Array.isArray(data?.services) ? data.services : [],
          addons: Array.isArray(data?.addons) ? data.addons : [],
          policy: data?.policy || catalog.policy
        });
      } catch (err) {
        if (!active) return;
        setCatalogError(
          err.message || 'Unable to load current London service pricing.'
        );
      } finally {
        if (active) setLoadingCatalog(false);
      }
    }
    loadCatalog();
    return () => {
      active = false;
    };
  }, []);

  function handlePostcodeSubmit(e) {
    e.preventDefault();
    const trimmed = postcode.trim();
    if (!trimmed) {
      setPostcodeError('Please enter a London or UK postcode (e.g. SW1A 1AA).');
      return;
    }
    if (!UK_POSTCODE_REGEX.test(trimmed)) {
      setPostcodeError(
        'Please enter a valid UK postcode format such as SW1A 1AA or W1U 4PR.'
      );
      return;
    }
    setPostcodeError('');
    const normalized = normalizeUkPostcode(trimmed);
    navigate(`/book?postcode=${encodeURIComponent(normalized)}`);
  }

  function handleChipClick(sample) {
    setPostcode(sample);
    setPostcodeError('');
    navigate(`/book?postcode=${encodeURIComponent(sample)}`);
  }

  const { services, addons, policy } = catalog;

  return (
    <div id="home-page">
      {/* Editorial London Split Hero */}
      <section className="hero-editorial">
        <div className="container">
          <div className="hero-split">
            <div className="hero-copy">
              <span className="eyebrow-brass">
                <Sparkles size={14} aria-hidden="true" />
                Mayfair · Belgravia · Marylebone · Canary Wharf
              </span>

              <h1 className="hero-title">
                Quietly meticulous care for London homes and studios.
              </h1>

              <p className="hero-subtitle">
                Book vetted, salaried Thames &amp; Mayfair specialists in minutes
                with instant GBP quoting, clear 20% VAT pricing, and real-time
                appointment tracking—no account required.
              </p>

              <form
                id="hero-postcode-form"
                className="postcode-check-card"
                onSubmit={handlePostcodeSubmit}
                noValidate
              >
                <label className="label" htmlFor="hero-postcode-input">
                  Check your London postcode for an instant quote
                </label>

                <div className="postcode-input-row">
                  <div className="postcode-input-wrap">
                    <MapPin
                      size={17}
                      className="postcode-input-icon"
                      aria-hidden="true"
                    />
                    <input
                      id="hero-postcode-input"
                      type="text"
                      className="postcode-input"
                      placeholder="e.g. SW1A 1AA"
                      value={postcode}
                      onChange={(e) => {
                        setPostcode(e.target.value);
                        if (postcodeError) setPostcodeError('');
                      }}
                      aria-describedby={
                        postcodeError ? 'hero-postcode-error' : undefined
                      }
                    />
                  </div>
                  <button
                    id="hero-postcode-submit"
                    type="submit"
                    className="btn btn-primary btn-lg"
                  >
                    <span>Book Now</span>
                    <ArrowRight size={17} aria-hidden="true" />
                  </button>
                </div>

                {postcodeError && (
                  <div
                    id="hero-postcode-error"
                    className="alert alert-error"
                    role="alert"
                    style={{ padding: '0.6rem 0.8rem' }}
                  >
                    <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
                    <span>{postcodeError}</span>
                  </div>
                )}

                <div className="postcode-quick-chips">
                  <span>Popular zones:</span>
                  {SAMPLE_POSTCODES.map((code) => (
                    <button
                      key={code}
                      type="button"
                      className="postcode-chip"
                      onClick={() => handleChipClick(code)}
                    >
                      {code}
                    </button>
                  ))}
                </div>
              </form>

              <div className="hero-actions-row">
                <Link
                  id="hero-guest-lookup-link"
                  to="/guest-lookup"
                  className="btn btn-secondary"
                >
                  <Search size={16} aria-hidden="true" />
                  <span>Manage Guest Booking</span>
                </Link>

                {user?.role === 'customer' ? (
                  <Link
                    id="hero-customer-dashboard-link"
                    to="/customer"
                    className="btn btn-ghost"
                  >
                    <span>Go to My Bookings</span>
                    <ArrowRight size={16} aria-hidden="true" />
                  </Link>
                ) : (
                  <Link
                    id="hero-login-link"
                    to="/login"
                    className="btn btn-ghost"
                  >
                    <span>Customer &amp; Staff Sign In</span>
                    <ArrowRight size={16} aria-hidden="true" />
                  </Link>
                )}
              </div>
            </div>

            <div className="hero-visual">
              <div className="hero-photo-frame">
                <img
                  src="/images/hero-london.jpg"
                  alt="Sunlit London townhouse drawing room prepared by Thames & Mayfair Cleaning"
                  className="hero-photo"
                />
              </div>
              <div className="hero-caption-bar">
                <span className="hero-caption-stat">
                  <Star size={16} className="text-brass" aria-hidden="true" />
                  <span>4.95 Avg Specialist Rating</span>
                </span>
                <span className="hero-caption-stat">
                  <ShieldCheck size={16} className="text-forest" aria-hidden="true" />
                  <span>DBS Checked &amp; Insured</span>
                </span>
                <span className="text-sage">Mon–Sat · 08:00–18:00</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Transparent London Service Catalog */}
      <section id="services-catalog-section" className="section">
        <div className="container">
          <div className="section-header-row">
            <div>
              <span className="eyebrow-brass">Transparent GBP Tariff</span>
              <h2>London Services &amp; Live Rates</h2>
              <p className="section-lead">
                Every appointment includes equipment, specialist surface care,
                and an itemized VAT invoice. Select a service to tailor room
                counts and extras.
              </p>
            </div>
            <Link to="/book" className="btn btn-brass">
              <span>Build Custom Quote</span>
              <ArrowRight size={16} aria-hidden="true" />
            </Link>
          </div>

          {loadingCatalog ? (
            <div className="loading-center" role="status" aria-live="polite">
              <div className="spinner" />
              <span>Loading London service catalog...</span>
            </div>
          ) : catalogError ? (
            <div className="alert alert-error" role="alert">
              <AlertCircle size={18} />
              <span>{catalogError}</span>
            </div>
          ) : (
            <>
              <div className="service-catalog-grid">
                {services.map((svc) => (
                  <article
                    key={svc.id}
                    id={`service-card-${svc.slug}`}
                    className="service-catalog-card"
                  >
                    <div>
                      <div className="service-card-top">
                        <div>
                          <span className="eyebrow-brass" style={{ fontSize: '0.68rem' }}>
                            {getServiceCategory(svc.slug)}
                          </span>
                          <h3 style={{ marginTop: '0.25rem' }}>{svc.name}</h3>
                        </div>
                        <div className="service-price-anchor">
                          <span className="service-price-from">Starting from</span>
                          <span className="service-price-figure tabular-nums">
                            {formatGBP(svc.base_price_pence)}
                          </span>
                        </div>
                      </div>

                      <p className="text-sage" style={{ fontSize: '0.92rem' }}>
                        {svc.description}
                      </p>

                      <div className="service-rate-list tabular-nums">
                        {svc.slug === 'office' ? (
                          <>
                            <span className="service-rate-item">
                              +{formatGBP(svc.per_100sqft_pence)} / 100 sq ft
                            </span>
                            <span className="service-rate-item">
                              +{formatGBP(svc.per_bathroom_pence)} / washroom
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="service-rate-item">
                              +{formatGBP(svc.per_bedroom_pence)} / bedroom
                            </span>
                            <span className="service-rate-item">
                              +{formatGBP(svc.per_bathroom_pence)} / bathroom
                            </span>
                          </>
                        )}
                        <span className="service-rate-item">
                          <Clock size={14} aria-hidden="true" />
                          Base {formatDuration(svc.base_duration_mins)}
                        </span>
                      </div>
                    </div>

                    <Link
                      id={`book-service-${svc.slug}`}
                      to={`/book?service=${encodeURIComponent(svc.slug)}`}
                      className="btn btn-primary btn-block"
                    >
                      <span>Select {svc.name}</span>
                      <ArrowRight size={16} aria-hidden="true" />
                    </Link>
                  </article>
                ))}
              </div>

              {addons.length > 0 && (
                <div style={{ marginTop: '2.5rem' }}>
                  <div className="cluster-between">
                    <div>
                      <h3>Optional Specialist Extras</h3>
                      <p className="text-sage" style={{ fontSize: '0.9rem', marginTop: '0.25rem' }}>
                        Add directly inside step one of your booking quote.
                      </p>
                    </div>
                  </div>

                  <div className="addons-preview-grid">
                    {addons.map((addon) => (
                      <div key={addon.id} className="addon-preview-pill">
                        <div className="addon-preview-head">
                          <strong style={{ fontSize: '0.92rem' }}>{addon.name}</strong>
                          <span className="text-forest tabular-nums" style={{ fontWeight: 700 }}>
                            +{formatGBP(addon.price_pence)}
                          </span>
                        </div>
                        <p className="text-sage" style={{ fontSize: '0.82rem' }}>
                          {addon.description}
                        </p>
                        <span className="text-muted" style={{ fontSize: '0.75rem' }}>
                          {addon.extra_duration_mins > 0
                            ? `+${addon.extra_duration_mins} mins estimated`
                            : 'Included within visit duration'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </section>

      {/* Cancellation & Reschedule Policy Clarity Strip */}
      <section id="policy-clarity-section" className="policy-strip-section">
        <div className="container">
          <div className="section-header-row" style={{ marginBottom: 0 }}>
            <div>
              <span className="policy-card-tag">Fair Notice Guarantee</span>
              <h2 style={{ marginTop: '0.35rem' }}>
                Clear Cancellation &amp; Rescheduling Terms
              </h2>
            </div>
            <Link to="/book" className="btn btn-brass">
              <span>Book With Confidence</span>
              <ArrowRight size={16} aria-hidden="true" />
            </Link>
          </div>

          <div className="policy-grid">
            <div className="policy-card">
              <span className="policy-card-tag">
                <CheckCircle2 size={14} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 6 }} />
                {policy.freeCancelHours}+ Hours Notice
              </span>
              <h3>100% Full Refund</h3>
              <p className="policy-card-copy">
                Plans change. Cancel at least {policy.freeCancelHours} hours
                before your scheduled London arrival time for a full, automated
                refund to your payment card.
              </p>
            </div>

            <div className="policy-card">
              <span className="policy-card-tag">
                <Clock size={14} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 6 }} />
                {policy.partialCancelHours}–{policy.freeCancelHours} Hours Notice
              </span>
              <h3>{policy.partialRefundPercent}% Partial Refund</h3>
              <p className="policy-card-copy">
                Cancellations made between {policy.partialCancelHours} and{' '}
                {policy.freeCancelHours} hours prior receive an automatic{' '}
                {policy.partialRefundPercent}% refund while compensating reserved
                specialist time.
              </p>
            </div>

            <div className="policy-card">
              <span className="policy-card-tag">
                <CalendarClock size={14} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 6 }} />
                {policy.minRescheduleHours}+ Hours Notice
              </span>
              <h3>Complimentary Rescheduling</h3>
              <p className="policy-card-copy">
                Move your appointment date or time window anytime up to{' '}
                {policy.minRescheduleHours} hours beforehand via your customer
                dashboard or guest reference lookup.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Secondary Guest Self-Service CTA */}
      <section className="section">
        <div className="container">
          <div className="guest-cta-band">
            <div className="stack-xs">
              <span className="eyebrow-brass">Guest Self-Service</span>
              <h3>Already booked without creating an account?</h3>
              <p className="text-sage" style={{ maxWidth: '58ch' }}>
                Enter your reference code (such as <strong>TMC-2026-1008</strong>)
                and email to view your assigned specialist, completion photos,
                or reschedule and cancel online.
              </p>
            </div>
            <div className="cluster">
              <Link
                id="bottom-guest-lookup-btn"
                to="/guest-lookup"
                className="btn btn-primary btn-lg"
              >
                <Search size={17} aria-hidden="true" />
                <span>Look Up Guest Booking</span>
              </Link>
              <Link
                to="/login?mode=register"
                className="btn btn-secondary btn-lg"
              >
                <span>Register Account</span>
              </Link>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
