import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  CreditCard,
  Lock,
  MapPin,
  ShieldCheck,
  Sparkles,
  UserCheck
} from 'lucide-react';
import {
  api,
  createIdempotencyKey,
  formatDate,
  formatGBP,
  getCheckoutStatus,
  getLondonDateDaysAhead,
  getLondonNowTimestamp,
  parseLondonDateTime
} from '../api/client.js';
import { useAuth } from '../context/AuthContext.jsx';

const UK_POSTCODE_REGEX = /^[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}$/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TIME_SLOTS = ['08:30', '09:30', '11:00', '13:00', '15:00'];

function normalizeUkPostcode(raw) {
  const cleaned = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  if (cleaned.length <= 3) return cleaned;
  return `${cleaned.slice(0, -3)} ${cleaned.slice(-3)}`;
}

function parseNonNegativeInt(raw, max) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return max !== undefined ? Math.min(max, parsed) : parsed;
}

function formatDuration(mins) {
  const total = Number(mins || 0);
  const hours = Math.floor(total / 60);
  const rem = total % 60;
  if (!hours) return `${rem} mins`;
  if (!rem) return `${hours} hr${hours > 1 ? 's' : ''}`;
  return `${hours}h ${rem}m`;
}

const STEPS = [
  { id: 1, label: 'Service & Size' },
  { id: 2, label: 'Address & Time' },
  { id: 3, label: 'Your Details' },
  { id: 4, label: 'Checkout' }
];

export default function BookingFlowPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { user } = useAuth();

  const initialPostcodeParam = searchParams.get('postcode') || '';
  const initialServiceParam = searchParams.get('service') || '';
  const checkoutQuery = searchParams.get('checkout') || '';
  const sessionIdQuery = searchParams.get('session_id') || '';

  const [step, setStep] = useState(1);
  const [catalog, setCatalog] = useState({
    services: [],
    addons: [],
    paymentMode: 'simulated',
    stripePublishableKey: null,
    policy: {
      freeCancelHours: 24,
      partialCancelHours: 12,
      partialRefundPercent: 50,
      minRescheduleHours: 12
    }
  });
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [catalogError, setCatalogError] = useState('');

  // Step 1 state
  const [serviceSlug, setServiceSlug] = useState(initialServiceParam || 'house');
  const [bedrooms, setBedrooms] = useState(
    initialServiceParam === 'office' ? 0 : 2
  );
  const [bathrooms, setBathrooms] = useState(2);
  const [squareFootage, setSquareFootage] = useState(
    initialServiceParam === 'office' ? 1500 : 0
  );
  const [selectedAddonSlugs, setSelectedAddonSlugs] = useState([]);

  // Live quote state
  const [quote, setQuote] = useState(null);
  const [quoteLoading, setQuoteLoading] = useState(false);

  // Step 2 state
  const minDate = useMemo(() => getLondonDateDaysAhead(1), []);
  const [addressLine1, setAddressLine1] = useState('');
  const [addressLine2, setAddressLine2] = useState('');
  const [city, setCity] = useState('London');
  const [postcode, setPostcode] = useState(
    initialPostcodeParam ? normalizeUkPostcode(initialPostcodeParam) : ''
  );
  const [scheduledDate, setScheduledDate] = useState(() =>
    getLondonDateDaysAhead(2)
  );
  const [scheduledTime, setScheduledTime] = useState('09:30');
  const [cleaningInstructions, setCleaningInstructions] = useState('');

  // Step 3 state (guest contact when not logged in)
  const [guestName, setGuestName] = useState('');
  const [guestEmail, setGuestEmail] = useState('');
  const [guestPhone, setGuestPhone] = useState('');

  // Step 4 state (simulated Stripe checkout)
  const [cardNumber, setCardNumber] = useState('');
  const [expiryMonth, setExpiryMonth] = useState('12');
  const [expiryYear, setExpiryYear] = useState('2028');
  const [cvc, setCvc] = useState('');

  const [stepError, setStepError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const checkoutIdempotencyKeyRef = useRef(null);
  const checkoutAttemptSignatureRef = useRef('');
  const [receipt, setReceipt] = useState(null);
  const [copiedRef, setCopiedRef] = useState(false);
  const [cancelledDismissed, setCancelledDismissed] = useState(false);
  const [checkoutPollNonce, setCheckoutPollNonce] = useState(0);
  const [checkoutStatusState, setCheckoutStatusState] = useState({
    phase: 'idle',
    data: null,
    error: ''
  });

  // Load catalog on mount
  useEffect(() => {
    let active = true;
    async function loadCatalog() {
      try {
        const data = await api.get('/api/public/catalog');
        if (!active) return;
        const services = Array.isArray(data?.services) ? data.services : [];
        const addons = Array.isArray(data?.addons) ? data.addons : [];
        setCatalog({
          services,
          addons,
          paymentMode: data?.paymentMode || 'simulated',
          stripePublishableKey: data?.stripePublishableKey || null,
          policy: data?.policy || catalog.policy
        });

        if (services.length > 0) {
          const matched = services.find((s) => s.slug === initialServiceParam);
          const chosen = matched ? matched.slug : services[0].slug;
          setServiceSlug(chosen);
          if (chosen === 'office') {
            setBedrooms(0);
            setSquareFootage((prev) => (prev > 0 ? prev : 1500));
          }
        }
      } catch (err) {
        if (!active) return;
        setCatalogError(err.message || 'Unable to load services catalog.');
      } finally {
        if (active) setLoadingCatalog(false);
      }
    }
    loadCatalog();
    return () => {
      active = false;
    };
  }, [initialServiceParam]);

  // Pre-fill logged-in customer address/postcode if empty
  useEffect(() => {
    if (user && user.role === 'customer') {
      if (!addressLine1 && user.default_address) {
        setAddressLine1(user.default_address);
      }
      if (!postcode && !initialPostcodeParam && user.default_postcode) {
        setPostcode(normalizeUkPostcode(user.default_postcode));
      }
    }
  }, [user, initialPostcodeParam]);

  // Dynamic live quote updates via POST /api/public/quote
  useEffect(() => {
    if (loadingCatalog || !serviceSlug || catalog.services.length === 0) return;

    let cancelled = false;
    const timer = setTimeout(async () => {
      setQuoteLoading(true);
      try {
        const res = await api.post('/api/public/quote', {
          serviceSlug,
          bedrooms: parseNonNegativeInt(bedrooms, 30),
          bathrooms: parseNonNegativeInt(bathrooms, 30),
          squareFootage: parseNonNegativeInt(squareFootage, 100000),
          addonSlugs: selectedAddonSlugs
        });
        if (!cancelled && res?.quote) {
          setQuote(res.quote);
        }
      } catch {
        // Keep previous quote visible while editing intermediate inputs
      } finally {
        if (!cancelled) setQuoteLoading(false);
      }
    }, 120);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    loadingCatalog,
    catalog.services.length,
    serviceSlug,
    bedrooms,
    bathrooms,
    squareFootage,
    selectedAddonSlugs
  ]);

  // Poll backend checkout status when returning from Stripe Checkout (?checkout=success&session_id=...)
  useEffect(() => {
    if (checkoutQuery !== 'success') {
      setCheckoutStatusState({ phase: 'idle', data: null, error: '' });
      return undefined;
    }

    if (!sessionIdQuery) {
      setCheckoutStatusState({
        phase: 'error',
        data: null,
        error:
          'Missing Stripe Checkout session identifier. Please look up your booking or try again.'
      });
      return undefined;
    }

    let active = true;
    let timerId = null;
    const MAX_ATTEMPTS = 20;
    const POLL_INTERVAL_MS = 1500;

    setCheckoutStatusState({ phase: 'polling', data: null, error: '' });

    async function poll(attempt = 1) {
      try {
        const res = await getCheckoutStatus(sessionIdQuery);
        if (!active) return;

        if (
          res?.settled === true ||
          res?.payment_status === 'succeeded' ||
          res?.booking_status === 'confirmed'
        ) {
          setCheckoutStatusState({ phase: 'settled', data: res, error: '' });
          return;
        }

        if (
          res?.payment_status === 'failed' ||
          res?.booking_status === 'cancelled'
        ) {
          setCheckoutStatusState({ phase: 'failed', data: res, error: '' });
          return;
        }

        if (attempt >= MAX_ATTEMPTS) {
          setCheckoutStatusState({ phase: 'timeout', data: res, error: '' });
          return;
        }

        timerId = setTimeout(() => poll(attempt + 1), POLL_INTERVAL_MS);
      } catch (err) {
        if (!active) return;
        setCheckoutStatusState({
          phase: 'error',
          data: null,
          error:
            err?.message ||
            'Unable to verify Stripe payment status. Please check your booking status.'
        });
      }
    }

    poll(1);

    return () => {
      active = false;
      if (timerId) clearTimeout(timerId);
    };
  }, [checkoutQuery, sessionIdQuery, checkoutPollNonce]);

  const paymentMode = catalog.paymentMode || 'simulated';
  const isSimulatedDevCheckout =
    import.meta.env.DEV && paymentMode === 'simulated';

  const activeService = useMemo(
    () => catalog.services.find((s) => s.slug === serviceSlug) || null,
    [catalog.services, serviceSlug]
  );

  function handleSelectService(slug) {
    setServiceSlug(slug);
    setStepError('');
    if (slug === 'office') {
      setBedrooms(0);
      setBathrooms((prev) => Math.max(1, prev));
      setSquareFootage((prev) => (prev > 0 ? prev : 1500));
    } else if (serviceSlug === 'office') {
      setBedrooms(2);
      setBathrooms((prev) => Math.max(1, prev));
      setSquareFootage(0);
    }
  }

  function toggleAddon(slug) {
    setSelectedAddonSlugs((prev) =>
      prev.includes(slug) ? prev.filter((item) => item !== slug) : [...prev, slug]
    );
  }

  function validateStep(targetStep) {
    if (targetStep === 1) {
      if (!activeService) {
        return 'Please choose a cleaning service.';
      }
      if (
        !Number.isInteger(Number(bedrooms)) ||
        !Number.isInteger(Number(bathrooms)) ||
        !Number.isInteger(Number(squareFootage))
      ) {
        return 'Bedrooms, bathrooms, and floor area must be whole numbers.';
      }
      if (activeService.slug === 'office' && Number(squareFootage) < 200) {
        return 'Please enter office floor area (minimum 200 sq ft).';
      }
      return '';
    }

    if (targetStep === 2) {
      if (!addressLine1.trim()) {
        return 'Please enter your street address (line 1).';
      }
      if (!UK_POSTCODE_REGEX.test(postcode.trim())) {
        return 'Please enter a valid UK postcode (e.g., SW1A 1AA).';
      }
      if (!scheduledDate) {
        return 'Please select a preferred cleaning date.';
      }
      const chosenDateTime = parseLondonDateTime(scheduledDate, scheduledTime);
      if (!chosenDateTime) {
        return 'Please select a valid London appointment date and time.';
      }
      if (
        scheduledDate < getLondonDateDaysAhead(1) ||
        chosenDateTime.getTime() <= getLondonNowTimestamp()
      ) {
        return 'Please select an appointment date and time in the future (London time).';
      }
      return '';
    }

    if (targetStep === 3) {
      if (user && user.role === 'customer') {
        return '';
      }
      if (!guestName.trim()) {
        return 'Please enter your full name.';
      }
      if (!EMAIL_REGEX.test(guestEmail.trim())) {
        return 'Please enter a valid email address for your booking confirmation.';
      }
      if (!guestPhone.trim()) {
        return 'Please enter a UK contact phone number.';
      }
      return '';
    }

    return '';
  }

  function handleNext() {
    const err = validateStep(step);
    if (err) {
      setStepError(err);
      return;
    }
    if (step === 2) {
      setPostcode(normalizeUkPostcode(postcode));
    }
    setStepError('');
    setStep((prev) => Math.min(4, prev + 1));
  }

  function handleBack() {
    setStepError('');
    setStep((prev) => Math.max(1, prev - 1));
  }

  const fillTestCard = import.meta.env.DEV
    ? (type) => {
        setStepError('');
        if (type === 'visa') {
          setCardNumber('4242 4242 4242 4242');
          setExpiryMonth('12');
          setExpiryYear('2028');
          setCvc('424');
        } else {
          setCardNumber('4000 0000 0000 0002');
          setExpiryMonth('12');
          setExpiryYear('2028');
          setCvc('424');
        }
      }
    : null;

  async function handleCheckoutSubmit(e) {
    e.preventDefault();
    if (submittingRef.current) return;
    setStepError('');

    // Validate earlier steps just in case
    for (const s of [1, 2, 3]) {
      const err = validateStep(s);
      if (err) {
        setStepError(err);
        return;
      }
    }

    let cardPayload = {};
    let cardLast4ForSignature = 'stripe';

    if (import.meta.env.DEV && paymentMode === 'simulated') {
      const digits = cardNumber.replace(/\D/g, '');
      if (digits.length < 13 || digits.length > 19) {
        setStepError('Please enter a valid 13 to 19 digit card number.');
        return;
      }
      if (!/^\d{3,4}$/.test(cvc.trim())) {
        setStepError('Please enter a valid 3 or 4 digit CVC.');
        return;
      }
      cardLast4ForSignature = digits.slice(-4);
      cardPayload = {
        cardNumber: digits,
        expiryMonth: Number(expiryMonth),
        expiryYear: Number(expiryYear),
        cvc: cvc.trim()
      };
    }

    submittingRef.current = true;
    setSubmitting(true);
    try {
      const normalizedPostcode = normalizeUkPostcode(postcode);
      const isLoggedCustomer = Boolean(user && user.role === 'customer');

      const attemptSignature = JSON.stringify({
        serviceId: activeService.id,
        serviceSlug: activeService.slug,
        bedrooms: parseNonNegativeInt(bedrooms, 30),
        bathrooms: parseNonNegativeInt(bathrooms, 30),
        squareFootage: parseNonNegativeInt(squareFootage, 100000),
        addonSlugs: [...selectedAddonSlugs].sort(),
        addressLine1: addressLine1.trim(),
        addressLine2: addressLine2.trim(),
        city: city.trim() || 'London',
        postcode: normalizedPostcode,
        scheduledDate,
        scheduledTime,
        cleaningInstructions: cleaningInstructions.trim(),
        customerId: isLoggedCustomer ? user.id : null,
        guestName: isLoggedCustomer ? '' : guestName.trim(),
        guestEmail: isLoggedCustomer ? '' : guestEmail.trim().toLowerCase(),
        guestPhone: isLoggedCustomer ? '' : guestPhone.trim(),
        paymentMode,
        cardLast4: cardLast4ForSignature,
        ...(import.meta.env.DEV && paymentMode === 'simulated'
          ? {
              expiryMonth: Number(expiryMonth),
              expiryYear: Number(expiryYear)
            }
          : {})
      });

      if (
        !checkoutIdempotencyKeyRef.current ||
        checkoutAttemptSignatureRef.current !== attemptSignature
      ) {
        checkoutIdempotencyKeyRef.current = createIdempotencyKey();
        checkoutAttemptSignatureRef.current = attemptSignature;
      }
      const idempotencyKey = checkoutIdempotencyKeyRef.current;

      const payload = {
        serviceId: activeService.id,
        serviceSlug: activeService.slug,
        bedrooms: parseNonNegativeInt(bedrooms, 30),
        bathrooms: parseNonNegativeInt(bathrooms, 30),
        squareFootage: parseNonNegativeInt(squareFootage, 100000),
        addonSlugs: selectedAddonSlugs,
        addressLine1: addressLine1.trim(),
        addressLine2: addressLine2.trim(),
        city: city.trim() || 'London',
        postcode: normalizedPostcode,
        scheduledDate,
        scheduledTime,
        cleaningInstructions: cleaningInstructions.trim(),
        ...(isLoggedCustomer
          ? {}
          : {
              guestName: guestName.trim(),
              guestEmail: guestEmail.trim().toLowerCase(),
              guestPhone: guestPhone.trim()
            }),
        ...cardPayload
      };

      const data = await api.post('/api/public/bookings', payload, {
        headers: { 'Idempotency-Key': idempotencyKey }
      });
      checkoutIdempotencyKeyRef.current = null;
      checkoutAttemptSignatureRef.current = '';

      if (data?.checkoutUrl) {
        window.location.assign(data.checkoutUrl);
        return;
      }

      setReceipt(data);
    } catch (err) {
      if (
        err?.status === 402 ||
        err?.code === 'CARD_DECLINED' ||
        err?.code === 'IDEMPOTENCY_KEY_CONFLICT'
      ) {
        checkoutIdempotencyKeyRef.current = null;
        checkoutAttemptSignatureRef.current = '';
      }
      setStepError(
        err.message || 'Payment could not be completed. Please review your details and try again.'
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  async function copyReference(refCode = receipt?.booking?.reference_code) {
    if (!refCode) return;
    try {
      await navigator.clipboard.writeText(refCode);
      setCopiedRef(true);
      setTimeout(() => setCopiedRef(false), 2000);
    } catch {
      // Clipboard fallback not needed
    }
  }

  function resetBookingFlow() {
    checkoutIdempotencyKeyRef.current = null;
    checkoutAttemptSignatureRef.current = '';
    setReceipt(null);
    setStep(1);
    setStepError('');
    setCardNumber('');
    setCvc('');
    setCancelledDismissed(true);
    if (checkoutQuery || sessionIdQuery) {
      setSearchParams({}, { replace: true });
    }
  }

  if (loadingCatalog) {
    return (
      <div className="page-shell">
        <div className="container">
          <div className="loading-center" role="status" aria-live="polite">
            <div className="spinner" />
            <span>Preparing London booking configurator...</span>
          </div>
        </div>
      </div>
    );
  }

  if (catalogError) {
    return (
      <div className="page-shell">
        <div className="container">
          <div className="alert alert-error" role="alert">
            <AlertCircle size={18} />
            <span>{catalogError}</span>
          </div>
        </div>
      </div>
    );
  }

  if (checkoutQuery === 'success') {
    const statusData = checkoutStatusState.data;
    const refCode = statusData?.reference_code || '';
    const isLoggedCustomer = Boolean(user && user.role === 'customer');

    return (
      <div className="page-shell" id="stripe-checkout-status-view">
        <div className="container">
          <div className="receipt-shell">
            <div className="card">
              <div className="card-header">
                <div className="cluster">
                  {checkoutStatusState.phase === 'settled' ? (
                    <CheckCircle2 size={24} className="text-forest" aria-hidden="true" />
                  ) : checkoutStatusState.phase === 'failed' ||
                    checkoutStatusState.phase === 'error' ? (
                    <AlertCircle size={24} className="text-danger" aria-hidden="true" />
                  ) : (
                    <Clock size={24} className="text-brass" aria-hidden="true" />
                  )}
                  <div>
                    <span className="eyebrow-brass">Stripe Checkout Verification</span>
                    <h2>
                      {checkoutStatusState.phase === 'settled'
                        ? 'Your London clean is confirmed'
                        : checkoutStatusState.phase === 'failed'
                          ? 'Payment could not be confirmed'
                          : checkoutStatusState.phase === 'error'
                            ? 'Unable to verify checkout session'
                            : 'Verifying your Stripe payment'}
                    </h2>
                  </div>
                </div>
                {checkoutStatusState.phase === 'settled' && (
                  <span className="badge badge-confirmed">Paid &amp; Confirmed</span>
                )}
              </div>

              <div className="card-body stack-md">
                {checkoutStatusState.phase === 'polling' && (
                  <div className="loading-center" role="status" aria-live="polite">
                    <div className="spinner" />
                    <span>
                      Confirming payment settlement with Stripe webhook...
                    </span>
                  </div>
                )}

                {checkoutStatusState.phase === 'settled' && (
                  <>
                    {refCode && (
                      <div className="receipt-ref-banner">
                        <div>
                          <span className="booking-detail-label">Booking Reference</span>
                          <div id="checkout-reference-code" className="receipt-ref-code">
                            {refCode}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => copyReference(refCode)}
                        >
                          {copiedRef ? <Check size={15} /> : <Copy size={15} />}
                          <span>{copiedRef ? 'Copied' : 'Copy Reference'}</span>
                        </button>
                      </div>
                    )}

                    <div className="alert alert-success" role="status">
                      <ShieldCheck size={18} style={{ flexShrink: 0, marginTop: 2 }} />
                      <span>
                        Payment verified ({statusData?.payment_status || 'succeeded'}).{' '}
                        {isLoggedCustomer
                          ? 'Your appointment is now visible in your Customer Dashboard.'
                          : refCode
                            ? `Keep your reference code ${refCode} to track, reschedule, or claim your booking anytime.`
                            : 'Your booking has been confirmed.'}
                      </span>
                    </div>
                  </>
                )}

                {checkoutStatusState.phase === 'failed' && (
                  <div className="alert alert-error" role="alert">
                    <AlertCircle size={18} style={{ flexShrink: 0, marginTop: 2 }} />
                    <span>
                      Payment status is{' '}
                      <strong>{statusData?.payment_status || 'failed'}</strong>
                      {refCode ? ` for booking ${refCode}` : ''}. No confirmed
                      reservation has been scheduled.
                    </span>
                  </div>
                )}

                {checkoutStatusState.phase === 'timeout' && (
                  <div className="alert alert-warning" role="status">
                    <Clock size={18} style={{ flexShrink: 0, marginTop: 2 }} />
                    <span>
                      Your Stripe session is still awaiting final webhook
                      confirmation
                      {refCode ? ` (Reference: ${refCode})` : ''}. You can refresh
                      status now or check Guest Lookup shortly.
                    </span>
                  </div>
                )}

                {checkoutStatusState.phase === 'error' && (
                  <div className="alert alert-error" role="alert">
                    <AlertCircle size={18} style={{ flexShrink: 0, marginTop: 2 }} />
                    <span>{checkoutStatusState.error}</span>
                  </div>
                )}
              </div>

              <div className="card-footer cluster-between">
                <div className="cluster">
                  {checkoutStatusState.phase === 'settled' && isLoggedCustomer && (
                    <Link to="/customer" className="btn btn-primary btn-lg">
                      <span>View in Customer Dashboard</span>
                      <ArrowRight size={17} />
                    </Link>
                  )}

                  {checkoutStatusState.phase === 'settled' && !isLoggedCustomer && (
                    <Link
                      to="/guest-lookup"
                      state={refCode ? { referenceCode: refCode } : undefined}
                      className="btn btn-primary btn-lg"
                    >
                      <span>Manage Guest Booking</span>
                      <ArrowRight size={17} />
                    </Link>
                  )}

                  {(checkoutStatusState.phase === 'timeout' ||
                    checkoutStatusState.phase === 'error') &&
                    sessionIdQuery && (
                      <button
                        id="checkout-retry-status-btn"
                        type="button"
                        className="btn btn-primary"
                        onClick={() => setCheckoutPollNonce((n) => n + 1)}
                      >
                        Check Status Again
                      </button>
                    )}

                  {checkoutStatusState.phase !== 'settled' && refCode && (
                    <Link
                      to="/guest-lookup"
                      state={{ referenceCode: refCode }}
                      className="btn btn-secondary"
                    >
                      <span>Open Guest Lookup</span>
                    </Link>
                  )}
                </div>

                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={resetBookingFlow}
                >
                  {checkoutStatusState.phase === 'settled'
                    ? 'Book Another Clean'
                    : 'Start New Booking'}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (receipt?.booking) {
    const confirmed = receipt.booking;
    const isLoggedCustomer = Boolean(user && user.role === 'customer');
    const guestLookupState = {
      referenceCode: confirmed.reference_code,
      email: confirmed.guest_email || guestEmail.trim()
    };

    return (
      <div className="page-shell" id="booking-receipt-view">
        <div className="container">
          <div className="receipt-shell">
            <div className="card">
              <div className="card-header">
                <div className="cluster">
                  <CheckCircle2 size={24} className="text-forest" aria-hidden="true" />
                  <div>
                    <span className="eyebrow-brass">Booking Confirmed</span>
                    <h2>Your London clean is reserved</h2>
                  </div>
                </div>
                <span className="badge badge-confirmed">Paid &amp; Confirmed</span>
              </div>

              <div className="card-body stack-md">
                <div className="receipt-ref-banner">
                  <div>
                    <span className="booking-detail-label">Booking Reference</span>
                    <div id="receipt-reference-code" className="receipt-ref-code">
                      {confirmed.reference_code}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={copyReference}
                  >
                    {copiedRef ? <Check size={15} /> : <Copy size={15} />}
                    <span>{copiedRef ? 'Copied' : 'Copy Reference'}</span>
                  </button>
                </div>

                <div className="customer-booking-cols">
                  <div className="booking-detail-block">
                    <span className="booking-detail-label">Service</span>
                    <strong>{confirmed.service_name}</strong>
                    <span className="text-sage">
                      {confirmed.service_slug === 'office'
                        ? `${confirmed.square_footage} sq ft · ${confirmed.bathrooms} washroom(s)`
                        : `${confirmed.bedrooms} bed · ${confirmed.bathrooms} bath`}
                    </span>
                  </div>

                  <div className="booking-detail-block">
                    <span className="booking-detail-label">Appointment</span>
                    <strong>{formatDate(confirmed.scheduled_date)}</strong>
                    <span className="text-sage">
                      {confirmed.scheduled_time} London time ({formatDuration(confirmed.estimated_duration_mins)})
                    </span>
                  </div>

                  <div className="booking-detail-block">
                    <span className="booking-detail-label">Payment Receipt</span>
                    <strong className="tabular-nums">
                      {formatGBP(confirmed.total_price_pence)}
                    </strong>
                    <span className="text-sage">
                      {confirmed.card_last4
                        ? `${confirmed.card_brand || 'Card'} •••• ${confirmed.card_last4}`
                        : confirmed.card_brand || 'Stripe Checkout'}
                    </span>
                  </div>
                </div>

                <div className="booking-detail-block">
                  <span className="booking-detail-label">London Property</span>
                  <span>
                    {confirmed.address_line1}
                    {confirmed.address_line2 ? `, ${confirmed.address_line2}` : ''},{' '}
                    {confirmed.city} <strong>{confirmed.postcode}</strong>
                  </span>
                </div>

                {Array.isArray(confirmed.addons) && confirmed.addons.length > 0 && (
                  <div className="addons-pill-row">
                    {confirmed.addons.map((a) => (
                      <span key={a.id || a.slug} className="addon-chip">
                        {a.name} ({formatGBP(a.price_pence)})
                      </span>
                    ))}
                  </div>
                )}

                <div className="alert alert-info">
                  <ShieldCheck size={18} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>
                    {isLoggedCustomer
                      ? 'This appointment has been saved to your Customer Dashboard where you can track your cleaner or reschedule.'
                      : `Keep your reference code ${confirmed.reference_code} and email (${confirmed.guest_email}) to manage, reschedule, or claim this booking anytime.`}
                  </span>
                </div>
              </div>

              <div className="card-footer cluster-between">
                {isLoggedCustomer ? (
                  <Link
                    id="receipt-dashboard-link"
                    to="/customer"
                    className="btn btn-primary btn-lg"
                  >
                    <span>View in Customer Dashboard</span>
                    <ArrowRight size={17} />
                  </Link>
                ) : (
                  <div className="cluster">
                    <Link
                      id="receipt-guest-lookup-link"
                      to="/guest-lookup"
                      state={guestLookupState}
                      className="btn btn-primary btn-lg"
                    >
                      <span>Manage Guest Booking</span>
                      <ArrowRight size={17} />
                    </Link>
                    <Link
                      to="/login?mode=register"
                      state={guestLookupState}
                      className="btn btn-secondary"
                    >
                      <span>Create Account &amp; Save</span>
                    </Link>
                  </div>
                )}

                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={resetBookingFlow}
                >
                  Book Another Clean
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page-shell" id="booking-flow-page">
      <div className="container">
        <div className="booking-flow-header">
          <span className="eyebrow-brass">Guided London Reservation</span>
          <h1>Configure &amp; Book Your Clean</h1>
          <p className="text-sage" style={{ marginTop: '0.35rem' }}>
            Live itemized GBP pricing updated instantaneously as you tailor rooms
            and specialist extras.
          </p>
        </div>

        {checkoutQuery === 'cancelled' && !cancelledDismissed && (
          <div
            id="stripe-checkout-cancelled-banner"
            className="alert alert-warning"
            role="status"
            style={{ marginBottom: '1.25rem' }}
          >
            <AlertCircle size={18} style={{ flexShrink: 0, marginTop: 2 }} />
            <div className="cluster-between" style={{ width: '100%' }}>
              <span>
                Stripe Checkout was cancelled before payment completed. No charge
                was taken — you can review your booking and try again.
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setCancelledDismissed(true);
                  setSearchParams({}, { replace: true });
                }}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* 4-Step Progress Bar */}
        <nav className="wizard-stepper" aria-label="Booking progress">
          {STEPS.map((item) => {
            const isActive = step === item.id;
            const isCompleted = step > item.id;
            return (
              <button
                key={item.id}
                id={`wizard-step-${item.id}`}
                type="button"
                className={`wizard-step-btn ${isActive ? 'active' : ''} ${
                  isCompleted ? 'completed' : ''
                }`}
                disabled={item.id > step}
                onClick={() => {
                  if (item.id < step) {
                    setStepError('');
                    setStep(item.id);
                  }
                }}
              >
                <span className="wizard-step-num">
                  {isCompleted ? <Check size={14} /> : item.id}
                </span>
                <span className="wizard-step-label">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="booking-layout">
          {/* Left Main Step Card */}
          <div className="card">
            <div className="card-header">
              <div>
                <span className="eyebrow-brass">Step {step} of 4</span>
                <h2>{STEPS[step - 1].label}</h2>
              </div>
              {postcode && UK_POSTCODE_REGEX.test(postcode) && (
                <span className="badge badge-info">
                  <MapPin size={12} />
                  {normalizeUkPostcode(postcode)}
                </span>
              )}
            </div>

            <div className="card-body stack-lg">
              {stepError && (
                <div id="booking-step-error" className="alert alert-error" role="alert">
                  <AlertCircle size={18} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{stepError}</span>
                </div>
              )}

              {/* STEP 1: SERVICE, SIZING & ADD-ONS */}
              {step === 1 && (
                <div className="stack-lg">
                  <div className="stack-sm">
                    <label className="label">1. Select Cleaning Service</label>
                    <div className="service-select-grid">
                      {catalog.services.map((svc) => {
                        const selected = svc.slug === serviceSlug;
                        return (
                          <button
                            key={svc.id}
                            id={`select-service-${svc.slug}`}
                            type="button"
                            aria-pressed={selected}
                            className={`service-option-card ${
                              selected ? 'selected' : ''
                            }`}
                            onClick={() => handleSelectService(svc.slug)}
                          >
                            <div className="cluster-between">
                              <strong>{svc.name}</strong>
                              <span className="text-forest tabular-nums" style={{ fontWeight: 700 }}>
                                {formatGBP(svc.base_price_pence)}
                              </span>
                            </div>
                            <p className="text-sage" style={{ fontSize: '0.82rem' }}>
                              {svc.description}
                            </p>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="stack-sm">
                    <label className="label">2. Property Sizing</label>

                    {serviceSlug === 'office' ? (
                      <div className="sizing-controls-grid">
                        <div className="field">
                          <label className="label" htmlFor="booking-sqft-input">
                            Office Area (sq ft)
                          </label>
                          <input
                            id="booking-sqft-input"
                            type="number"
                            inputMode="numeric"
                            min={200}
                            max={25000}
                            step="1"
                            className="input tabular-nums"
                            value={squareFootage}
                            onChange={(e) =>
                              setSquareFootage(parseNonNegativeInt(e.target.value, 25000))
                            }
                          />
                          <div className="qa-card-pills" style={{ marginTop: '0.35rem' }}>
                            {[800, 1500, 2500, 4000].map((val) => (
                              <button
                                key={val}
                                type="button"
                                className="qa-pill-btn"
                                onClick={() => setSquareFootage(val)}
                              >
                                {val} sq ft
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="field">
                          <span className="label">Washrooms / Bathrooms</span>
                          <div className="stepper-box">
                            <button
                              id="bathrooms-minus"
                              type="button"
                              className="stepper-btn"
                              disabled={bathrooms <= 1}
                              onClick={() =>
                                setBathrooms((b) => Math.max(1, b - 1))
                              }
                              aria-label="Decrease washrooms"
                            >
                              -
                            </button>
                            <span className="stepper-value tabular-nums">
                              {bathrooms}
                            </span>
                            <button
                              id="bathrooms-plus"
                              type="button"
                              className="stepper-btn"
                              disabled={bathrooms >= 12}
                              onClick={() =>
                                setBathrooms((b) => Math.min(12, b + 1))
                              }
                              aria-label="Increase washrooms"
                            >
                              +
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="sizing-controls-grid">
                        <div className="field">
                          <span className="label">Bedrooms</span>
                          <div className="stepper-box">
                            <button
                              id="bedrooms-minus"
                              type="button"
                              className="stepper-btn"
                              disabled={bedrooms <= 0}
                              onClick={() =>
                                setBedrooms((b) => Math.max(0, b - 1))
                              }
                              aria-label="Decrease bedrooms"
                            >
                              -
                            </button>
                            <span
                              id="bedrooms-value"
                              className="stepper-value tabular-nums"
                            >
                              {bedrooms}
                            </span>
                            <button
                              id="bedrooms-plus"
                              type="button"
                              className="stepper-btn"
                              disabled={bedrooms >= 10}
                              onClick={() =>
                                setBedrooms((b) => Math.min(10, b + 1))
                              }
                              aria-label="Increase bedrooms"
                            >
                              +
                            </button>
                          </div>
                        </div>

                        <div className="field">
                          <span className="label">Bathrooms</span>
                          <div className="stepper-box">
                            <button
                              id="bathrooms-minus"
                              type="button"
                              className="stepper-btn"
                              disabled={bathrooms <= 1}
                              onClick={() =>
                                setBathrooms((b) => Math.max(1, b - 1))
                              }
                              aria-label="Decrease bathrooms"
                            >
                              -
                            </button>
                            <span
                              id="bathrooms-value"
                              className="stepper-value tabular-nums"
                            >
                              {bathrooms}
                            </span>
                            <button
                              id="bathrooms-plus"
                              type="button"
                              className="stepper-btn"
                              disabled={bathrooms >= 8}
                              onClick={() =>
                                setBathrooms((b) => Math.min(8, b + 1))
                              }
                              aria-label="Increase bathrooms"
                            >
                              +
                            </button>
                          </div>
                        </div>

                        <div className="field field-span-2">
                          <label className="label" htmlFor="booking-sqft-input">
                            Approx. Floor Area in sq ft (Optional)
                          </label>
                          <input
                            id="booking-sqft-input"
                            type="number"
                            inputMode="numeric"
                            min={0}
                            max={20000}
                            step="1"
                            className="input tabular-nums"
                            placeholder="0 (leave 0 for standard bedroom pricing)"
                            value={squareFootage}
                            onChange={(e) =>
                              setSquareFootage(parseNonNegativeInt(e.target.value, 20000))
                            }
                          />
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="stack-sm">
                    <label className="label">3. Optional Add-Ons</label>
                    <div className="addons-select-grid">
                      {catalog.addons.map((addon) => {
                        const selected = selectedAddonSlugs.includes(addon.slug);
                        return (
                          <button
                            key={addon.id}
                            id={`addon-toggle-${addon.slug}`}
                            type="button"
                            aria-pressed={selected}
                            className={`addon-toggle-card ${
                              selected ? 'selected' : ''
                            }`}
                            onClick={() => toggleAddon(addon.slug)}
                          >
                            <div className="stack-xs">
                              <strong style={{ fontSize: '0.88rem' }}>
                                {addon.name}
                              </strong>
                              <span className="text-sage" style={{ fontSize: '0.78rem' }}>
                                {addon.description}
                              </span>
                            </div>
                            <div style={{ textAlign: 'right', flexShrink: 0 }}>
                              <strong className="text-forest tabular-nums" style={{ fontSize: '0.88rem' }}>
                                +{formatGBP(addon.price_pence)}
                              </strong>
                              {addon.extra_duration_mins > 0 && (
                                <div className="text-muted" style={{ fontSize: '0.72rem' }}>
                                  +{addon.extra_duration_mins}m
                                </div>
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}

              {/* STEP 2: ADDRESS & SCHEDULE */}
              {step === 2 && (
                <div className="stack-md">
                  <div className="form-grid">
                    <div className="field field-span-2">
                      <label className="label" htmlFor="booking-address-1">
                        London Street Address *
                      </label>
                      <input
                        id="booking-address-1"
                        type="text"
                        className="input"
                        placeholder="e.g. 14 Belgrave Square"
                        value={addressLine1}
                        onChange={(e) => setAddressLine1(e.target.value)}
                        required
                      />
                    </div>

                    <div className="field">
                      <label className="label" htmlFor="booking-address-2">
                        Flat / Floor / Suite (Optional)
                      </label>
                      <input
                        id="booking-address-2"
                        type="text"
                        className="input"
                        placeholder="e.g. Garden Flat 2B"
                        value={addressLine2}
                        onChange={(e) => setAddressLine2(e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label className="label" htmlFor="booking-city">
                        City
                      </label>
                      <input
                        id="booking-city"
                        type="text"
                        className="input"
                        value={city}
                        onChange={(e) => setCity(e.target.value)}
                      />
                    </div>

                    <div className="field">
                      <label className="label" htmlFor="booking-postcode">
                        UK Postcode *
                      </label>
                      <input
                        id="booking-postcode"
                        type="text"
                        className="input"
                        placeholder="SW1A 1AA"
                        value={postcode}
                        onChange={(e) => setPostcode(e.target.value)}
                        onBlur={() => {
                          if (UK_POSTCODE_REGEX.test(postcode.trim())) {
                            setPostcode(normalizeUkPostcode(postcode));
                          }
                        }}
                        required
                      />
                    </div>

                    <div className="field">
                      <label className="label" htmlFor="booking-date">
                        Preferred Date (London time) *
                      </label>
                      <input
                        id="booking-date"
                        type="date"
                        className="input"
                        min={minDate}
                        value={scheduledDate}
                        onChange={(e) => setScheduledDate(e.target.value)}
                        required
                      />
                    </div>
                  </div>

                  <div className="field">
                    <span className="label">Preferred Arrival Slot (Europe/London) *</span>
                    <div className="time-slots-grid" role="group" aria-label="Preferred arrival times">
                      {TIME_SLOTS.map((slot) => {
                        const selected = scheduledTime === slot;
                        return (
                          <button
                            key={slot}
                            id={`time-slot-${slot.replace(':', '-')}`}
                            type="button"
                            aria-pressed={selected}
                            className={`time-slot-btn tabular-nums ${
                              selected ? 'selected' : ''
                            }`}
                            onClick={() => setScheduledTime(slot)}
                          >
                            {slot}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="field">
                    <label className="label" htmlFor="booking-instructions">
                      Access &amp; Cleaning Instructions
                    </label>
                    <textarea
                      id="booking-instructions"
                      className="textarea"
                      placeholder="Concierge key details, entry intercom code, delicate marble/brass notes, or priority rooms..."
                      value={cleaningInstructions}
                      onChange={(e) => setCleaningInstructions(e.target.value)}
                    />
                  </div>
                </div>
              )}

              {/* STEP 3: CUSTOMER VS GUEST DETAILS */}
              {step === 3 && (
                <div className="stack-md">
                  {user && user.role === 'customer' ? (
                    <div className="card-subtle">
                      <div className="card-body stack-sm">
                        <div className="cluster">
                          <UserCheck size={20} className="text-forest" />
                          <strong>Signed in as {user.full_name}</strong>
                          <span className="badge badge-success">Customer Account</span>
                        </div>
                        <p className="text-sage" style={{ fontSize: '0.9rem' }}>
                          Your appointment confirmation and receipts will be
                          linked automatically to <strong>{user.email}</strong>
                          {user.phone ? ` (${user.phone})` : ''} and appear in
                          your Customer Dashboard.
                        </p>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="alert alert-info">
                        <Sparkles size={18} style={{ flexShrink: 0, marginTop: 2 }} />
                        <div className="cluster-between" style={{ width: '100%' }}>
                          <span>
                            Checking out as a <strong>Guest</strong>. No account
                            is needed, and you can manage or claim your booking
                            later.
                          </span>
                          <Link
                            to="/login"
                            className="btn btn-secondary btn-sm"
                          >
                            Sign In Instead
                          </Link>
                        </div>
                      </div>

                      <div className="form-grid">
                        <div className="field field-span-2">
                          <label className="label" htmlFor="guest-name-input">
                            Full Name *
                          </label>
                          <input
                            id="guest-name-input"
                            type="text"
                            className="input"
                            placeholder="e.g. Charlotte Hughes"
                            value={guestName}
                            onChange={(e) => setGuestName(e.target.value)}
                            required
                          />
                        </div>

                        <div className="field">
                          <label className="label" htmlFor="guest-email-input">
                            Email Address *
                          </label>
                          <input
                            id="guest-email-input"
                            type="email"
                            className="input"
                            placeholder="charlotte.hughes@example.co.uk"
                            value={guestEmail}
                            onChange={(e) => setGuestEmail(e.target.value)}
                            required
                          />
                        </div>

                        <div className="field">
                          <label className="label" htmlFor="guest-phone-input">
                            Contact Telephone *
                          </label>
                          <input
                            id="guest-phone-input"
                            type="tel"
                            className="input"
                            placeholder="+44 7700 900299"
                            value={guestPhone}
                            onChange={(e) => setGuestPhone(e.target.value)}
                            required
                          />
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* STEP 4: CHECKOUT (DEV SIMULATED VS STRIPE CHECKOUT HANDOFF) */}
              {step === 4 && (
                <form
                  id="booking-checkout-form"
                  className="stack-md"
                  onSubmit={handleCheckoutSubmit}
                >
                  {import.meta.env.DEV && paymentMode === 'simulated' ? (
                    <div className="card-subtle">
                      <div className="card-body stack-sm">
                        <div className="cluster-between">
                          <span className="cluster" style={{ fontWeight: 600 }}>
                            <CreditCard size={18} className="text-forest" />
                            <span>Simulated Stripe Checkout (GBP)</span>
                          </span>
                          <span className="cluster text-muted" style={{ fontSize: '0.78rem' }}>
                            <Lock size={13} />
                            <span>Dev Sandbox</span>
                          </span>
                        </div>

                        <div className="qa-card-pills">
                          <button
                            id="fill-visa-test-card"
                            type="button"
                            className="qa-pill-btn"
                            onClick={() => fillTestCard?.('visa')}
                          >
                            Fill Visa Test Card 4242
                          </button>
                          <button
                            id="fill-declined-test-card"
                            type="button"
                            className="qa-pill-btn danger"
                            onClick={() => fillTestCard?.('declined')}
                          >
                            Test Declined Card
                          </button>
                        </div>

                        <div className="form-grid" style={{ marginTop: '0.35rem' }}>
                          <div className="field field-span-2">
                            <label className="label" htmlFor="checkout-card-number">
                              Card Number *
                            </label>
                            <input
                              id="checkout-card-number"
                              type="text"
                              inputMode="numeric"
                              className="input tabular-nums"
                              placeholder="4242 4242 4242 4242"
                              value={cardNumber}
                              onChange={(e) => setCardNumber(e.target.value)}
                              required
                            />
                          </div>

                          <div className="field">
                            <label className="label" htmlFor="checkout-expiry-month">
                              Expiry Month (MM) *
                            </label>
                            <input
                              id="checkout-expiry-month"
                              type="number"
                              min={1}
                              max={12}
                              className="input tabular-nums"
                              value={expiryMonth}
                              onChange={(e) => setExpiryMonth(e.target.value)}
                              required
                            />
                          </div>

                          <div className="field">
                            <label className="label" htmlFor="checkout-expiry-year">
                              Expiry Year (YYYY) *
                            </label>
                            <input
                              id="checkout-expiry-year"
                              type="number"
                              min={2025}
                              max={2040}
                              className="input tabular-nums"
                              value={expiryYear}
                              onChange={(e) => setExpiryYear(e.target.value)}
                              required
                            />
                          </div>

                          <div className="field">
                            <label className="label" htmlFor="checkout-cvc">
                              CVC *
                            </label>
                            <input
                              id="checkout-cvc"
                              type="text"
                              inputMode="numeric"
                              maxLength={4}
                              className="input tabular-nums"
                              placeholder="424"
                              value={cvc}
                              onChange={(e) => setCvc(e.target.value)}
                              required
                            />
                          </div>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="card-subtle" id="stripe-checkout-handoff-card">
                      <div className="card-body stack-md">
                        <div className="cluster-between">
                          <span className="cluster" style={{ fontWeight: 600 }}>
                            <CreditCard size={18} className="text-forest" />
                            <span>Hosted Stripe Checkout (GBP)</span>
                          </span>
                          <span className="cluster text-muted" style={{ fontSize: '0.78rem' }}>
                            <Lock size={13} />
                            <span>PCI-Hosted Checkout</span>
                          </span>
                        </div>

                        <div className="quote-total-row tabular-nums">
                          <span>Total Due Today (incl. VAT)</span>
                          <strong className="text-forest" style={{ fontSize: '1.25rem' }}>
                            {formatGBP(quote?.totalPricePence || 0)}
                          </strong>
                        </div>

                        <p className="text-sage" style={{ fontSize: '0.88rem' }}>
                          You will be redirected to Stripe&apos;s secure hosted
                          payment page to enter your card details. Your London
                          appointment is confirmed once Stripe verifies your
                          payment.
                        </p>
                      </div>
                    </div>
                  )}

                  <div className="policy-preview-box">
                    <strong style={{ fontSize: '0.88rem' }}>
                      Cancellation &amp; Rescheduling Policy
                    </strong>
                    <span className="text-sage">
                      100% refund if cancelled {catalog.policy.freeCancelHours}+
                      hours prior; {catalog.policy.partialRefundPercent}% refund
                      between {catalog.policy.partialCancelHours} and{' '}
                      {catalog.policy.freeCancelHours} hours prior. Free
                      rescheduling up to {catalog.policy.minRescheduleHours} hours
                      before arrival.
                    </span>
                  </div>

                  <div className="cluster-between" style={{ paddingTop: '0.5rem' }}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={handleBack}
                      disabled={submitting}
                    >
                      <ArrowLeft size={16} />
                      <span>Back</span>
                    </button>

                    <button
                      id="checkout-submit-btn"
                      type="submit"
                      className="btn btn-primary btn-lg"
                      disabled={submitting || !quote}
                    >
                      {submitting ? (
                        <span>
                          {isSimulatedDevCheckout
                            ? 'Processing GBP Payment...'
                            : 'Redirecting to Stripe Checkout...'}
                        </span>
                      ) : (
                        <>
                          <Lock size={16} />
                          <span>
                            {isSimulatedDevCheckout
                              ? `Pay ${formatGBP(quote?.totalPricePence || 0)} & Confirm`
                              : 'Proceed to Stripe Checkout'}
                          </span>
                        </>
                      )}
                    </button>
                  </div>
                </form>
              )}
            </div>

            {step < 4 && (
              <div className="card-footer cluster-between">
                <button
                  id="booking-back-btn"
                  type="button"
                  className="btn btn-secondary"
                  onClick={handleBack}
                  disabled={step === 1}
                >
                  <ArrowLeft size={16} />
                  <span>Back</span>
                </button>

                <button
                  id="booking-next-btn"
                  type="button"
                  className="btn btn-primary"
                  onClick={handleNext}
                >
                  <span>Continue to {STEPS[step].label}</span>
                  <ArrowRight size={16} />
                </button>
              </div>
            )}
          </div>

          {/* Right Sticky Live Quote Summary Sidebar */}
          <aside className="card quote-sidebar" aria-label="Live Quote Summary">
            <div className="card-header">
              <h3>Live Quote Summary</h3>
              {quoteLoading && (
                <span className="badge badge-info">Updating...</span>
              )}
            </div>

            <div className="card-body stack-sm tabular-nums">
              {quote ? (
                <>
                  <div className="stack-xs">
                    <strong>{quote.service.name}</strong>
                    <span className="text-sage" style={{ fontSize: '0.84rem' }}>
                      {quote.service.slug === 'office'
                        ? `${quote.squareFootage} sq ft · ${quote.bathrooms} washroom(s)`
                        : `${quote.bedrooms} bedroom(s) · ${quote.bathrooms} bathroom(s)`}
                      {quote.service.slug !== 'office' && quote.squareFootage > 0
                        ? ` · ${quote.squareFootage} sq ft`
                        : ''}
                    </span>
                  </div>

                  <div className="quote-divider" />

                  <div className="quote-line">
                    <span>Base service rate</span>
                    <span>{formatGBP(quote.basePricePence)}</span>
                  </div>
                  {quote.bedroomsPence > 0 && (
                    <div className="quote-line">
                      <span>Bedrooms ({quote.bedrooms})</span>
                      <span>{formatGBP(quote.bedroomsPence)}</span>
                    </div>
                  )}
                  {quote.bathroomsPence > 0 && (
                    <div className="quote-line">
                      <span>Bathrooms ({quote.bathrooms})</span>
                      <span>{formatGBP(quote.bathroomsPence)}</span>
                    </div>
                  )}
                  {quote.sqftPence > 0 && (
                    <div className="quote-line">
                      <span>Floor area ({quote.squareFootage} sq ft)</span>
                      <span>{formatGBP(quote.sqftPence)}</span>
                    </div>
                  )}

                  {quote.addons.map((a) => (
                    <div key={a.id || a.slug} className="quote-line">
                      <span>+ {a.name}</span>
                      <span>{formatGBP(a.price_pence)}</span>
                    </div>
                  ))}

                  <div className="quote-divider" />

                  <div className="quote-line">
                    <span className="cluster" style={{ gap: '0.35rem' }}>
                      <Clock size={14} aria-hidden="true" />
                      Estimated duration
                    </span>
                    <strong>{formatDuration(quote.estimatedDurationMins)}</strong>
                  </div>

                  <div className="quote-line">
                    <span>Subtotal</span>
                    <span>{formatGBP(quote.subtotalPence)}</span>
                  </div>
                  <div className="quote-line">
                    <span>VAT ({quote.vatRatePercent}%)</span>
                    <span>{formatGBP(quote.vatPence)}</span>
                  </div>

                  <div className="quote-divider" />

                  <div className="quote-total-row">
                    <strong>Total (GBP)</strong>
                    <span id="live-quote-total" className="quote-total-amount">
                      {formatGBP(quote.totalPricePence)}
                    </span>
                  </div>

                  {step >= 2 && (addressLine1 || postcode || scheduledDate) && (
                    <>
                      <div className="quote-divider" />
                      <div className="stack-xs" style={{ fontSize: '0.82rem' }}>
                        <span className="booking-detail-label">Reservation Preview</span>
                        {scheduledDate && (
                          <span className="cluster" style={{ gap: '0.35rem' }}>
                            <Calendar size={13} className="text-brass" />
                            <span>
                              {formatDate(scheduledDate)} at {scheduledTime} (London time)
                            </span>
                          </span>
                        )}
                        {(addressLine1 || postcode) && (
                          <span className="cluster" style={{ gap: '0.35rem' }}>
                            <MapPin size={13} className="text-brass" />
                            <span>
                              {[addressLine1, postcode].filter(Boolean).join(', ')}
                            </span>
                          </span>
                        )}
                      </div>
                    </>
                  )}
                </>
              ) : (
                <div className="text-sage">Calculating quote...</div>
              )}
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}
