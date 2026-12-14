import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRight,
  Calendar,
  CalendarClock,
  Check,
  CheckCircle2,
  Clock,
  CreditCard,
  Image as ImageIcon,
  MapPin,
  Search,
  ShieldCheck,
  Star,
  UserCheck,
  UserPlus,
  X
} from 'lucide-react';
import {
  api,
  claimGuestBookings,
  formatDate,
  formatDateTime,
  formatGBP,
  getLondonDateDaysAhead,
  requestGuestClaimOtp,
  resolveAssetUrl
} from '../api/client.js';
import { useAuth } from '../context/AuthContext.jsx';
import { useModalA11y } from '../hooks/useModalA11y.js';
import StatusBadge from '../components/StatusBadge.jsx';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TIME_SLOTS = ['08:30', '09:30', '11:00', '13:00', '15:00'];

const STEPPER_STAGES = [
  { key: 'confirmed', label: 'Confirmed' },
  { key: 'assigned', label: 'Assigned' },
  { key: 'on_the_way', label: 'On the Way' },
  { key: 'in_progress', label: 'In Progress' },
  { key: 'completed', label: 'Completed' }
];

function getStageIndex(booking) {
  if (!booking) return 0;
  if (booking.status === 'rescheduled') {
    return booking.cleaner_id ? 1 : 0;
  }
  const idx = STEPPER_STAGES.findIndex((s) => s.key === booking.status);
  return idx >= 0 ? idx : 0;
}

function formatDuration(mins) {
  const total = Number(mins || 0);
  const hours = Math.floor(total / 60);
  const rem = total % 60;
  if (!hours) return `${rem} mins`;
  if (!rem) return `${hours} hr${hours > 1 ? 's' : ''}`;
  return `${hours}h ${rem}m`;
}

function formatEventLabel(event) {
  const map = {
    booking_created: 'Booking created',
    payment_confirmed: 'Payment confirmed',
    cleaner_assigned: 'Specialist assigned',
    cleaner_reassigned: 'Specialist updated',
    job_acknowledged: 'Specialist accepted appointment',
    status_changed: `Status updated to ${event.to_status?.replace(/_/g, ' ')}`,
    status_on_the_way: 'Specialist on the way',
    status_in_progress: 'Cleaning in progress',
    status_completed: 'Cleaning completed',
    booking_rescheduled: 'Appointment rescheduled',
    status_rescheduled: 'Appointment rescheduled',
    booking_cancelled: 'Appointment cancelled',
    status_cancelled: 'Appointment cancelled',
    guest_claimed: 'Linked to customer account',
    job_report_submitted: 'Completion report submitted',
    completion_reported: 'Completion report uploaded'
  };
  return map[event.event_type] || event.event_type.replace(/_/g, ' ');
}

export default function GuestLookupPage() {
  const location = useLocation();
  const { user, register } = useAuth();

  const initialRef = String(location.state?.referenceCode || '').trim();
  const initialEmail = String(location.state?.email || '').trim();

  const [referenceCode, setReferenceCode] = useState(initialRef);
  const [email, setEmail] = useState(initialEmail);
  const [lookupEmail, setLookupEmail] = useState(initialEmail);

  const [booking, setBooking] = useState(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [actionBanner, setActionBanner] = useState('');

  // Reschedule modal state
  const [showReschedule, setShowReschedule] = useState(false);
  const [newDate, setNewDate] = useState(() => getLondonDateDaysAhead(3));
  const [newTime, setNewTime] = useState('09:30');
  const [rescheduleReason, setRescheduleReason] = useState('');
  const [rescheduleError, setRescheduleError] = useState('');
  const [rescheduling, setRescheduling] = useState(false);

  // Cancel modal state
  const [showCancel, setShowCancel] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelError, setCancelError] = useState('');
  const [cancelling, setCancelling] = useState(false);

  // Claim / Create Account state
  const [claimName, setClaimName] = useState('');
  const [claimPhone, setClaimPhone] = useState('');
  const [claimPassword, setClaimPassword] = useState('');
  const [claimOtpSent, setClaimOtpSent] = useState(false);
  const [claimOtp, setClaimOtp] = useState('');
  const [claimOtpInfo, setClaimOtpInfo] = useState('');
  const [sendingClaimOtp, setSendingClaimOtp] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const [claimError, setClaimError] = useState('');
  const [claimSuccess, setClaimSuccess] = useState('');

  // Lightbox photo modal
  const [lightboxPhoto, setLightboxPhoto] = useState(null);

  const rescheduleModalRef = useRef(null);
  const cancelModalRef = useRef(null);
  const lightboxModalRef = useRef(null);

  useModalA11y(
    Boolean(showReschedule && booking),
    () => setShowReschedule(false),
    rescheduleModalRef
  );
  useModalA11y(
    Boolean(showCancel && booking),
    () => setShowCancel(false),
    cancelModalRef
  );
  useModalA11y(
    Boolean(lightboxPhoto),
    () => setLightboxPhoto(null),
    lightboxModalRef
  );

  const performLookup = useCallback(async (refVal, emailVal) => {
    const cleanRef = String(refVal || '').trim().toUpperCase();
    const cleanEmail = String(emailVal || '').trim().toLowerCase();

    if (!cleanRef || !EMAIL_REGEX.test(cleanEmail)) {
      setSearchError(
        'Please enter both your booking reference code (e.g. TMC-2026-1008) and a valid email address.'
      );
      return;
    }

    setSearching(true);
    setSearchError('');
    setActionBanner('');
    try {
      const data = await api.post('/api/public/guest-lookup', {
        referenceCode: cleanRef,
        email: cleanEmail
      });
      setBooking(data.booking);
      setLookupEmail(cleanEmail);
      setClaimName(data.booking?.guest_name || '');
      setClaimPhone(data.booking?.guest_phone || '');
      setClaimOtpSent(false);
      setClaimOtp('');
      setClaimOtpInfo('');
      setClaimSuccess('');
      setClaimError('');
    } catch (err) {
      setBooking(null);
      setSearchError(
        err.message || 'No booking found with that reference code and email.'
      );
    } finally {
      setSearching(false);
    }
  }, []);

  useEffect(() => {
    if (initialRef && initialEmail) {
      performLookup(initialRef, initialEmail);
    }
  }, [initialRef, initialEmail, performLookup]);

  function handleLookupSubmit(e) {
    e.preventDefault();
    performLookup(referenceCode, email);
  }

  function openRescheduleModal() {
    setRescheduleError('');
    setRescheduleReason('');
    setNewDate(booking?.scheduled_date || getLondonDateDaysAhead(3));
    setNewTime(
      TIME_SLOTS.includes(booking?.scheduled_time)
        ? booking.scheduled_time
        : '09:30'
    );
    setShowReschedule(true);
  }

  async function handleRescheduleSubmit(e) {
    e.preventDefault();
    setRescheduleError('');
    setRescheduling(true);
    try {
      const data = await api.post(
        `/api/public/guest-bookings/${encodeURIComponent(
          booking.reference_code
        )}/reschedule`,
        {
          email: lookupEmail,
          scheduledDate: newDate,
          scheduledTime: newTime,
          reason: rescheduleReason.trim()
        }
      );
      setBooking(data.booking);
      setShowReschedule(false);
      setActionBanner(
        `Appointment rescheduled to ${formatDate(newDate)} at ${newTime} (London time).`
      );
    } catch (err) {
      setRescheduleError(err.message || 'Unable to reschedule booking.');
    } finally {
      setRescheduling(false);
    }
  }

  async function handleCancelSubmit(e) {
    e.preventDefault();
    setCancelError('');
    setCancelling(true);
    try {
      const data = await api.post(
        `/api/public/guest-bookings/${encodeURIComponent(
          booking.reference_code
        )}/cancel`,
        {
          email: lookupEmail,
          reason: cancelReason.trim()
        }
      );
      setBooking(data.booking);
      setShowCancel(false);
      const refundedAmt = data.refund?.refundIncrementPence ?? data.booking?.refunded_amount_pence ?? 0;
      setActionBanner(
        refundedAmt > 0
          ? `Booking cancelled. A refund of ${formatGBP(refundedAmt)} has been processed.`
          : 'Booking has been cancelled.'
      );
    } catch (err) {
      setCancelError(err.message || 'Unable to cancel booking.');
    } finally {
      setCancelling(false);
    }
  }

  async function handleSendClaimOtp() {
    if (!booking?.reference_code) return;
    setClaimError('');
    setClaimOtpInfo('');
    setSendingClaimOtp(true);
    try {
      await requestGuestClaimOtp(booking.reference_code);
      setClaimOtpSent(true);
      setClaimOtp('');
      setClaimOtpInfo(
        'If this guest booking matches your account email, a 6-digit verification code has been sent.'
      );
    } catch (err) {
      setClaimError(err.message || 'Unable to send verification code.');
    } finally {
      setSendingClaimOtp(false);
    }
  }

  async function handleClaimToLoggedInAccount(e) {
    if (e) e.preventDefault();
    setClaimError('');
    const cleanOtp = claimOtp.trim();
    if (!/^\d{6}$/.test(cleanOtp)) {
      setClaimError('Please enter the 6-digit verification code.');
      return;
    }

    setClaiming(true);
    try {
      const res = await claimGuestBookings({
        referenceCode: booking.reference_code,
        email: lookupEmail,
        otp: cleanOtp
      });
      if (!res?.claimedCount) {
        setClaimError(
          'No unclaimed guest booking matched that reference code for your account email.'
        );
        return;
      }
      setClaimOtpSent(false);
      setClaimOtp('');
      setClaimOtpInfo('');
      setClaimSuccess(
        `Booking ${booking.reference_code} is now linked to ${user.email}.`
      );
      setBooking((prev) =>
        prev ? { ...prev, is_guest: false, customer_id: user.id } : prev
      );
    } catch (err) {
      setClaimError(err.message || 'Could not claim booking to your account.');
    } finally {
      setClaiming(false);
    }
  }

  async function handleRegisterAndClaim(e) {
    e.preventDefault();
    setClaimError('');
    if (!claimName.trim()) {
      setClaimError('Please enter your full name.');
      return;
    }
    if (claimPassword.length < 12) {
      setClaimError('Password must be at least 12 characters.');
      return;
    }

    setClaiming(true);
    try {
      await register({
        email: lookupEmail,
        password: claimPassword,
        full_name: claimName.trim(),
        phone: claimPhone.trim() || undefined,
        default_address: booking.address_line1 || undefined,
        default_postcode: booking.postcode || undefined
      });
      try {
        await requestGuestClaimOtp(booking.reference_code);
        setClaimOtpSent(true);
        setClaimOtp('');
        setClaimOtpInfo(
          'Account created! Enter the 6-digit verification code sent to your email to link this booking.'
        );
      } catch {
        setClaimOtpSent(false);
        setClaimOtpInfo(
          'Account created! Click "Send Verification Code" below to verify and link this booking.'
        );
      }
    } catch (err) {
      setClaimError(
        err.message || 'Unable to create account and link booking.'
      );
    } finally {
      setClaiming(false);
    }
  }

  const completionReports =
    booking?.completion_reports || booking?.reports || [];
  const stageIdx = getStageIndex(booking);
  const canModifyStatus =
    booking &&
    !['completed', 'cancelled', 'on_the_way', 'in_progress'].includes(
      booking.status
    );

  return (
    <div className="page-shell" id="guest-lookup-page">
      <div className="container">
        <div className="lookup-shell stack-lg">
          <div className="stack-xs">
            <span className="eyebrow-brass">Guest Self-Service Portal</span>
            <h1>Look Up &amp; Manage a Guest Booking</h1>
            <p className="text-sage">
              Check cleaner assignment, view completion photos, reschedule, or
              save your guest booking into a Thames &amp; Mayfair customer account.
            </p>
          </div>

          {/* Lookup Form Card */}
          <div className="card">
            <div className="card-body">
              <form
                id="guest-lookup-form"
                className="lookup-form-grid"
                onSubmit={handleLookupSubmit}
              >
                <div className="field">
                  <label className="label" htmlFor="guest-ref-input">
                    Booking Reference
                  </label>
                  <input
                    id="guest-ref-input"
                    type="text"
                    className="input"
                    placeholder="e.g. TMC-2026-1008"
                    value={referenceCode}
                    onChange={(e) => setReferenceCode(e.target.value)}
                    required
                  />
                </div>

                <div className="field">
                  <label className="label" htmlFor="guest-email-input">
                    Booking Email Address
                  </label>
                  <input
                    id="guest-email-input"
                    type="email"
                    className="input"
                    placeholder="charlotte.hughes@example.co.uk"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                  />
                </div>

                <button
                  id="guest-lookup-submit"
                  type="submit"
                  className="btn btn-primary"
                  disabled={searching}
                >
                  <Search size={16} aria-hidden="true" />
                  <span>{searching ? 'Searching...' : 'Find Booking'}</span>
                </button>
              </form>

              {searchError && (
                <div
                  id="guest-lookup-error"
                  className="alert alert-error"
                  role="alert"
                  style={{ marginTop: '1rem' }}
                >
                  <AlertCircle size={18} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{searchError}</span>
                </div>
              )}
            </div>
          </div>

          {actionBanner && (
            <div className="alert alert-success" role="status">
              <CheckCircle2 size={18} style={{ flexShrink: 0, marginTop: 2 }} />
              <span>{actionBanner}</span>
            </div>
          )}

          {claimSuccess && (
            <div className="alert alert-success" role="status">
              <CheckCircle2 size={18} style={{ flexShrink: 0, marginTop: 2 }} />
              <div className="cluster-between" style={{ width: '100%' }}>
                <span>{claimSuccess}</span>
                <Link to="/customer" className="btn btn-primary btn-sm">
                  <span>Open Customer Dashboard</span>
                  <ArrowRight size={14} />
                </Link>
              </div>
            </div>
          )}

          {/* Booking Details */}
          {booking && (
            <div className="stack-lg" id="guest-booking-details">
              <div className="card">
                <div className="card-header">
                  <div className="cluster">
                    <h2 id="guest-booking-ref">{booking.reference_code}</h2>
                    <StatusBadge status={booking.status} />
                  </div>
                  <div className="cluster">
                    {canModifyStatus && (
                      <>
                        <button
                          id="guest-reschedule-btn"
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={openRescheduleModal}
                          disabled={!booking.reschedule_preview?.allowed}
                          title={
                            booking.reschedule_preview?.allowed
                              ? 'Reschedule appointment'
                              : booking.reschedule_preview?.reason
                          }
                        >
                          <CalendarClock size={15} />
                          <span>Reschedule</span>
                        </button>
                        <button
                          id="guest-cancel-btn"
                          type="button"
                          className="btn btn-danger-outline btn-sm"
                          onClick={() => {
                            setCancelError('');
                            setCancelReason('');
                            setShowCancel(true);
                          }}
                          disabled={!booking.policy_preview?.allowed}
                        >
                          <X size={15} />
                          <span>Cancel Booking</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <div className="card-body stack-md">
                  {/* Status Stepper */}
                  {booking.status === 'cancelled' ? (
                    <div className="alert alert-error">
                      <AlertCircle size={18} style={{ flexShrink: 0, marginTop: 2 }} />
                      <div>
                        <strong>Appointment Cancelled</strong>
                        {booking.cancellation_reason && (
                          <div style={{ fontSize: '0.85rem', marginTop: '0.2rem' }}>
                            Reason: {booking.cancellation_reason}
                          </div>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="status-stepper" aria-label="Appointment progress">
                      {STEPPER_STAGES.map((stage, idx) => {
                        const isDone =
                          booking.status === 'completed' || idx < stageIdx;
                        const isCurrent =
                          booking.status !== 'completed' && idx === stageIdx;
                        return (
                          <div
                            key={stage.key}
                            className={`status-step ${isDone ? 'done' : ''} ${
                              isCurrent ? 'current' : ''
                            }`}
                          >
                            <span className="status-step-dot">
                              {isDone ? <Check size={12} /> : idx + 1}
                            </span>
                            <span className="status-step-label">{stage.label}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {booking.status === 'rescheduled' && (
                    <div className="alert alert-warning">
                      <CalendarClock size={18} style={{ flexShrink: 0, marginTop: 2 }} />
                      <span>
                        This appointment was recently rescheduled to{' '}
                        <strong>
                          {formatDate(booking.scheduled_date)} at{' '}
                          {booking.scheduled_time}
                        </strong>
                        .
                      </span>
                    </div>
                  )}

                  {booking.status === 'on_the_way' && (
                    <div className="alert alert-info">
                      <Clock size={17} style={{ flexShrink: 0, marginTop: 2 }} />
                      <span>
                        Your specialist is on the way. Self-service cancellation
                        and rescheduling are closed once en route.
                      </span>
                    </div>
                  )}

                  {canModifyStatus && !booking.reschedule_preview?.allowed && (
                    <div className="alert alert-info">
                      <Clock size={17} style={{ flexShrink: 0, marginTop: 2 }} />
                      <span>{booking.reschedule_preview?.reason}</span>
                    </div>
                  )}

                  <div className="customer-booking-cols">
                    <div className="booking-detail-block">
                      <span className="booking-detail-label">Service &amp; Sizing</span>
                      <strong>{booking.service_name}</strong>
                      <span className="text-sage">
                        {booking.service_slug === 'office'
                          ? `${booking.square_footage} sq ft · ${booking.bathrooms} washroom(s)`
                          : `${booking.bedrooms} bedroom(s) · ${booking.bathrooms} bathroom(s)`}
                      </span>
                    </div>

                    <div className="booking-detail-block">
                      <span className="booking-detail-label">Scheduled Slot</span>
                      <strong className="cluster" style={{ gap: '0.35rem' }}>
                        <Calendar size={14} className="text-brass" />
                        {formatDate(booking.scheduled_date)}
                      </strong>
                      <span className="text-sage">
                        {booking.scheduled_time} London time (
                        {formatDuration(booking.estimated_duration_mins)})
                      </span>
                    </div>

                    <div className="booking-detail-block">
                      <span className="booking-detail-label">London Property</span>
                      <span className="cluster" style={{ gap: '0.35rem', alignItems: 'flex-start' }}>
                        <MapPin size={14} className="text-brass" style={{ marginTop: 3, flexShrink: 0 }} />
                        <span>
                          {booking.address_line1}
                          {booking.address_line2 ? `, ${booking.address_line2}` : ''}
                          <br />
                          {booking.city} <strong>{booking.postcode}</strong>
                        </span>
                      </span>
                    </div>
                  </div>

                  {Array.isArray(booking.addons) && booking.addons.length > 0 && (
                    <div className="addons-pill-row">
                      {booking.addons.map((a) => (
                        <span key={a.id || a.slug} className="addon-chip">
                          {a.name} ({formatGBP(a.price_pence)})
                        </span>
                      ))}
                    </div>
                  )}

                  {booking.cleaning_instructions && (
                    <div className="instructions-note">
                      <strong>Access &amp; Cleaning Notes:</strong>{' '}
                      {booking.cleaning_instructions}
                    </div>
                  )}

                  {/* Cleaner & Payment Row */}
                  <div className="form-grid">
                    <div className="card-subtle">
                      <div className="card-body stack-xs">
                        <span className="booking-detail-label">Assigned Specialist</span>
                        {booking.cleaner_name ? (
                          <div className="cleaner-trust-badge">
                            <strong>{booking.cleaner_name}</strong>
                            {booking.cleaner_rating && (
                              <span className="cleaner-rating-pill tabular-nums">
                                <Star size={14} fill="currentColor" aria-hidden="true" />
                                {Number(booking.cleaner_rating).toFixed(2)}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-sage">
                            Awaiting dispatch assignment from Mayfair desk
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="card-subtle">
                      <div className="card-body stack-xs tabular-nums">
                        <span className="booking-detail-label">Payment &amp; Refund</span>
                        <div className="cluster-between">
                          <span className="cluster" style={{ gap: '0.4rem' }}>
                            <CreditCard size={15} className="text-forest" />
                            <strong>{formatGBP(booking.total_price_pence)}</strong>
                          </span>
                          <StatusBadge status={booking.payment_status || 'succeeded'} />
                        </div>
                        <span className="text-sage" style={{ fontSize: '0.82rem' }}>
                          {booking.card_last4
                            ? `${booking.card_brand || 'Card'} •••• ${booking.card_last4}`
                            : booking.card_brand || 'Stripe Checkout'}
                        </span>
                        {Number(booking.refunded_amount_pence || 0) > 0 && (
                          <span className="text-forest" style={{ fontSize: '0.82rem', fontWeight: 600 }}>
                            Refunded: {formatGBP(booking.refunded_amount_pence)}
                            {booking.refund_reason ? ` (${booking.refund_reason})` : ''}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Completion Photos & Reports */}
                  {completionReports.length > 0 && (
                    <div className="report-gallery">
                      <div className="cluster" style={{ gap: '0.45rem' }}>
                        <ImageIcon size={17} className="text-forest" />
                        <strong>Specialist Completion Report</strong>
                      </div>
                      {completionReports.map((rep) => (
                        <div key={rep.id} className="report-item-row">
                          <div className="stack-xs" style={{ flex: '1 1 260px' }}>
                            <strong>{rep.title}</strong>
                            {rep.notes && (
                              <p className="text-sage" style={{ fontSize: '0.86rem' }}>
                                {rep.notes}
                              </p>
                            )}
                            <span className="text-muted" style={{ fontSize: '0.76rem' }}>
                              Logged by {rep.cleaner_name || 'Specialist'} ·{' '}
                              {formatDateTime(rep.created_at)}
                            </span>
                          </div>
                          {rep.photo_url && (
                            <button
                              type="button"
                              className="report-thumb-btn"
                              onClick={() => setLightboxPhoto(rep)}
                              aria-label={`Enlarge completion photo: ${rep.title}`}
                              title="Enlarge completion photo"
                            >
                              <img
                                src={resolveAssetUrl(rep.photo_url)}
                                alt={rep.title}
                                className="report-thumb-img"
                              />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Lower Split: Timeline + Account Claiming */}
              <div className="lookup-detail-grid">
                {/* Activity Timeline */}
                <div className="card">
                  <div className="card-header">
                    <h3>Booking Activity Timeline</h3>
                  </div>
                  <div className="card-body">
                    {Array.isArray(booking.events) && booking.events.length > 0 ? (
                      <div className="timeline">
                        {booking.events.map((ev) => (
                          <div key={ev.id} className="timeline-item">
                            <strong style={{ fontSize: '0.88rem' }}>
                              {formatEventLabel(ev)}
                            </strong>
                            <span className="text-muted" style={{ fontSize: '0.78rem' }}>
                              {formatDateTime(ev.created_at)}
                              {ev.actor_role ? ` · ${ev.actor_role}` : ''}
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-sage">No activity events logged yet.</p>
                    )}
                  </div>
                </div>

                {/* Save / Claim Guest Booking */}
                <div className="card">
                  <div className="card-header">
                    <div className="cluster" style={{ gap: '0.5rem' }}>
                      <UserPlus size={18} className="text-forest" />
                      <h3>Save to Customer Dashboard</h3>
                    </div>
                  </div>
                  <div className="card-body stack-md">
                    {!booking.is_guest || booking.customer_id ? (
                      <div className="stack-sm">
                        <div className="alert alert-success">
                          <ShieldCheck size={17} style={{ flexShrink: 0, marginTop: 2 }} />
                          <span>
                            This booking is already linked to a registered
                            Thames &amp; Mayfair customer account.
                          </span>
                        </div>
                        {user?.role === 'customer' ? (
                          <Link to="/customer" className="btn btn-primary btn-block">
                            <span>View in My Dashboard</span>
                            <ArrowRight size={16} />
                          </Link>
                        ) : (
                          <Link to="/login" className="btn btn-secondary btn-block">
                            <span>Sign In to View Dashboard</span>
                          </Link>
                        )}
                      </div>
                    ) : user?.role === 'customer' ? (
                      <div className="stack-sm">
                        <p className="text-sage" style={{ fontSize: '0.88rem' }}>
                          You are signed in as <strong>{user.email}</strong>.
                          Verify ownership via a 6-digit email code to claim{' '}
                          <strong>{booking.reference_code}</strong> to your
                          Customer Dashboard.
                        </p>
                        {claimError && (
                          <div className="alert alert-error" role="alert">
                            <AlertCircle size={16} />
                            <span>{claimError}</span>
                          </div>
                        )}
                        {claimOtpInfo && (
                          <div className="alert alert-info" role="status">
                            <CheckCircle2 size={16} />
                            <span>{claimOtpInfo}</span>
                          </div>
                        )}
                        {!claimOtpSent ? (
                          <button
                            id="claim-logged-in-send-otp-btn"
                            type="button"
                            className="btn btn-primary btn-block"
                            onClick={handleSendClaimOtp}
                            disabled={sendingClaimOtp}
                          >
                            <UserCheck size={16} />
                            <span>
                              {sendingClaimOtp
                                ? 'Sending Code...'
                                : 'Send Verification Code'}
                            </span>
                          </button>
                        ) : (
                          <form
                            className="stack-sm"
                            onSubmit={handleClaimToLoggedInAccount}
                          >
                            <div className="field">
                              <label className="label" htmlFor="guest-claim-otp-input">
                                6-Digit Verification Code
                              </label>
                              <input
                                id="guest-claim-otp-input"
                                type="text"
                                inputMode="numeric"
                                pattern="\d{6}"
                                maxLength={6}
                                className="input tabular-nums"
                                placeholder="123456"
                                value={claimOtp}
                                onChange={(e) =>
                                  setClaimOtp(
                                    e.target.value.replace(/\D/g, '').slice(0, 6)
                                  )
                                }
                                required
                              />
                            </div>
                            <button
                              id="claim-logged-in-btn"
                              type="submit"
                              className="btn btn-primary btn-block"
                              disabled={claiming || claimOtp.trim().length !== 6}
                            >
                              <UserCheck size={16} />
                              <span>
                                {claiming
                                  ? 'Verifying...'
                                  : 'Verify & Claim Booking'}
                              </span>
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={handleSendClaimOtp}
                              disabled={sendingClaimOtp || claiming}
                            >
                              {sendingClaimOtp ? 'Sending...' : 'Resend Code'}
                            </button>
                          </form>
                        )}
                      </div>
                    ) : user ? (
                      <p className="text-sage" style={{ fontSize: '0.88rem' }}>
                        Currently signed in with a staff account ({user.role}). Sign
                        in with a customer account to claim this guest booking.
                      </p>
                    ) : (
                      <form
                        id="guest-claim-register-form"
                        className="stack-sm"
                        onSubmit={handleRegisterAndClaim}
                      >
                        <p className="text-sage" style={{ fontSize: '0.86rem' }}>
                          Set a password below to create a customer account and
                          automatically import <strong>{booking.reference_code}</strong>.
                        </p>

                        {claimError && (
                          <div className="alert alert-error" role="alert">
                            <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
                            <span>{claimError}</span>
                          </div>
                        )}

                        <div className="field">
                          <label className="label" htmlFor="claim-name-input">
                            Full Name
                          </label>
                          <input
                            id="claim-name-input"
                            type="text"
                            className="input"
                            value={claimName}
                            onChange={(e) => setClaimName(e.target.value)}
                            required
                          />
                        </div>

                        <div className="field">
                          <label className="label" htmlFor="claim-email-readonly">
                            Account Email
                          </label>
                          <input
                            id="claim-email-readonly"
                            type="email"
                            className="input"
                            value={lookupEmail}
                            readOnly
                          />
                        </div>

                        <div className="field">
                          <label className="label" htmlFor="claim-phone-input">
                            UK Phone (Optional)
                          </label>
                          <input
                            id="claim-phone-input"
                            type="tel"
                            className="input"
                            value={claimPhone}
                            onChange={(e) => setClaimPhone(e.target.value)}
                          />
                        </div>

                        <div className="field">
                          <label className="label" htmlFor="claim-password-input">
                            Choose Password (min 12 chars)
                          </label>
                          <input
                            id="claim-password-input"
                            type="password"
                            minLength={12}
                            autoComplete="new-password"
                            className="input"
                            placeholder="Minimum 12 characters"
                            value={claimPassword}
                            onChange={(e) => setClaimPassword(e.target.value)}
                            required
                          />
                        </div>

                        <button
                          id="claim-register-submit"
                          type="submit"
                          className="btn btn-primary btn-block"
                          disabled={claiming}
                        >
                          <UserPlus size={16} />
                          <span>
                            {claiming
                              ? 'Creating Account...'
                              : 'Create Account & Save to Dashboard'}
                          </span>
                        </button>

                        <div style={{ textAlign: 'center', fontSize: '0.82rem' }}>
                          Already registered?{' '}
                          <Link
                            to="/login"
                            state={{ referenceCode: booking.reference_code }}
                            className="text-forest"
                            style={{ fontWeight: 600 }}
                          >
                            Sign in instead
                          </Link>
                        </div>
                      </form>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Reschedule Modal */}
      {showReschedule && booking && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="guest-reschedule-title"
        >
          <div ref={rescheduleModalRef} tabIndex={-1} className="modal-panel">
            <div className="modal-header">
              <h3 id="guest-reschedule-title">
                Reschedule {booking.reference_code}
              </h3>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setShowReschedule(false)}
                aria-label="Close modal"
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleRescheduleSubmit}>
              <div className="modal-body stack-md">
                {rescheduleError && (
                  <div className="alert alert-error" role="alert">
                    <AlertCircle size={17} />
                    <span>{rescheduleError}</span>
                  </div>
                )}

                <div className="policy-preview-box">
                  <strong>Reschedule Policy</strong>
                  <span className="text-sage">
                    {booking.reschedule_preview?.allowed
                      ? `Complimentary rescheduling available (${booking.reschedule_preview.hoursRemaining} hours until current appointment; minimum ${booking.reschedule_preview.minRescheduleHours} hours required).`
                      : booking.reschedule_preview?.reason}
                  </span>
                </div>

                <div className="field">
                  <label className="label" htmlFor="guest-reschedule-date">
                    New Date (London time)
                  </label>
                  <input
                    id="guest-reschedule-date"
                    type="date"
                    min={getLondonDateDaysAhead(1)}
                    className="input"
                    value={newDate}
                    onChange={(e) => setNewDate(e.target.value)}
                    required
                  />
                </div>

                <div className="field">
                  <span className="label">New Arrival Time (Europe/London)</span>
                  <div className="time-slots-grid">
                    {TIME_SLOTS.map((slot) => (
                      <button
                        key={slot}
                        type="button"
                        className={`time-slot-btn tabular-nums ${
                          newTime === slot ? 'selected' : ''
                        }`}
                        onClick={() => setNewTime(slot)}
                      >
                        {slot}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="field">
                  <label className="label" htmlFor="guest-reschedule-reason">
                    Reason (Optional)
                  </label>
                  <textarea
                    id="guest-reschedule-reason"
                    className="textarea"
                    placeholder="Optional note for our dispatch desk..."
                    value={rescheduleReason}
                    onChange={(e) => setRescheduleReason(e.target.value)}
                  />
                </div>
              </div>

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setShowReschedule(false)}
                >
                  Keep Current Time
                </button>
                <button
                  id="guest-confirm-reschedule-btn"
                  type="submit"
                  className="btn btn-primary"
                  disabled={rescheduling}
                >
                  {rescheduling ? 'Saving...' : 'Confirm Reschedule'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Cancel Modal */}
      {showCancel && booking && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="guest-cancel-title"
        >
          <div ref={cancelModalRef} tabIndex={-1} className="modal-panel">
            <div className="modal-header">
              <h3 id="guest-cancel-title">Cancel {booking.reference_code}</h3>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setShowCancel(false)}
                aria-label="Close modal"
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleCancelSubmit}>
              <div className="modal-body stack-md">
                {cancelError && (
                  <div className="alert alert-error" role="alert">
                    <AlertCircle size={17} />
                    <span>{cancelError}</span>
                  </div>
                )}

                <div className="policy-preview-box tabular-nums">
                  <div className="cluster-between">
                    <strong>Estimated Refund</strong>
                    <strong className="text-forest" style={{ fontSize: '1.15rem' }}>
                      {formatGBP(booking.policy_preview?.refundAmountPence || 0)}
                    </strong>
                  </div>
                  <span className="text-sage">
                    Refund tier:{' '}
                    <strong>{booking.policy_preview?.refundPercent ?? 0}%</strong>{' '}
                    ({booking.policy_preview?.hoursRemaining ?? 0} hours before
                    appointment — 100% if ≥{booking.policy_preview?.freeCancelHours}h,{' '}
                    {booking.policy_preview?.partialRefundPercent}% if{' '}
                    {booking.policy_preview?.partialCancelHours}–
                    {booking.policy_preview?.freeCancelHours}h).
                  </span>
                </div>

                <div className="field">
                  <label className="label" htmlFor="guest-cancel-reason">
                    Cancellation Reason (Optional)
                  </label>
                  <textarea
                    id="guest-cancel-reason"
                    className="textarea"
                    placeholder="Let us know why you need to cancel..."
                    value={cancelReason}
                    onChange={(e) => setCancelReason(e.target.value)}
                  />
                </div>
              </div>

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setShowCancel(false)}
                >
                  Keep Booking
                </button>
                <button
                  id="guest-confirm-cancel-btn"
                  type="submit"
                  className="btn btn-danger"
                  disabled={cancelling}
                >
                  {cancelling ? 'Cancelling...' : 'Confirm Cancellation'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Photo Lightbox */}
      {lightboxPhoto && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="guest-lightbox-title"
          onClick={() => setLightboxPhoto(null)}
        >
          <div
            ref={lightboxModalRef}
            tabIndex={-1}
            className="modal-panel"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h3 id="guest-lightbox-title">{lightboxPhoto.title}</h3>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setLightboxPhoto(null)}
                aria-label="Close image preview"
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>
            <div className="modal-body stack-sm">
              <img
                src={resolveAssetUrl(lightboxPhoto.photo_url)}
                alt={lightboxPhoto.title}
                className="photo-lightbox-img"
              />
              {lightboxPhoto.notes && (
                <p className="text-sage">{lightboxPhoto.notes}</p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
