import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  AlertCircle,
  Calendar,
  CalendarClock,
  Check,
  CheckCircle2,
  Clock,
  CreditCard,
  History,
  Image as ImageIcon,
  MapPin,
  Plus,
  RefreshCw,
  Star,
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
    cleaner_reassigned: 'Specialist reassigned',
    job_acknowledged: 'Specialist accepted job',
    status_changed: `Status changed to ${event.to_status?.replace(/_/g, ' ')}`,
    status_on_the_way: 'Specialist on the way',
    status_in_progress: 'Cleaning in progress',
    status_completed: 'Cleaning completed',
    booking_rescheduled: 'Appointment rescheduled',
    status_rescheduled: 'Appointment rescheduled',
    booking_cancelled: 'Appointment cancelled',
    status_cancelled: 'Appointment cancelled',
    guest_claimed: 'Claimed to customer account',
    job_report_submitted: 'Completion report uploaded',
    completion_reported: 'Completion report uploaded'
  };
  return map[event.event_type] || event.event_type.replace(/_/g, ' ');
}

export default function CustomerDashboard() {
  const { user } = useAuth();
  const location = useLocation();

  const [bookingsData, setBookingsData] = useState({
    upcoming: [],
    past: [],
    bookings: []
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [banner, setBanner] = useState('');
  const [activeTab, setActiveTab] = useState('upcoming');

  // Detail / Timeline Modal
  const [detailBooking, setDetailBooking] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Cancel Modal
  const [cancelTarget, setCancelTarget] = useState(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelError, setCancelError] = useState('');
  const [cancelling, setCancelling] = useState(false);

  // Reschedule Modal
  const [rescheduleTarget, setRescheduleTarget] = useState(null);
  const [newDate, setNewDate] = useState(() => getLondonDateDaysAhead(2));
  const [newTime, setNewTime] = useState('09:30');
  const [rescheduleReason, setRescheduleReason] = useState('');
  const [rescheduleError, setRescheduleError] = useState('');
  const [rescheduling, setRescheduling] = useState(false);

  // Claim Guest Booking Modal (2-step OTP flow)
  const [showClaimModal, setShowClaimModal] = useState(false);
  const [claimStep, setClaimStep] = useState(1);
  const [claimRef, setClaimRef] = useState('');
  const [claimOtp, setClaimOtp] = useState('');
  const [claimError, setClaimError] = useState('');
  const [claimInfo, setClaimInfo] = useState('');
  const [sendingClaimOtp, setSendingClaimOtp] = useState(false);
  const [claiming, setClaiming] = useState(false);

  // Photo Lightbox
  const [lightboxPhoto, setLightboxPhoto] = useState(null);

  const detailModalRef = useRef(null);
  const rescheduleModalRef = useRef(null);
  const cancelModalRef = useRef(null);
  const claimModalRef = useRef(null);
  const lightboxModalRef = useRef(null);

  useModalA11y(Boolean(detailBooking), () => setDetailBooking(null), detailModalRef);
  useModalA11y(Boolean(rescheduleTarget), () => setRescheduleTarget(null), rescheduleModalRef);
  useModalA11y(Boolean(cancelTarget), () => setCancelTarget(null), cancelModalRef);
  useModalA11y(showClaimModal, () => setShowClaimModal(false), claimModalRef);
  useModalA11y(Boolean(lightboxPhoto), () => setLightboxPhoto(null), lightboxModalRef);

  const loadBookings = useCallback(async () => {
    setError('');
    try {
      const data = await api.get('/api/customer/bookings');
      setBookingsData({
        upcoming: Array.isArray(data?.upcoming) ? data.upcoming : [],
        past: Array.isArray(data?.past) ? data.past : [],
        bookings: Array.isArray(data?.bookings) ? data.bookings : []
      });
    } catch (err) {
      setError(err.message || 'Unable to load your bookings.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadBookings();
  }, [loadBookings]);

  useEffect(() => {
    const prefilledRef = String(location.state?.openClaimRef || '').trim();
    if (prefilledRef) {
      setClaimRef(prefilledRef);
      setClaimStep(1);
      setClaimOtp('');
      setClaimError('');
      setClaimInfo('');
      setShowClaimModal(true);
    }
  }, [location.state]);

  const stats = useMemo(() => {
    const completedCount = bookingsData.bookings.filter(
      (b) => b.status === 'completed'
    ).length;
    const totalInvestedPence = bookingsData.bookings.reduce((sum, b) => {
      if (b.payment_status === 'failed') return sum;
      const net =
        Number(b.total_price_pence || 0) -
        Number(b.refunded_amount_pence || 0);
      return sum + Math.max(0, net);
    }, 0);
    return {
      upcomingCount: bookingsData.upcoming.length,
      completedCount,
      totalInvestedPence
    };
  }, [bookingsData]);

  async function openDetailModal(booking) {
    setLoadingDetail(true);
    setDetailBooking(booking);
    try {
      const res = await api.get(`/api/customer/bookings/${booking.id}`);
      if (res?.booking) {
        setDetailBooking(res.booking);
      }
    } catch {
      // Keep base booking visible if events fail
    } finally {
      setLoadingDetail(false);
    }
  }

  function openRescheduleModal(booking) {
    setRescheduleTarget(booking);
    setRescheduleError('');
    setRescheduleReason('');
    setNewDate(booking.scheduled_date || getLondonDateDaysAhead(2));
    setNewTime(
      TIME_SLOTS.includes(booking.scheduled_time)
        ? booking.scheduled_time
        : '09:30'
    );
  }

  function openCancelModal(booking) {
    setCancelTarget(booking);
    setCancelReason('');
    setCancelError('');
  }

  async function handleRescheduleSubmit(e) {
    e.preventDefault();
    if (!rescheduleTarget) return;
    setRescheduleError('');
    setRescheduling(true);

    try {
      await api.post(`/api/customer/bookings/${rescheduleTarget.id}/reschedule`, {
        scheduledDate: newDate,
        scheduledTime: newTime,
        reason: rescheduleReason.trim()
      });
      setBanner(
        `Appointment ${rescheduleTarget.reference_code} rescheduled to ${formatDate(
          newDate
        )} at ${newTime} (London time).`
      );
      setRescheduleTarget(null);
      await loadBookings();
    } catch (err) {
      setRescheduleError(err.message || 'Unable to reschedule appointment.');
    } finally {
      setRescheduling(false);
    }
  }

  async function handleCancelSubmit(e) {
    e.preventDefault();
    if (!cancelTarget) return;
    setCancelError('');
    setCancelling(true);

    try {
      const res = await api.post(
        `/api/customer/bookings/${cancelTarget.id}/cancel`,
        {
          reason: cancelReason.trim()
        }
      );
      const refundedAmt =
        res?.refund?.refundIncrementPence ??
        res?.booking?.refunded_amount_pence ??
        0;
      setBanner(
        refundedAmt > 0
          ? `Booking ${cancelTarget.reference_code} cancelled. Refund of ${formatGBP(
              refundedAmt
            )} processed.`
          : `Booking ${cancelTarget.reference_code} cancelled.`
      );
      setCancelTarget(null);
      await loadBookings();
    } catch (err) {
      setCancelError(err.message || 'Unable to cancel booking.');
    } finally {
      setCancelling(false);
    }
  }

  function openClaimModal() {
    setClaimStep(1);
    setClaimOtp('');
    setClaimError('');
    setClaimInfo('');
    setShowClaimModal(true);
  }

  async function handleSendClaimOtp(e) {
    if (e) e.preventDefault();
    setClaimError('');
    setClaimInfo('');

    const cleanRef = claimRef.trim().toUpperCase();
    if (!cleanRef) {
      setClaimError('Please enter your guest booking reference code.');
      return;
    }

    setSendingClaimOtp(true);
    try {
      await requestGuestClaimOtp(cleanRef);
      setClaimRef(cleanRef);
      setClaimOtp('');
      setClaimStep(2);
      setClaimInfo(
        'If an unclaimed guest booking matches that reference code and your account email, a 6-digit verification code has been sent.'
      );
    } catch (err) {
      setClaimError(err.message || 'Unable to send verification code.');
    } finally {
      setSendingClaimOtp(false);
    }
  }

  async function handleClaimGuest(e) {
    e.preventDefault();
    setClaimError('');
    const cleanRef = claimRef.trim().toUpperCase();
    const cleanOtp = claimOtp.trim();

    if (!cleanRef) {
      setClaimError('Please enter your guest booking reference code.');
      return;
    }
    if (!/^\d{6}$/.test(cleanOtp)) {
      setClaimError('Please enter the 6-digit verification code from your email.');
      return;
    }

    setClaiming(true);
    try {
      const res = await claimGuestBookings({
        referenceCode: cleanRef,
        email: user?.email,
        otp: cleanOtp
      });
      if (!res?.claimedCount) {
        setClaimError(
          'No unclaimed guest booking matched that reference code for your account email.'
        );
        return;
      }
      setShowClaimModal(false);
      setClaimStep(1);
      setClaimRef('');
      setClaimOtp('');
      setClaimInfo('');
      setBanner(
        `Linked ${res.claimedCount} guest booking to your customer dashboard.`
      );
      await loadBookings();
    } catch (err) {
      setClaimError(err.message || 'Unable to verify code and claim guest booking.');
    } finally {
      setClaiming(false);
    }
  }

  const displayedBookings =
    activeTab === 'upcoming' ? bookingsData.upcoming : bookingsData.past;

  return (
    <div className="page-shell" id="customer-dashboard-page">
      <div className="container">
        {/* Dashboard Header */}
        <div className="dashboard-header">
          <div>
            <div className="dashboard-eyebrow">Customer Portal</div>
            <h1>Welcome, {user?.full_name || 'Valued Client'}</h1>
            <p className="dashboard-subtitle">
              {user?.default_address
                ? `${user.default_address}${
                    user.default_postcode ? ` · ${user.default_postcode}` : ''
                  }`
                : 'Manage your London cleaning appointments, live progress, and invoices.'}
            </p>
          </div>

          <div className="cluster">
            <button
              id="customer-refresh-btn"
              type="button"
              className="btn btn-secondary"
              onClick={loadBookings}
              disabled={loading}
            >
              <RefreshCw size={15} aria-hidden="true" />
              <span>Refresh</span>
            </button>

            <button
              id="customer-open-claim-btn"
              type="button"
              className="btn btn-secondary"
              onClick={openClaimModal}
            >
              <UserPlus size={15} aria-hidden="true" />
              <span>Claim Guest Ref</span>
            </button>

            <Link
              id="customer-new-booking-btn"
              to="/book"
              className="btn btn-primary"
            >
              <Plus size={16} aria-hidden="true" />
              <span>Book New Clean</span>
            </Link>
          </div>
        </div>

        {/* KPI Strip */}
        <div className="customer-kpi-grid">
          <div className="kpi-card">
            <span className="kpi-label">Upcoming Cleans</span>
            <span id="kpi-upcoming-count" className="kpi-value">
              {stats.upcomingCount}
            </span>
            <span className="kpi-meta">Confirmed, assigned, or active</span>
          </div>

          <div className="kpi-card">
            <span className="kpi-label">Completed Cleans</span>
            <span id="kpi-completed-count" className="kpi-value">
              {stats.completedCount}
            </span>
            <span className="kpi-meta">Finished London visits</span>
          </div>

          <div className="kpi-card">
            <span className="kpi-label">Total Invested</span>
            <span id="kpi-total-invested" className="kpi-value">
              {formatGBP(stats.totalInvestedPence)}
            </span>
            <span className="kpi-meta">Net GBP spend after refunds</span>
          </div>
        </div>

        {banner && (
          <div
            className="alert alert-success"
            role="status"
            style={{ marginBottom: '1.25rem' }}
          >
            <CheckCircle2 size={18} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{banner}</span>
          </div>
        )}

        {error && (
          <div
            className="alert alert-error"
            role="alert"
            style={{ marginBottom: '1.25rem' }}
          >
            <AlertCircle size={18} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{error}</span>
          </div>
        )}

        {/* Tabs */}
        <div className="tabs" role="tablist" aria-label="Customer bookings views">
          <button
            id="tab-upcoming"
            type="button"
            role="tab"
            aria-selected={activeTab === 'upcoming'}
            className={`tab ${activeTab === 'upcoming' ? 'active' : ''}`}
            onClick={() => setActiveTab('upcoming')}
          >
            <Calendar size={16} aria-hidden="true" />
            <span>Upcoming Bookings ({bookingsData.upcoming.length})</span>
          </button>

          <button
            id="tab-history"
            type="button"
            role="tab"
            aria-selected={activeTab === 'history'}
            className={`tab ${activeTab === 'history' ? 'active' : ''}`}
            onClick={() => setActiveTab('history')}
          >
            <History size={16} aria-hidden="true" />
            <span>Booking History ({bookingsData.past.length})</span>
          </button>
        </div>

        {/* Bookings List */}
        {loading ? (
          <div className="loading-center" role="status" aria-live="polite">
            <div className="spinner" />
            <span>Loading your London bookings...</span>
          </div>
        ) : displayedBookings.length === 0 ? (
          <div className="empty-state stack-sm">
            <h3>
              {activeTab === 'upcoming'
                ? 'No upcoming cleans scheduled'
                : 'No completed or cancelled bookings yet'}
            </h3>
            <p className="text-sage">
              {activeTab === 'upcoming'
                ? 'Schedule a residential, office, or deep spring clean across London in under two minutes.'
                : 'Past appointments and completion reports will appear here once finished.'}
            </p>
            {activeTab === 'upcoming' && (
              <div style={{ marginTop: '0.5rem' }}>
                <Link to="/book" className="btn btn-primary">
                  <span>Book Your Next Clean</span>
                </Link>
              </div>
            )}
          </div>
        ) : (
          <div className="customer-bookings-list">
            {displayedBookings.map((booking) => {
              const stageIdx = getStageIndex(booking);
              const completionReports =
                booking.reports || booking.completion_reports || [];
              const canModify = ![
                'completed',
                'cancelled',
                'on_the_way',
                'in_progress'
              ].includes(booking.status);

              return (
                <article
                  key={booking.id}
                  id={`customer-booking-${booking.reference_code}`}
                  className="customer-booking-card"
                >
                  <div className="customer-booking-head">
                    <div className="cluster">
                      <strong style={{ fontSize: '1.04rem' }}>
                        {booking.reference_code}
                      </strong>
                      <StatusBadge status={booking.status} />
                      <span className="text-sage" style={{ fontSize: '0.88rem' }}>
                        {booking.service_name}
                      </span>
                    </div>

                    <div className="cluster tabular-nums">
                      <strong className="text-forest" style={{ fontSize: '1.05rem' }}>
                        {formatGBP(booking.total_price_pence)}
                      </strong>
                      <StatusBadge
                        status={booking.payment_status || 'succeeded'}
                      />
                    </div>
                  </div>

                  <div className="customer-booking-body">
                    {/* Visual Step Progress Indicator */}
                    {booking.status === 'cancelled' ? (
                      <div className="alert alert-error">
                        <AlertCircle size={17} style={{ flexShrink: 0, marginTop: 2 }} />
                        <div>
                          <strong>Cancelled</strong>
                          {booking.cancellation_reason
                            ? ` — ${booking.cancellation_reason}`
                            : ''}
                          {Number(booking.refunded_amount_pence || 0) > 0 && (
                            <span style={{ marginLeft: 8, fontWeight: 600 }}>
                              (Refunded {formatGBP(booking.refunded_amount_pence)})
                            </span>
                          )}
                        </div>
                      </div>
                    ) : (
                      <div
                        className="status-stepper"
                        aria-label={`Progress for ${booking.reference_code}`}
                      >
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
                              <span className="status-step-label">
                                {stage.label}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* Core Columns */}
                    <div className="customer-booking-cols">
                      <div className="booking-detail-block">
                        <span className="booking-detail-label">
                          Date &amp; Arrival Window
                        </span>
                        <strong className="cluster" style={{ gap: '0.35rem' }}>
                          <Calendar size={14} className="text-brass" />
                          {formatDate(booking.scheduled_date)}
                        </strong>
                        <span className="text-sage">
                          <Clock
                            size={13}
                            style={{ display: 'inline', verticalAlign: '-2px', marginRight: 4 }}
                          />
                          {booking.scheduled_time} London time (
                          {formatDuration(booking.estimated_duration_mins)})
                        </span>
                      </div>

                      <div className="booking-detail-block">
                        <span className="booking-detail-label">
                          London Address
                        </span>
                        <span className="cluster" style={{ gap: '0.35rem', alignItems: 'flex-start' }}>
                          <MapPin
                            size={14}
                            className="text-brass"
                            style={{ marginTop: 3, flexShrink: 0 }}
                          />
                          <span>
                            {booking.address_line1}
                            {booking.address_line2
                              ? `, ${booking.address_line2}`
                              : ''}
                            <br />
                            {booking.city} <strong>{booking.postcode}</strong>
                          </span>
                        </span>
                      </div>

                      <div className="booking-detail-block">
                        <span className="booking-detail-label">
                          Assigned Specialist
                        </span>
                        {booking.cleaner_name ? (
                          <div className="cleaner-trust-badge">
                            <strong>{booking.cleaner_name}</strong>
                            {booking.cleaner_rating && (
                              <span className="cleaner-rating-pill tabular-nums">
                                <Star
                                  size={14}
                                  fill="currentColor"
                                  aria-hidden="true"
                                />
                                {Number(booking.cleaner_rating).toFixed(2)}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-sage">
                            Specialist assignment pending
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Sizing & Add-ons */}
                    <div className="cluster-between">
                      <span className="text-sage" style={{ fontSize: '0.85rem' }}>
                        {booking.service_slug === 'office'
                          ? `${booking.square_footage} sq ft · ${booking.bathrooms} washroom(s)`
                          : `${booking.bedrooms} bedroom(s) · ${booking.bathrooms} bathroom(s)`}
                      </span>

                      {Array.isArray(booking.addons) &&
                        booking.addons.length > 0 && (
                          <div className="addons-pill-row">
                            {booking.addons.map((a) => (
                              <span key={a.id || a.slug} className="addon-chip">
                                {a.name}
                              </span>
                            ))}
                          </div>
                        )}
                    </div>

                    {booking.cleaning_instructions && (
                      <div className="instructions-note">
                        <strong>Your Notes:</strong>{' '}
                        {booking.cleaning_instructions}
                      </div>
                    )}

                    {/* Completion Report & Photos Viewer */}
                    {completionReports.length > 0 && (
                      <div className="report-gallery">
                        <div className="cluster" style={{ gap: '0.45rem' }}>
                          <ImageIcon size={16} className="text-forest" />
                          <strong>Completion Report &amp; Photos</strong>
                        </div>
                        {completionReports.map((rep) => (
                          <div key={rep.id} className="report-item-row">
                            <div
                              className="stack-xs"
                              style={{ flex: '1 1 240px' }}
                            >
                              <strong>{rep.title}</strong>
                              {rep.notes && (
                                <p
                                  className="text-sage"
                                  style={{ fontSize: '0.85rem' }}
                                >
                                  {rep.notes}
                                </p>
                              )}
                              <span
                                className="text-muted"
                                style={{ fontSize: '0.75rem' }}
                              >
                                {rep.cleaner_name || 'Specialist'} ·{' '}
                                {formatDateTime(rep.created_at)}
                              </span>
                            </div>
                            {rep.photo_url && (
                              <button
                                type="button"
                                className="report-thumb-btn"
                                onClick={() => setLightboxPhoto(rep)}
                                aria-label={`Enlarge photo: ${rep.title}`}
                                title="Click to enlarge photo"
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

                  {/* Card Footer Actions */}
                  <div className="customer-booking-actions">
                    <span
                      className="cluster text-sage"
                      style={{ fontSize: '0.82rem' }}
                    >
                      <CreditCard size={14} />
                      <span>
                        {booking.card_last4
                          ? `${booking.card_brand || 'Card'} •••• ${booking.card_last4}`
                          : booking.card_brand || 'Stripe Checkout'}
                      </span>
                    </span>

                    <div className="cluster">
                      <button
                        id={`btn-details-${booking.id}`}
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => openDetailModal(booking)}
                      >
                        <span>Timeline</span>
                      </button>

                      {booking.status === 'on_the_way' && (
                        <span className="text-sage" style={{ fontSize: '0.8rem' }}>
                          Specialist on the way — changes closed
                        </span>
                      )}

                      {canModify && (
                        <>
                          <button
                            id={`btn-reschedule-${booking.id}`}
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => openRescheduleModal(booking)}
                            disabled={!booking.reschedule_preview?.allowed}
                            title={
                              booking.reschedule_preview?.allowed
                                ? 'Reschedule appointment'
                                : booking.reschedule_preview?.reason
                            }
                          >
                            <CalendarClock size={14} />
                            <span>Reschedule</span>
                          </button>

                          <button
                            id={`btn-cancel-${booking.id}`}
                            type="button"
                            className="btn btn-danger-outline btn-sm"
                            onClick={() => openCancelModal(booking)}
                            disabled={!booking.policy_preview?.allowed}
                          >
                            <X size={14} />
                            <span>Cancel</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {/* Timeline Detail Modal */}
      {detailBooking && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="detail-modal-title"
          onClick={() => setDetailBooking(null)}
        >
          <div
            ref={detailModalRef}
            tabIndex={-1}
            className="modal-panel"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <span className="eyebrow-brass">Appointment Log</span>
                <h3 id="detail-modal-title">{detailBooking.reference_code}</h3>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setDetailBooking(null)}
                aria-label="Close modal"
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>
            <div className="modal-body stack-md">
              {loadingDetail ? (
                <div className="loading-center" style={{ paddingBlock: '1.5rem' }}>
                  <div className="spinner" />
                  <span>Loading activity timeline...</span>
                </div>
              ) : Array.isArray(detailBooking.events) &&
                detailBooking.events.length > 0 ? (
                <div className="timeline">
                  {detailBooking.events.map((ev) => (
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
                <p className="text-sage">No activity recorded yet.</p>
              )}
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setDetailBooking(null)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Reschedule Modal */}
      {rescheduleTarget && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="customer-reschedule-title"
        >
          <div ref={rescheduleModalRef} tabIndex={-1} className="modal-panel">
            <div className="modal-header">
              <h3 id="customer-reschedule-title">
                Reschedule {rescheduleTarget.reference_code}
              </h3>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setRescheduleTarget(null)}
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
                    {rescheduleTarget.reschedule_preview?.allowed
                      ? `Eligible for free rescheduling (${rescheduleTarget.reschedule_preview.hoursRemaining}h notice remaining; ${rescheduleTarget.reschedule_preview.minRescheduleHours}h minimum).`
                      : rescheduleTarget.reschedule_preview?.reason}
                  </span>
                </div>

                <div className="field">
                  <label className="label" htmlFor="customer-reschedule-date">
                    New Date (London time)
                  </label>
                  <input
                    id="customer-reschedule-date"
                    type="date"
                    min={getLondonDateDaysAhead(1)}
                    className="input"
                    value={newDate}
                    onChange={(e) => setNewDate(e.target.value)}
                    required
                  />
                </div>

                <div className="field">
                  <span className="label">New Arrival Slot (Europe/London)</span>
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
                  <label className="label" htmlFor="customer-reschedule-reason">
                    Note (Optional)
                  </label>
                  <textarea
                    id="customer-reschedule-reason"
                    className="textarea"
                    placeholder="Reason for moving appointment..."
                    value={rescheduleReason}
                    onChange={(e) => setRescheduleReason(e.target.value)}
                  />
                </div>
              </div>

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setRescheduleTarget(null)}
                >
                  Cancel
                </button>
                <button
                  id="customer-confirm-reschedule-btn"
                  type="submit"
                  className="btn btn-primary"
                  disabled={rescheduling}
                >
                  {rescheduling ? 'Updating...' : 'Confirm New Time'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Cancel Modal */}
      {cancelTarget && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="customer-cancel-title"
        >
          <div ref={cancelModalRef} tabIndex={-1} className="modal-panel">
            <div className="modal-header">
              <h3 id="customer-cancel-title">
                Cancel {cancelTarget.reference_code}
              </h3>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setCancelTarget(null)}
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
                    <strong>Tiered Refund Preview</strong>
                    <strong className="text-forest" style={{ fontSize: '1.15rem' }}>
                      {formatGBP(
                        cancelTarget.policy_preview?.refundAmountPence || 0
                      )}
                    </strong>
                  </div>
                  <span className="text-sage">
                    Refund rate:{' '}
                    <strong>
                      {cancelTarget.policy_preview?.refundPercent ?? 0}%
                    </strong>{' '}
                    ({cancelTarget.policy_preview?.hoursRemaining ?? 0} hours
                    remaining).
                  </span>
                  <span className="text-muted" style={{ fontSize: '0.8rem' }}>
                    Policy: 100% if ≥{cancelTarget.policy_preview?.freeCancelHours}h,{' '}
                    {cancelTarget.policy_preview?.partialRefundPercent}% if{' '}
                    {cancelTarget.policy_preview?.partialCancelHours}–
                    {cancelTarget.policy_preview?.freeCancelHours}h, 0% under{' '}
                    {cancelTarget.policy_preview?.partialCancelHours}h.
                  </span>
                </div>

                <div className="field">
                  <label className="label" htmlFor="customer-cancel-reason">
                    Cancellation Reason (Optional)
                  </label>
                  <textarea
                    id="customer-cancel-reason"
                    className="textarea"
                    placeholder="Optional explanation..."
                    value={cancelReason}
                    onChange={(e) => setCancelReason(e.target.value)}
                  />
                </div>
              </div>

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setCancelTarget(null)}
                >
                  Keep Appointment
                </button>
                <button
                  id="customer-confirm-cancel-btn"
                  type="submit"
                  className="btn btn-danger"
                  disabled={cancelling}
                >
                  {cancelling ? 'Processing...' : 'Confirm Cancellation'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Claim Guest Booking Modal (2-Step OTP) */}
      {showClaimModal && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="claim-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowClaimModal(false);
          }}
        >
          <div
            ref={claimModalRef}
            tabIndex={-1}
            className="modal-panel"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <span className="eyebrow-brass">Step {claimStep} of 2</span>
                <h3 id="claim-modal-title">Claim Guest Booking</h3>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setShowClaimModal(false)}
                aria-label="Close modal"
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>

            {claimStep === 1 ? (
              <form onSubmit={handleSendClaimOtp}>
                <div className="modal-body stack-md">
                  {claimError && (
                    <div className="alert alert-error" role="alert">
                      <AlertCircle size={17} />
                      <span>{claimError}</span>
                    </div>
                  )}

                  <p className="text-sage" style={{ fontSize: '0.9rem' }}>
                    Enter the reference code of a guest booking (e.g.{' '}
                    <strong>TMC-2026-1008</strong>) placed with{' '}
                    <strong>{user?.email}</strong>. We will send a 6-digit
                    verification code to confirm ownership.
                  </p>

                  <div className="field">
                    <label className="label" htmlFor="claim-modal-ref">
                      Booking Reference Code
                    </label>
                    <input
                      id="claim-modal-ref"
                      type="text"
                      className="input"
                      placeholder="TMC-2026-1008"
                      value={claimRef}
                      onChange={(e) => setClaimRef(e.target.value)}
                      required
                    />
                  </div>

                  <div className="field">
                    <label className="label" htmlFor="claim-modal-email">
                      Account Email (Must Match Guest Booking)
                    </label>
                    <input
                      id="claim-modal-email"
                      type="email"
                      className="input"
                      value={user?.email || ''}
                      readOnly
                      aria-readonly="true"
                    />
                    <span className="text-muted" style={{ fontSize: '0.78rem' }}>
                      Only guest bookings placed with your registered email address can be claimed.
                    </span>
                  </div>
                </div>
                <div className="modal-footer">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setShowClaimModal(false)}
                  >
                    Cancel
                  </button>
                  <button
                    id="claim-send-otp-btn"
                    type="submit"
                    className="btn btn-primary"
                    disabled={sendingClaimOtp || !claimRef.trim()}
                  >
                    {sendingClaimOtp ? 'Sending Code...' : 'Send Verification Code'}
                  </button>
                </div>
              </form>
            ) : (
              <form onSubmit={handleClaimGuest}>
                <div className="modal-body stack-md">
                  {claimError && (
                    <div className="alert alert-error" role="alert">
                      <AlertCircle size={17} />
                      <span>{claimError}</span>
                    </div>
                  )}

                  {claimInfo && (
                    <div className="alert alert-info" role="status">
                      <CheckCircle2 size={17} style={{ flexShrink: 0, marginTop: 2 }} />
                      <span>{claimInfo}</span>
                    </div>
                  )}

                  <div className="cluster-between">
                    <span className="text-sage" style={{ fontSize: '0.88rem' }}>
                      Claiming reference: <strong>{claimRef}</strong>
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => {
                        setClaimStep(1);
                        setClaimError('');
                        setClaimInfo('');
                      }}
                    >
                      Change Reference
                    </button>
                  </div>

                  <div className="field">
                    <label className="label" htmlFor="claim-modal-otp">
                      6-Digit Verification Code
                    </label>
                    <input
                      id="claim-modal-otp"
                      type="text"
                      inputMode="numeric"
                      pattern="\d{6}"
                      maxLength={6}
                      className="input tabular-nums"
                      placeholder="123456"
                      value={claimOtp}
                      onChange={(e) =>
                        setClaimOtp(e.target.value.replace(/\D/g, '').slice(0, 6))
                      }
                      required
                    />
                  </div>

                  <div>
                    <button
                      id="claim-resend-otp-btn"
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => handleSendClaimOtp()}
                      disabled={sendingClaimOtp || claiming}
                    >
                      {sendingClaimOtp ? 'Sending...' : 'Resend Code'}
                    </button>
                  </div>
                </div>
                <div className="modal-footer">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => {
                      setClaimStep(1);
                      setClaimError('');
                    }}
                  >
                    Back
                  </button>
                  <button
                    id="claim-modal-submit"
                    type="submit"
                    className="btn btn-primary"
                    disabled={claiming || claimOtp.trim().length !== 6}
                  >
                    {claiming ? 'Verifying...' : 'Verify & Claim Booking'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* Photo Lightbox */}
      {lightboxPhoto && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="customer-lightbox-title"
          onClick={() => setLightboxPhoto(null)}
        >
          <div
            ref={lightboxModalRef}
            tabIndex={-1}
            className="modal-panel"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h3 id="customer-lightbox-title">{lightboxPhoto.title}</h3>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setLightboxPhoto(null)}
                aria-label="Close photo"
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
