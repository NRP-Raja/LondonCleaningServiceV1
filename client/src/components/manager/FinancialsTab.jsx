import { BellRing, Download, FileSpreadsheet } from 'lucide-react';
import { formatDateTime, formatGBP } from '../../api/client.js';
import StatusBadge from '../StatusBadge.jsx';

export default function FinancialsTab({
  financials,
  financialSearch,
  setFinancialSearch,
  financialStatus,
  setFinancialStatus,
  loadingFinancials,
  runningReminders,
  downloadingKey,
  handleRunReminders,
  handleDownloadExport,
  openRefundModal
}) {
  return (
    <div className="stack-md">
      {/* Revenue Summary Cards */}
      <section className="kpi-grid" aria-label="Financial summary">
        <div className="kpi-card">
          <span className="kpi-label">Gross Revenue</span>
          <div className="kpi-value tabular-nums">
            {formatGBP(financials.summary?.grossRevenuePence ?? 0)}
          </div>
          <span className="kpi-meta">
            {financials.summary?.paymentCount ?? 0} settled payments
          </span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Total Refunded</span>
          <div
            className="kpi-value tabular-nums"
            style={{ color: 'var(--status-danger)' }}
          >
            {formatGBP(financials.summary?.totalRefundedPence ?? 0)}
          </div>
          <span className="kpi-meta">
            {financials.summary?.refundCount ?? 0} refunded transactions
          </span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Net Revenue</span>
          <div
            className="kpi-value tabular-nums"
            style={{ color: 'var(--brand-forest)' }}
          >
            {formatGBP(financials.summary?.netRevenuePence ?? 0)}
          </div>
          <span className="kpi-meta">GBP settled after refunds</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">24h Appointment Alerts</span>
          <div style={{ marginTop: '0.25rem' }}>
            <button
              id="btn-run-reminders"
              type="button"
              className="btn btn-brass btn-sm btn-block"
              disabled={runningReminders}
              onClick={handleRunReminders}
            >
              <BellRing size={15} />
              <span>
                {runningReminders
                  ? 'Dispatching...'
                  : 'Run 24h Appointment Reminders'}
              </span>
            </button>
          </div>
          <span className="kpi-meta">
            Deduplicated customer &amp; cleaner reminders
          </span>
        </div>
      </section>

      {/* Export Toolbar */}
      <section className="mgr-export-bar" aria-label="Export spreadsheets">
        <div>
          <h3>Download Operational &amp; Financial Reports</h3>
          <p className="text-sage" style={{ fontSize: '0.84rem' }}>
            Bookings export reflects active Overview filters; Financials export includes full GBP ledger &amp; summary sheet.
          </p>
        </div>
        <div className="mgr-export-buttons">
          <button
            id="btn-export-bookings-csv"
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={downloadingKey === 'bookings-csv'}
            onClick={() => handleDownloadExport('bookings', 'csv')}
          >
            <Download size={15} />
            <span>Export Bookings (CSV)</span>
          </button>
          <button
            id="btn-export-bookings-xlsx"
            type="button"
            className="btn btn-primary btn-sm"
            disabled={downloadingKey === 'bookings-xlsx'}
            onClick={() => handleDownloadExport('bookings', 'xlsx')}
          >
            <FileSpreadsheet size={15} />
            <span>Export Bookings (Excel .xlsx)</span>
          </button>
          <button
            id="btn-export-financials-csv"
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={downloadingKey === 'financials-csv'}
            onClick={() => handleDownloadExport('financials', 'csv')}
          >
            <Download size={15} />
            <span>Export Financials (CSV)</span>
          </button>
          <button
            id="btn-export-financials-xlsx"
            type="button"
            className="btn btn-primary btn-sm"
            disabled={downloadingKey === 'financials-xlsx'}
            onClick={() => handleDownloadExport('financials', 'xlsx')}
          >
            <FileSpreadsheet size={15} />
            <span>Export Financials (Excel .xlsx)</span>
          </button>
        </div>
      </section>

      {/* Payments Filter Bar */}
      <div className="filter-bar">
        <div className="field">
          <label className="label" htmlFor="fin-search">
            Search Payments
          </label>
          <input
            id="fin-search"
            type="search"
            className="input"
            placeholder="Booking ref, Payment ID, customer, service..."
            value={financialSearch}
            onChange={(e) => setFinancialSearch(e.target.value)}
          />
        </div>
        <div className="field">
          <label className="label" htmlFor="fin-status">
            Payment Status
          </label>
          <select
            id="fin-status"
            className="select"
            value={financialStatus}
            onChange={(e) => setFinancialStatus(e.target.value)}
          >
            <option value="">All statuses</option>
            <option value="succeeded">Paid</option>
            <option value="partially_refunded">Partially Refunded</option>
            <option value="refunded">Refunded</option>
            <option value="failed">Failed</option>
          </select>
        </div>
      </div>

      {/* Payments Ledger Table */}
      <div className="table-wrap">
        {loadingFinancials ? (
          <div className="loading-center">
            <div className="spinner" />
            <span>Loading GBP payment ledger...</span>
          </div>
        ) : (financials.payments || []).length === 0 ? (
          <div className="empty-state" style={{ margin: '1rem' }}>
            No payment transactions found.
          </div>
        ) : (
          <table className="data-table" id="mgr-financials-table">
            <thead>
              <tr>
                <th>Booking &amp; Payment ID</th>
                <th>Customer &amp; Service</th>
                <th>Paid (£)</th>
                <th>Refunded (£)</th>
                <th>Net (£)</th>
                <th>Card &amp; Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {(financials.payments || []).map((p) => {
                const net =
                  Number(p.amount_pence || 0) -
                  Number(p.refunded_amount_pence || 0);
                const refundable =
                  ['succeeded', 'partially_refunded'].includes(p.status) &&
                  net > 0;

                return (
                  <tr key={p.id}>
                    <td>
                      <div className="mgr-ref-cell">{p.reference_code}</div>
                      <div
                        className="mgr-subline"
                        style={{ fontFamily: 'monospace' }}
                      >
                        {p.provider_payment_id}
                      </div>
                      <div className="mgr-subline">
                        {formatDateTime(p.created_at)}
                      </div>
                    </td>
                    <td>
                      <div style={{ fontWeight: 600 }}>{p.customer_name}</div>
                      <div className="mgr-subline">{p.service_name}</div>
                    </td>
                    <td className="tabular-nums" style={{ fontWeight: 600 }}>
                      {formatGBP(p.amount_pence)}
                    </td>
                    <td className="tabular-nums text-danger">
                      {p.refunded_amount_pence > 0
                        ? formatGBP(p.refunded_amount_pence)
                        : '—'}
                    </td>
                    <td className="tabular-nums" style={{ fontWeight: 600 }}>
                      {formatGBP(net)}
                    </td>
                    <td>
                      <div className="stack-xs">
                        <StatusBadge status={p.status} />
                        <span className="mgr-subline">
                          {p.card_brand || 'Card'}{' '}
                          {p.card_last4 ? `•••• ${p.card_last4}` : ''}
                        </span>
                      </div>
                    </td>
                    <td>
                      {refundable ? (
                        <button
                          id={`btn-issue-refund-${p.id}`}
                          type="button"
                          className="btn btn-danger-outline btn-sm"
                          onClick={() => openRefundModal(p)}
                        >
                          Issue Refund
                        </button>
                      ) : (
                        <span className="text-muted" style={{ fontSize: '0.8rem' }}>
                          Settled
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
