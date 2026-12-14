import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import {
  api,
  createIdempotencyKey,
  formatDate,
  formatDateTime,
  formatGBP
} from '../../api/client.js';
import { useModalA11y } from '../../hooks/useModalA11y.js';
import { formatDuration } from '../../utils/formatters.js';
import StatusBadge from '../StatusBadge.jsx';

export default function BookingControlModal({
  isOpen,
  onClose,
  todayIso,
  bookingDetail,
  loadingBookingDetail,
  onReloadBooking,
  onRefreshOperationalViews,
  showToast
}) {
  const panelRef = useRef(null);
  const [modalActionTab, setModalActionTab] = useState('assign');
  const [selectedCleanerId, setSelectedCleanerId] = useState('');
  const [forceAssign, setForceAssign] = useState(false);
  const [rescheduleDate, setRescheduleDate] = useState('');
  const [rescheduleTime, setRescheduleTime] = useState('');
  const [rescheduleReason, setRescheduleReason] = useState('');
  const [cancelReason, setCancelReason] = useState('');
  const [cancelOverridePercent, setCancelOverridePercent] = useState('');
  const [mutatingBooking, setMutatingBooking] = useState(false);

  const mutatingBookingRef = useRef(false);
  const cancelIdempotencyKeyRef = useRef(null);
  const cancelAttemptSignatureRef = useRef('');

  const handleClose = () => {
    cancelIdempotencyKeyRef.current = null;
    cancelAttemptSignatureRef.current = '';
    onClose();
  };

  useModalA11y(isOpen, handleClose, panelRef);

  useEffect(() => {
    if (!isOpen) {
      cancelIdempotencyKeyRef.current = null;
      cancelAttemptSignatureRef.current = '';
      return;
    }
    setModalActionTab('assign');
    setForceAssign(false);
    setCancelReason('');
    setCancelOverridePercent('');
    setRescheduleReason('');
  }, [isOpen]);

  useEffect(() => {
    if (!bookingDetail?.booking) return;
    cancelIdempotencyKeyRef.current = null;
    cancelAttemptSignatureRef.current = '';
    setModalActionTab('assign');
    setForceAssign(false);
    setCancelReason('');
    setCancelOverridePercent('');
    setRescheduleReason('');

    const b = bookingDetail.booking;
    const defaultCandidate =
      bookingDetail.candidate_cleaners?.find((c) => c.is_currently_assigned) ||
      bookingDetail.candidate_cleaners?.find((c) => c.available && c.covers_postcode) ||
      bookingDetail.candidate_cleaners?.find((c) => c.available) ||
      bookingDetail.candidate_cleaners?.[0];
    setSelectedCleanerId(
      b.cleaner_id ? String(b.cleaner_id) : defaultCandidate ? String(defaultCandidate.id) : ''
    );
    setRescheduleDate(b.scheduled_date || todayIso);
    setRescheduleTime(b.scheduled_time || '10:00');
  }, [bookingDetail, todayIso]);

  const handleAssignCleaner = async (e) => {
    e.preventDefault();
    if (mutatingBookingRef.current) return;
    if (!bookingDetail?.booking?.id || !selectedCleanerId) return;
    mutatingBookingRef.current = true;
    setMutatingBooking(true);
    try {
      const payload = {
        cleaner_id: Number(selectedCleanerId),
        force: forceAssign
      };
      if (
        bookingDetail.booking.version !== undefined &&
        bookingDetail.booking.version !== null
      ) {
        payload.expected_version = bookingDetail.booking.version;
      }
      await api.patch(
        `/api/manager/bookings/${bookingDetail.booking.id}/assign`,
        payload
      );
      showToast(
        'success',
        `Cleaner assigned to booking ${bookingDetail.booking.reference_code}.`
      );
      await onReloadBooking(bookingDetail.booking.id);
      await onRefreshOperationalViews();
    } catch (err) {
      showToast('error', err.message || 'Unable to assign cleaner.');
    } finally {
      mutatingBookingRef.current = false;
      setMutatingBooking(false);
    }
  };

  const handleRescheduleBooking = async (e) => {
    e.preventDefault();
    if (mutatingBookingRef.current) return;
    if (!bookingDetail?.booking?.id) return;
    mutatingBookingRef.current = true;
    setMutatingBooking(true);
    try {
      const payload = {
        scheduled_date: rescheduleDate,
        scheduled_time: rescheduleTime,
        reason: rescheduleReason
      };
      if (
        bookingDetail.booking.version !== undefined &&
        bookingDetail.booking.version !== null
      ) {
        payload.expected_version = bookingDetail.booking.version;
      }
      await api.post(
        `/api/manager/bookings/${bookingDetail.booking.id}/reschedule`,
        payload
      );
      showToast(
        'success',
        `Booking ${bookingDetail.booking.reference_code} rescheduled to ${formatDate(rescheduleDate)} at ${rescheduleTime}.`
      );
      await onReloadBooking(bookingDetail.booking.id);
      await onRefreshOperationalViews();
    } catch (err) {
      showToast('error', err.message || 'Unable to reschedule booking.');
    } finally {
      mutatingBookingRef.current = false;
      setMutatingBooking(false);
    }
  };

  const handleCancelBooking = async (e) => {
    e.preventDefault();
    if (mutatingBookingRef.current) return;
    if (!bookingDetail?.booking?.id) return;
    mutatingBookingRef.current = true;
    setMutatingBooking(true);
    try {
      const payload = { reason: cancelReason };
      if (cancelOverridePercent !== '') {
        payload.override_refund_percent = Number(cancelOverridePercent);
      }
      if (
        bookingDetail.booking.version !== undefined &&
        bookingDetail.booking.version !== null
      ) {
        payload.expected_version = bookingDetail.booking.version;
      }

      const cancelSignature = JSON.stringify({
        bookingId: bookingDetail.booking.id,
        reason: payload.reason,
        override_refund_percent: payload.override_refund_percent ?? null,
        expected_version: payload.expected_version ?? null
      });
      if (
        !cancelIdempotencyKeyRef.current ||
        cancelAttemptSignatureRef.current !== cancelSignature
      ) {
        cancelIdempotencyKeyRef.current = createIdempotencyKey();
        cancelAttemptSignatureRef.current = cancelSignature;
      }
      const idempotencyKey = cancelIdempotencyKeyRef.current;

      const res = await api.post(
        `/api/manager/bookings/${bookingDetail.booking.id}/cancel`,
        payload,
        { headers: { 'Idempotency-Key': idempotencyKey } }
      );
      cancelIdempotencyKeyRef.current = null;
      cancelAttemptSignatureRef.current = '';
      const refundText = res.refund?.refundIncrementPence
        ? ` Refund of ${formatGBP(res.refund.refundIncrementPence)} processed.`
        : '';
      showToast(
        'success',
        `Booking ${bookingDetail.booking.reference_code} cancelled.${refundText}`
      );
      await onReloadBooking(bookingDetail.booking.id);
      await onRefreshOperationalViews();
    } catch (err) {
      if (
        err?.code === 'IDEMPOTENCY_KEY_CONFLICT' ||
        err?.code === 'CONCURRENT_MODIFICATION'
      ) {
        cancelIdempotencyKeyRef.current = null;
        cancelAttemptSignatureRef.current = '';
      }
      showToast('error', err.message || 'Unable to cancel booking.');
    } finally {
      mutatingBookingRef.current = false;
      setMutatingBooking(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="booking-control-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div className="modal-panel mgr-modal-lg" ref={panelRef}>
        <div className="modal-header">
          <div>
            <h2 id="booking-control-title">
              {bookingDetail?.booking
                ? `Booking ${bookingDetail.booking.reference_code}`
                : 'Loading Booking...'}
            </h2>
            {bookingDetail?.booking && (
              <div className="cluster" style={{ marginTop: '0.35rem' }}>
                <StatusBadge status={bookingDetail.booking.status} />
                <StatusBadge
                  status={bookingDetail.booking.payment_status || 'pending'}
                />
              </div>
            )}
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="Close booking control modal"
            onClick={handleClose}
          >
            <X size={18} />
          </button>
        </div>

        <div className="modal-body stack-md">
          {loadingBookingDetail || !bookingDetail ? (
            <div className="loading-center">
              <div className="spinner" />
              <span>Checking London cleaner availability...</span>
            </div>
          ) : (
            <>
              <div className="mgr-modal-grid">
                <div className="mgr-detail-block">
                  <h3>Appointment &amp; Property</h3>
                  <div className="mgr-detail-row">
                    <span className="mgr-detail-label">Service</span>
                    <strong>{bookingDetail.booking.service_name}</strong>
                  </div>
                  <div className="mgr-detail-row">
                    <span className="mgr-detail-label">Scheduled</span>
                    <strong className="tabular-nums">
                      {formatDate(bookingDetail.booking.scheduled_date)} at{' '}
                      {bookingDetail.booking.scheduled_time} (
                      {formatDuration(bookingDetail.booking.estimated_duration_mins)})
                    </strong>
                  </div>
                  <div className="mgr-detail-row">
                    <span className="mgr-detail-label">Address</span>
                    <span style={{ textAlign: 'right' }}>
                      {bookingDetail.booking.address_line1}
                      {bookingDetail.booking.address_line2
                        ? `, ${bookingDetail.booking.address_line2}`
                        : ''}
                      , <strong>{bookingDetail.booking.postcode}</strong>
                    </span>
                  </div>
                  <div className="mgr-detail-row">
                    <span className="mgr-detail-label">Property Size</span>
                    <span>
                      {bookingDetail.booking.bedrooms} bed ·{' '}
                      {bookingDetail.booking.bathrooms} bath
                      {bookingDetail.booking.square_footage
                        ? ` · ${bookingDetail.booking.square_footage} sq ft`
                        : ''}
                    </span>
                  </div>
                  {bookingDetail.booking.addons?.length > 0 && (
                    <div className="mgr-detail-row">
                      <span className="mgr-detail-label">Add-ons</span>
                      <span style={{ textAlign: 'right' }}>
                        {bookingDetail.booking.addons
                          .map((a) => a.name)
                          .join(', ')}
                      </span>
                    </div>
                  )}
                  {bookingDetail.booking.cleaning_instructions && (
                    <div
                      className="alert alert-info"
                      style={{ padding: '0.6rem 0.75rem', fontSize: '0.82rem' }}
                    >
                      <span>
                        <strong>Notes:</strong>{' '}
                        {bookingDetail.booking.cleaning_instructions}
                      </span>
                    </div>
                  )}
                </div>

                <div className="mgr-detail-block">
                  <h3>Customer &amp; Payment</h3>
                  <div className="mgr-detail-row">
                    <span className="mgr-detail-label">Customer</span>
                    <strong>
                      {bookingDetail.booking.customer_name || 'Guest'}
                    </strong>
                  </div>
                  <div className="mgr-detail-row">
                    <span className="mgr-detail-label">Email</span>
                    <span>{bookingDetail.booking.customer_email || '—'}</span>
                  </div>
                  <div className="mgr-detail-row">
                    <span className="mgr-detail-label">Phone</span>
                    <span>{bookingDetail.booking.customer_phone || '—'}</span>
                  </div>
                  <div className="mgr-detail-row">
                    <span className="mgr-detail-label">Subtotal / VAT</span>
                    <span className="tabular-nums">
                      {formatGBP(bookingDetail.booking.subtotal_pence)} +{' '}
                      {formatGBP(bookingDetail.booking.vat_pence)}
                    </span>
                  </div>
                  <div className="mgr-detail-row">
                    <span className="mgr-detail-label">Total Paid</span>
                    <strong className="tabular-nums">
                      {formatGBP(bookingDetail.booking.total_price_pence)}
                    </strong>
                  </div>
                  {Number(bookingDetail.booking.refunded_amount_pence || 0) > 0 && (
                    <div className="mgr-detail-row text-danger">
                      <span>Refunded</span>
                      <strong className="tabular-nums">
                        {formatGBP(bookingDetail.booking.refunded_amount_pence)}
                      </strong>
                    </div>
                  )}
                  <div className="mgr-detail-row">
                    <span className="mgr-detail-label">Assigned Cleaner</span>
                    <strong>
                      {bookingDetail.booking.cleaner_name || 'Unassigned'}
                    </strong>
                  </div>
                </div>
              </div>

              {/* Action Controls (Assign / Reschedule / Cancel) */}
              {!['completed', 'cancelled'].includes(
                bookingDetail.booking.status
              ) ? (
                <div className="card-subtle" style={{ padding: '1rem' }}>
                  <div className="mgr-action-tabs">
                    <button
                      id="modal-tab-assign"
                      type="button"
                      className={`btn btn-sm ${
                        modalActionTab === 'assign'
                          ? 'btn-primary'
                          : 'btn-secondary'
                      }`}
                      onClick={() => setModalActionTab('assign')}
                    >
                      Assign / Reassign Cleaner
                    </button>
                    <button
                      id="modal-tab-reschedule"
                      type="button"
                      className={`btn btn-sm ${
                        modalActionTab === 'reschedule'
                          ? 'btn-primary'
                          : 'btn-secondary'
                      }`}
                      onClick={() => setModalActionTab('reschedule')}
                    >
                      Reschedule
                    </button>
                    <button
                      id="modal-tab-cancel"
                      type="button"
                      className={`btn btn-sm ${
                        modalActionTab === 'cancel'
                          ? 'btn-danger'
                          : 'btn-danger-outline'
                      }`}
                      onClick={() => setModalActionTab('cancel')}
                    >
                      Cancel &amp; Refund
                    </button>
                  </div>

                  {modalActionTab === 'assign' && (
                    <form onSubmit={handleAssignCleaner} className="stack-sm">
                      <div className="mgr-candidate-list">
                        {(bookingDetail.candidate_cleaners || []).map((cln) => (
                          <button
                            key={cln.id}
                            type="button"
                            className={`mgr-candidate-item ${
                              String(cln.id) === selectedCleanerId
                                ? 'selected'
                                : ''
                            }`}
                            onClick={() => setSelectedCleanerId(String(cln.id))}
                          >
                            <div>
                              <div style={{ fontWeight: 600 }}>
                                {cln.full_name} ({cln.employee_code})
                              </div>
                              <div className="mgr-subline">
                                ★ {Number(cln.rating_avg || 4.9).toFixed(2)} ·{' '}
                                {formatGBP(cln.hourly_rate_pence)}/hr · Zones:{' '}
                                {(cln.coverage_postcodes || []).join(', ')}
                              </div>
                              {!cln.available && cln.reason && (
                                <div
                                  className="mgr-subline"
                                  style={{ color: 'var(--status-danger)' }}
                                >
                                  {cln.reason}
                                </div>
                              )}
                            </div>
                            <div className="stack-xs" style={{ alignItems: 'flex-end' }}>
                              <span
                                className={`badge ${
                                  cln.available
                                    ? 'badge-available'
                                    : 'badge-cancelled'
                                }`}
                              >
                                {cln.available ? 'Available' : 'Unavailable'}
                              </span>
                              {cln.covers_postcode && (
                                <span className="mgr-chip mgr-chip-forest">
                                  Covers zone
                                </span>
                              )}
                            </div>
                          </button>
                        ))}
                      </div>

                      <label className="cluster" style={{ fontSize: '0.84rem' }}>
                        <input
                          id="chk-force-assign"
                          type="checkbox"
                          checked={forceAssign}
                          onChange={(e) => setForceAssign(e.target.checked)}
                        />
                        <span>
                          Force assign even if cleaner schedule has a conflict
                        </span>
                      </label>

                      <div className="cluster" style={{ justifyContent: 'flex-end' }}>
                        <button
                          id="btn-confirm-assign"
                          type="submit"
                          className="btn btn-primary"
                          disabled={!selectedCleanerId || mutatingBooking}
                        >
                          {mutatingBooking ? 'Assigning...' : 'Assign Cleaner'}
                        </button>
                      </div>
                    </form>
                  )}

                  {modalActionTab === 'reschedule' && (
                    <form onSubmit={handleRescheduleBooking} className="stack-sm">
                      <div className="form-grid">
                        <div className="field">
                          <label className="label" htmlFor="mgr-reschedule-date">
                            New Date
                          </label>
                          <input
                            id="mgr-reschedule-date"
                            type="date"
                            className="input"
                            value={rescheduleDate}
                            onChange={(e) => setRescheduleDate(e.target.value)}
                            required
                          />
                        </div>
                        <div className="field">
                          <label className="label" htmlFor="mgr-reschedule-time">
                            New Time
                          </label>
                          <input
                            id="mgr-reschedule-time"
                            type="time"
                            className="input"
                            value={rescheduleTime}
                            onChange={(e) => setRescheduleTime(e.target.value)}
                            required
                          />
                        </div>
                      </div>
                      <div className="field">
                        <label className="label" htmlFor="mgr-reschedule-reason">
                          Reason (optional)
                        </label>
                        <input
                          id="mgr-reschedule-reason"
                          type="text"
                          className="input"
                          placeholder="e.g., Adjusted per customer concierge request"
                          value={rescheduleReason}
                          onChange={(e) => setRescheduleReason(e.target.value)}
                        />
                      </div>
                      <div className="cluster" style={{ justifyContent: 'flex-end' }}>
                        <button
                          id="btn-confirm-reschedule"
                          type="submit"
                          className="btn btn-primary"
                          disabled={mutatingBooking}
                        >
                          {mutatingBooking
                            ? 'Updating...'
                            : 'Confirm Reschedule'}
                        </button>
                      </div>
                    </form>
                  )}

                  {modalActionTab === 'cancel' && (
                    <form onSubmit={handleCancelBooking} className="stack-sm">
                      <div className="form-grid">
                        <div className="field">
                          <label className="label" htmlFor="mgr-cancel-reason">
                            Cancellation Reason
                          </label>
                          <input
                            id="mgr-cancel-reason"
                            type="text"
                            className="input"
                            placeholder="Reason for cancelling booking"
                            value={cancelReason}
                            onChange={(e) => setCancelReason(e.target.value)}
                          />
                        </div>
                        <div className="field">
                          <label className="label" htmlFor="mgr-cancel-override">
                            Refund Override % (0–100, optional)
                          </label>
                          <input
                            id="mgr-cancel-override"
                            type="number"
                            min="0"
                            max="100"
                            className="input tabular-nums"
                            placeholder="Leave blank for standard policy"
                            value={cancelOverridePercent}
                            onChange={(e) =>
                              setCancelOverridePercent(e.target.value)
                            }
                          />
                        </div>
                      </div>
                      <div className="cluster" style={{ justifyContent: 'flex-end' }}>
                        <button
                          id="btn-confirm-cancel"
                          type="submit"
                          className="btn btn-danger"
                          disabled={mutatingBooking}
                        >
                          {mutatingBooking
                            ? 'Cancelling...'
                            : 'Cancel Booking'}
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              ) : (
                <div className="alert alert-info">
                  <span>
                    This booking is already <strong>{bookingDetail.booking.status}</strong> and cannot be reassigned, rescheduled, or cancelled.
                  </span>
                </div>
              )}

              {/* Audit Timeline */}
              {bookingDetail.events?.length > 0 && (
                <div className="mgr-detail-block">
                  <h3>Audit Timeline</h3>
                  <div className="timeline">
                    {bookingDetail.events.map((ev) => (
                      <div key={ev.id} className="timeline-item">
                        <div style={{ fontSize: '0.86rem', fontWeight: 600 }}>
                          {ev.event_type.replace(/_/g, ' ')}
                          {ev.to_status ? ` → ${ev.to_status}` : ''}
                        </div>
                        <div className="mgr-subline">
                          {ev.actor_name || ev.actor_role || 'system'} ·{' '}
                          {formatDateTime(ev.created_at)}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
