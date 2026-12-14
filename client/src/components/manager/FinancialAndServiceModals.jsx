import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import {
  api,
  createIdempotencyKey,
  formatDateTime,
  formatGBP,
  resolveAssetUrl
} from '../../api/client.js';
import { useModalA11y } from '../../hooks/useModalA11y.js';

function penceToInputGbp(pence) {
  return (Number(pence || 0) / 100).toFixed(2);
}

function inputGbpToPence(val) {
  const parsed = Number(val);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.round(parsed * 100);
}

function PhotoLightboxModal({ lightboxReport, onClose }) {
  const isOpen = Boolean(lightboxReport);
  const panelRef = useRef(null);
  useModalA11y(isOpen, onClose, panelRef);

  if (!isOpen) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="lightbox-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-panel mgr-modal-lg" ref={panelRef}>
        <div className="modal-header">
          <div>
            <h2 id="lightbox-title">
              {lightboxReport.reference_code} · {lightboxReport.title}
            </h2>
            <div className="mgr-subline">
              Uploaded by {lightboxReport.cleaner_name} ·{' '}
              {formatDateTime(lightboxReport.created_at)}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="Close photo lightbox"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>
        <div className="modal-body stack-md">
          <img
            src={resolveAssetUrl(lightboxReport.photo_url)}
            alt={lightboxReport.title}
            className="mgr-lightbox-img"
          />
          {lightboxReport.notes && (
            <p style={{ fontSize: '0.9rem' }}>{lightboxReport.notes}</p>
          )}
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

function RefundModal({
  refundTarget,
  onClose,
  showToast,
  onRefundSuccess
}) {
  const isOpen = Boolean(refundTarget);
  const panelRef = useRef(null);
  const [refundAmountGbp, setRefundAmountGbp] = useState('');
  const [refundReason, setRefundReason] = useState('');
  const [submittingRefund, setSubmittingRefund] = useState(false);

  const submittingRefundRef = useRef(false);
  const refundIdempotencyKeyRef = useRef(null);
  const refundAttemptSignatureRef = useRef('');

  useEffect(() => {
    if (!refundTarget) {
      refundIdempotencyKeyRef.current = null;
      refundAttemptSignatureRef.current = '';
      return;
    }
    const remaining =
      Number(refundTarget.amount_pence || 0) -
      Number(refundTarget.refunded_amount_pence || 0);
    refundIdempotencyKeyRef.current = null;
    refundAttemptSignatureRef.current = '';
    setRefundAmountGbp(penceToInputGbp(remaining));
    setRefundReason('Manager courtesy refund');
  }, [refundTarget]);

  const handleClose = () => {
    refundIdempotencyKeyRef.current = null;
    refundAttemptSignatureRef.current = '';
    onClose();
  };

  useModalA11y(isOpen, handleClose, panelRef);

  const handleSubmitRefund = async (e) => {
    e.preventDefault();
    if (submittingRefundRef.current) return;
    if (!refundTarget) return;
    submittingRefundRef.current = true;
    setSubmittingRefund(true);
    try {
      const amountPence = inputGbpToPence(refundAmountGbp);
      const refundSignature = JSON.stringify({
        paymentId: refundTarget.id,
        amount_pence: amountPence,
        reason: refundReason
      });
      if (
        !refundIdempotencyKeyRef.current ||
        refundAttemptSignatureRef.current !== refundSignature
      ) {
        refundIdempotencyKeyRef.current = createIdempotencyKey();
        refundAttemptSignatureRef.current = refundSignature;
      }
      const idempotencyKey = refundIdempotencyKeyRef.current;

      const res = await api.post(
        `/api/manager/payments/${refundTarget.id}/refund`,
        {
          amount_pence: amountPence,
          reason: refundReason
        },
        { headers: { 'Idempotency-Key': idempotencyKey } }
      );
      showToast(
        'success',
        `Issued ${formatGBP(res.refund.refundIncrementPence)} refund on ${refundTarget.reference_code}.`
      );
      handleClose();
      await onRefundSuccess();
    } catch (err) {
      if (err?.code === 'IDEMPOTENCY_KEY_CONFLICT') {
        refundIdempotencyKeyRef.current = null;
        refundAttemptSignatureRef.current = '';
      }
      showToast('error', err.message || 'Failed to issue refund.');
    } finally {
      submittingRefundRef.current = false;
      setSubmittingRefund(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="refund-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div className="modal-panel" ref={panelRef}>
        <div className="modal-header">
          <h2 id="refund-modal-title">
            Issue Refund · {refundTarget.reference_code}
          </h2>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="Close refund modal"
            onClick={handleClose}
          >
            <X size={18} />
          </button>
        </div>
        <form onSubmit={handleSubmitRefund}>
          <div className="modal-body stack-md">
            <div className="mgr-detail-block">
              <div className="mgr-detail-row">
                <span className="mgr-detail-label">Customer</span>
                <strong>{refundTarget.customer_name}</strong>
              </div>
              <div className="mgr-detail-row">
                <span className="mgr-detail-label">Original Paid</span>
                <strong className="tabular-nums">
                  {formatGBP(refundTarget.amount_pence)}
                </strong>
              </div>
              <div className="mgr-detail-row">
                <span className="mgr-detail-label">Already Refunded</span>
                <span className="tabular-nums">
                  {formatGBP(refundTarget.refunded_amount_pence || 0)}
                </span>
              </div>
              <div className="mgr-detail-row">
                <span className="mgr-detail-label">Remaining Refundable</span>
                <strong className="tabular-nums text-forest">
                  {formatGBP(
                    Number(refundTarget.amount_pence || 0) -
                      Number(refundTarget.refunded_amount_pence || 0)
                  )}
                </strong>
              </div>
            </div>

            <div className="field">
              <label className="label" htmlFor="refund-amount-gbp">
                Refund Amount (£)
              </label>
              <input
                id="refund-amount-gbp"
                type="number"
                step="0.01"
                min="0.01"
                max={(
                  (Number(refundTarget.amount_pence || 0) -
                    Number(refundTarget.refunded_amount_pence || 0)) /
                  100
                ).toFixed(2)}
                className="input tabular-nums"
                required
                value={refundAmountGbp}
                onChange={(e) => setRefundAmountGbp(e.target.value)}
              />
            </div>
            <div className="field">
              <label className="label" htmlFor="refund-reason">
                Refund Reason
              </label>
              <input
                id="refund-reason"
                type="text"
                className="input"
                required
                value={refundReason}
                onChange={(e) => setRefundReason(e.target.value)}
              />
            </div>
          </div>
          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleClose}
            >
              Cancel
            </button>
            <button
              id="btn-confirm-refund"
              type="submit"
              className="btn btn-danger"
              disabled={submittingRefund}
            >
              {submittingRefund ? 'Processing...' : 'Confirm GBP Refund'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default function FinancialAndServiceModals({
  lightboxReport,
  setLightboxReport,
  refundTarget,
  setRefundTarget,
  showToast,
  onRefundSuccess
}) {
  return (
    <>
      <PhotoLightboxModal
        lightboxReport={lightboxReport}
        onClose={() => setLightboxReport(null)}
      />
      <RefundModal
        refundTarget={refundTarget}
        onClose={() => setRefundTarget(null)}
        showToast={showToast}
        onRefundSuccess={onRefundSuccess}
      />
    </>
  );
}
