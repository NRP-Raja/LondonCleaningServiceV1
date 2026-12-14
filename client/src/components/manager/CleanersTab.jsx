import { Calendar, Edit3, UserPlus } from 'lucide-react';
import { formatGBP } from '../../api/client.js';
import { WEEKLY_DAYS } from '../../utils/formatters.js';
import StatusBadge from '../StatusBadge.jsx';

export default function CleanersTab({
  cleaners,
  loadingCleaners,
  onOpenAddCleaner,
  onOpenEditCleaner,
  onOpenScheduleModal
}) {
  return (
    <div className="stack-md">
      <div className="cluster-between">
        <div>
          <h2>Cleaners &amp; Availability</h2>
          <p className="text-sage" style={{ fontSize: '0.88rem' }}>
            Manage London cleaning specialists, hourly rates, postcode zones, and weekly shifts.
          </p>
        </div>
        <button
          id="btn-add-cleaner"
          type="button"
          className="btn btn-primary"
          onClick={onOpenAddCleaner}
        >
          <UserPlus size={16} />
          <span>Add New Cleaner</span>
        </button>
      </div>

      <div className="table-wrap">
        {loadingCleaners ? (
          <div className="loading-center">
            <div className="spinner" />
            <span>Loading cleaner roster...</span>
          </div>
        ) : cleaners.length === 0 ? (
          <div className="empty-state" style={{ margin: '1rem' }}>
            No cleaners found.
          </div>
        ) : (
          <table className="data-table" id="mgr-cleaners-table">
            <thead>
              <tr>
                <th>Cleaner &amp; Code</th>
                <th>Status</th>
                <th>Postcode Coverage &amp; Skills</th>
                <th>Rate &amp; Record</th>
                <th>Working Days</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {cleaners.map((c) => {
                const weeklyDays = WEEKLY_DAYS.filter((w) =>
                  (c.availability || []).some(
                    (s) =>
                      !s.specific_date &&
                      s.is_available &&
                      Number(s.day_of_week) === w.day
                  )
                ).map((w) => w.short);

                return (
                  <tr key={c.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{c.full_name}</div>
                      <div className="mgr-subline">
                        {c.employee_code} · {c.email}
                      </div>
                      {c.phone && <div className="mgr-subline">{c.phone}</div>}
                    </td>
                    <td>
                      <div className="stack-xs">
                        <StatusBadge status={c.employment_status} />
                        {!c.is_active && (
                          <span className="badge badge-inactive">
                            Login Disabled
                          </span>
                        )}
                      </div>
                    </td>
                    <td>
                      <div className="mgr-chip-list" style={{ marginBottom: '0.35rem' }}>
                        {(c.coverage_postcodes || []).map((z) => (
                          <span key={z} className="mgr-chip mgr-chip-forest">
                            {z}
                          </span>
                        ))}
                      </div>
                      <div className="mgr-chip-list">
                        {(c.skills || []).map((sk) => (
                          <span key={sk} className="mgr-chip">
                            {sk}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="tabular-nums">
                      <div style={{ fontWeight: 600 }}>
                        {formatGBP(c.hourly_rate_pence)} / hr
                      </div>
                      <div className="mgr-subline">
                        ★ {Number(c.rating_avg || 4.9).toFixed(2)} ·{' '}
                        {c.completed_jobs_count} done · {c.active_jobs_count || 0} active
                      </div>
                    </td>
                    <td>
                      {weeklyDays.length > 0 ? (
                        <span style={{ fontSize: '0.82rem' }}>
                          {weeklyDays.join(', ')}
                        </span>
                      ) : (
                        <span className="text-muted">No weekly shifts</span>
                      )}
                    </td>
                    <td>
                      <div className="cluster" style={{ gap: '0.45rem' }}>
                        <button
                          id={`btn-edit-cleaner-${c.id}`}
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => onOpenEditCleaner(c)}
                        >
                          <Edit3 size={14} />
                          <span>Edit</span>
                        </button>
                        <button
                          id={`btn-schedule-cleaner-${c.id}`}
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => onOpenScheduleModal(c)}
                        >
                          <Calendar size={14} />
                          <span>Schedule</span>
                        </button>
                      </div>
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
