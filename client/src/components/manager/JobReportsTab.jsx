import { formatDateTime, resolveAssetUrl } from '../../api/client.js';
import StatusBadge from '../StatusBadge.jsx';

export default function JobReportsTab({
  reports,
  reportFilters,
  setReportFilters,
  loadingReports,
  updatingReportId,
  onOpenLightbox,
  onUpdateReportStatus
}) {
  return (
    <div className="stack-md">
      <div>
        <h2>Cleaner Job Reports &amp; Site Photos</h2>
        <p className="text-sage" style={{ fontSize: '0.88rem' }}>
          Review property issues, inspect uploaded completion photos, and track resolution status.
        </p>
      </div>

      <div className="filter-bar">
        <div className="field">
          <label className="label" htmlFor="report-filter-type">
            Report Type
          </label>
          <select
            id="report-filter-type"
            className="select"
            value={reportFilters.reportType}
            onChange={(e) =>
              setReportFilters((f) => ({ ...f, reportType: e.target.value }))
            }
          >
            <option value="">All types</option>
            <option value="issue">Issue Reports</option>
            <option value="completion">Completion Reports</option>
          </select>
        </div>
        <div className="field">
          <label className="label" htmlFor="report-filter-severity">
            Severity
          </label>
          <select
            id="report-filter-severity"
            className="select"
            value={reportFilters.severity}
            onChange={(e) =>
              setReportFilters((f) => ({ ...f, severity: e.target.value }))
            }
          >
            <option value="">All severities</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </select>
        </div>
        <div className="field">
          <label className="label" htmlFor="report-filter-status">
            Resolution Status
          </label>
          <select
            id="report-filter-status"
            className="select"
            value={reportFilters.status}
            onChange={(e) =>
              setReportFilters((f) => ({ ...f, status: e.target.value }))
            }
          >
            <option value="">All statuses</option>
            <option value="open">Open</option>
            <option value="reviewed">Reviewed</option>
            <option value="resolved">Resolved</option>
          </select>
        </div>
      </div>

      <div className="table-wrap">
        {loadingReports ? (
          <div className="loading-center">
            <div className="spinner" />
            <span>Loading job reports...</span>
          </div>
        ) : reports.length === 0 ? (
          <div className="empty-state" style={{ margin: '1rem' }}>
            No cleaner reports match the selected filters.
          </div>
        ) : (
          <table className="data-table" id="mgr-reports-table">
            <thead>
              <tr>
                <th>Booking &amp; Cleaner</th>
                <th>Type &amp; Severity</th>
                <th>Title &amp; Notes</th>
                <th>Photo</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {reports.map((rep) => (
                <tr key={rep.id}>
                  <td>
                    <div className="mgr-ref-cell">{rep.reference_code}</div>
                    <div className="mgr-subline">
                      {rep.cleaner_name} · {rep.postcode}
                    </div>
                    <div className="mgr-subline">
                      {formatDateTime(rep.created_at)}
                    </div>
                  </td>
                  <td>
                    <div className="stack-xs">
                      <StatusBadge status={rep.report_type} />
                      <StatusBadge status={rep.severity} />
                    </div>
                  </td>
                  <td>
                    <div style={{ fontWeight: 600 }}>{rep.title}</div>
                    <div className="mgr-subline">{rep.notes || '—'}</div>
                  </td>
                  <td>
                    {rep.photo_url ? (
                      <button
                        type="button"
                        className="mgr-report-thumb-btn"
                        aria-label={`Enlarge photo for ${rep.reference_code}`}
                        onClick={() => onOpenLightbox(rep)}
                      >
                        <img src={resolveAssetUrl(rep.photo_url)} alt={rep.title} />
                      </button>
                    ) : (
                      <span className="text-muted" style={{ fontSize: '0.8rem' }}>
                        No photo
                      </span>
                    )}
                  </td>
                  <td>
                    <StatusBadge status={rep.status} />
                  </td>
                  <td>
                    <div className="cluster" style={{ gap: '0.45rem' }}>
                      {rep.status !== 'reviewed' && (
                        <button
                          id={`btn-report-review-${rep.id}`}
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={updatingReportId !== null}
                          onClick={() => onUpdateReportStatus(rep.id, 'reviewed')}
                        >
                          {updatingReportId === rep.id
                            ? 'Updating...'
                            : 'Mark Reviewed'}
                        </button>
                      )}
                      {rep.status !== 'resolved' && (
                        <button
                          id={`btn-report-resolve-${rep.id}`}
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={updatingReportId !== null}
                          onClick={() => onUpdateReportStatus(rep.id, 'resolved')}
                        >
                          {updatingReportId === rep.id
                            ? 'Updating...'
                            : 'Mark Resolved'}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
