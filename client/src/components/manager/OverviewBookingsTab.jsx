import { useMemo } from 'react';
import { ChevronLeft, ChevronRight, Sparkles } from 'lucide-react';
import { formatDate, formatGBP } from '../../api/client.js';
import { formatDuration, WEEKLY_DAYS } from '../../utils/formatters.js';
import StatusBadge from '../StatusBadge.jsx';

const BOOKING_STATUS_OPTIONS = [
  'all',
  'confirmed',
  'assigned',
  'on_the_way',
  'in_progress',
  'rescheduled',
  'completed',
  'cancelled'
];

function enumerateDays(dateFrom, dateTo) {
  if (!dateFrom || !dateTo) return [];
  const [y1, m1, d1] = dateFrom.split('-').map(Number);
  const [y2, m2, d2] = dateTo.split('-').map(Number);
  const cur = new Date(Date.UTC(y1, m1 - 1, d1));
  const end = new Date(Date.UTC(y2, m2 - 1, d2));
  const out = [];
  let guard = 0;
  while (cur <= end && guard < 45) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
    guard += 1;
  }
  return out;
}

export default function OverviewBookingsTab({
  todayIso,
  liveCleaners,
  bookingsData,
  loadingBookings,
  cleaners,
  viewMode,
  setViewMode,
  anchorDate,
  setAnchorDate,
  statusFilter,
  setStatusFilter,
  cleanerFilter,
  setCleanerFilter,
  searchFilter,
  setSearchFilter,
  unassignedOnly,
  setUnassignedOnly,
  selectedDayFilter,
  setSelectedDayFilter,
  handleStepDate,
  openBookingControl
}) {
  const dayStatsMap = useMemo(() => {
    const map = {};
    for (const b of bookingsData.bookings || []) {
      const key = b.scheduled_date;
      if (!map[key]) {
        map[key] = { count: 0, unassigned: 0, revenuePence: 0 };
      }
      map[key].count += 1;
      if (!b.cleaner_id && !['cancelled', 'completed'].includes(b.status)) {
        map[key].unassigned += 1;
      }
      if (b.status !== 'cancelled') {
        map[key].revenuePence += Number(b.total_price_pence || 0);
      }
    }
    return map;
  }, [bookingsData.bookings]);

  const weekDaysList = useMemo(() => {
    if (viewMode !== 'week') return [];
    return enumerateDays(
      bookingsData.range?.dateFrom,
      bookingsData.range?.dateTo
    );
  }, [viewMode, bookingsData.range]);

  const monthCalendarCells = useMemo(() => {
    if (viewMode !== 'month' || !bookingsData.range?.dateFrom) return [];
    const days = enumerateDays(
      bookingsData.range.dateFrom,
      bookingsData.range.dateTo
    );
    if (days.length === 0) return [];
    const [y, m, d] = days[0].split('-').map(Number);
    const firstDow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const leadingBlanks = firstDow === 0 ? 6 : firstDow - 1;
    const cells = [];
    for (let i = 0; i < leadingBlanks; i++) {
      cells.push({ type: 'blank', key: `blank-${i}` });
    }
    for (const iso of days) {
      cells.push({ type: 'day', key: iso, iso });
    }
    return cells;
  }, [viewMode, bookingsData.range]);

  const displayedBookings = useMemo(() => {
    const list = bookingsData.bookings || [];
    if (!selectedDayFilter) return list;
    return list.filter((b) => b.scheduled_date === selectedDayFilter);
  }, [bookingsData.bookings, selectedDayFilter]);

  return (
    <div className="stack-md">
      {/* Live Cleaners Working Now Strip */}
      <section className="mgr-live-panel" aria-label="Live cleaners working now">
        <div className="mgr-live-header">
          <div className="mgr-live-title">
            <Sparkles size={17} className="text-brass" />
            <span>Live Cleaners Working Now</span>
          </div>
          <span className="text-sage" style={{ fontSize: '0.82rem' }}>
            Click an active job to inspect or reassign dispatch
          </span>
        </div>

        {liveCleaners.length === 0 ? (
          <div className="empty-state">No cleaner profiles registered yet.</div>
        ) : (
          <div className="mgr-live-grid">
            {liveCleaners.map((cln) => (
              <div key={cln.id} className="mgr-live-card">
                <div className="mgr-live-card-top">
                  <div>
                    <div className="mgr-cleaner-name">{cln.full_name}</div>
                    <div className="mgr-cleaner-code">
                      {cln.employee_code} · ★ {Number(cln.rating_avg || 4.9).toFixed(2)}
                    </div>
                  </div>
                  <StatusBadge status={cln.live_status} />
                </div>

                {cln.current_job ? (
                  <button
                    type="button"
                    className="mgr-live-job-btn"
                    onClick={() => openBookingControl(cln.current_job.id)}
                  >
                    <div className="cluster-between">
                      <span className="mgr-ref-cell">
                        {cln.current_job.reference_code}
                      </span>
                      <StatusBadge status={cln.current_job.status} />
                    </div>
                    <div style={{ fontSize: '0.82rem', fontWeight: 500 }}>
                      {cln.current_job.postcode} · {cln.current_job.scheduled_time}
                    </div>
                    <div className="mgr-subline">
                      {cln.current_job.service_name} — {cln.current_job.customer_name}
                    </div>
                  </button>
                ) : (
                  <div className="mgr-live-idle">
                    {cln.live_status === 'off_duty'
                      ? 'Marked off duty'
                      : cln.live_status === 'inactive'
                        ? 'Account inactive'
                        : 'No active job today — available for dispatch'}
                  </div>
                )}

                <div className="mgr-chip-list">
                  {(cln.coverage_postcodes || []).map((pc) => (
                    <span key={pc} className="mgr-chip">
                      {pc}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* View Switcher & Date Stepper */}
      <section className="mgr-view-toolbar" aria-label="Schedule view controls">
        <div className="mgr-segmented" role="group" aria-label="Schedule view granularity">
          {[
            { id: 'day', label: 'Daily' },
            { id: 'week', label: 'Weekly' },
            { id: 'month', label: 'Monthly' },
            { id: 'all', label: 'All' }
          ].map((opt) => (
            <button
              key={opt.id}
              id={`view-btn-${opt.id}`}
              type="button"
              className={`mgr-segmented-btn ${viewMode === opt.id ? 'active' : ''}`}
              onClick={() => {
                setViewMode(opt.id);
                setSelectedDayFilter('');
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="mgr-date-nav">
          <button
            id="btn-date-prev"
            type="button"
            className="btn btn-secondary btn-sm"
            aria-label="Previous period"
            onClick={() => handleStepDate(-1)}
          >
            <ChevronLeft size={16} />
          </button>
          <input
            id="manager-anchor-date"
            type="date"
            className="input mgr-date-input"
            aria-label="Anchor date"
            value={anchorDate}
            onChange={(e) => {
              if (e.target.value) {
                setAnchorDate(e.target.value);
                setSelectedDayFilter('');
              }
            }}
          />
          <button
            id="btn-date-today"
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              setAnchorDate(todayIso);
              setSelectedDayFilter('');
            }}
          >
            Today
          </button>
          <button
            id="btn-date-next"
            type="button"
            className="btn btn-secondary btn-sm"
            aria-label="Next period"
            onClick={() => handleStepDate(1)}
          >
            <ChevronRight size={16} />
          </button>
        </div>

        <div className="mgr-range-summary tabular-nums">
          {bookingsData.range?.dateFrom ? (
            <span>
              {formatDate(bookingsData.range.dateFrom)} –{' '}
              {formatDate(bookingsData.range.dateTo)}
            </span>
          ) : (
            <span>All scheduled dates</span>
          )}
          <span>
            <strong>{bookingsData.summary?.total ?? 0}</strong> booking
            {bookingsData.summary?.total === 1 ? '' : 's'}
          </span>
          <span>
            <strong>
              {formatGBP(bookingsData.summary?.totalRevenuePence ?? 0)}
            </strong>
          </span>
        </div>
      </section>

      {/* Weekly Day Strip Summary */}
      {viewMode === 'week' && weekDaysList.length > 0 && (
        <section className="mgr-calendar-card" aria-label="Weekly schedule summary">
          <div className="cluster-between">
            <strong style={{ fontSize: '0.9rem' }}>
              Weekly Dispatch Summary
            </strong>
            {selectedDayFilter && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setSelectedDayFilter('')}
              >
                Clear day filter ({formatDate(selectedDayFilter)})
              </button>
            )}
          </div>
          <div className="mgr-week-grid">
            {weekDaysList.map((iso) => {
              const stats = dayStatsMap[iso] || {
                count: 0,
                unassigned: 0,
                revenuePence: 0
              };
              const [y, m, d] = iso.split('-').map(Number);
              const dow = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(
                'en-GB',
                { weekday: 'short', timeZone: 'UTC' }
              );
              const isSelected = selectedDayFilter === iso;
              return (
                <button
                  key={iso}
                  type="button"
                  className={`mgr-day-cell ${isSelected ? 'active' : ''} ${
                    iso === todayIso ? 'is-today' : ''
                  }`}
                  onClick={() =>
                    setSelectedDayFilter((prev) => (prev === iso ? '' : iso))
                  }
                >
                  <div className="mgr-day-cell-head">
                    <span>{dow}</span>
                    {stats.unassigned > 0 && (
                      <span className="mgr-unassigned-tag">
                        {stats.unassigned} unassg.
                      </span>
                    )}
                  </div>
                  <div className="mgr-day-cell-num tabular-nums">{d}</div>
                  <div className="mgr-day-cell-meta tabular-nums">
                    {stats.count} job{stats.count === 1 ? '' : 's'}
                  </div>
                  <div className="mgr-day-cell-rev">
                    {formatGBP(stats.revenuePence)}
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Monthly Calendar Grid Summary */}
      {viewMode === 'month' && monthCalendarCells.length > 0 && (
        <section className="mgr-calendar-card" aria-label="Monthly calendar summary">
          <div className="cluster-between">
            <strong style={{ fontSize: '0.9rem' }}>
              Monthly Schedule Overview
            </strong>
            {selectedDayFilter && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setSelectedDayFilter('')}
              >
                Clear day filter ({formatDate(selectedDayFilter)})
              </button>
            )}
          </div>
          <div className="mgr-month-weekdays" aria-hidden="true">
            {WEEKLY_DAYS.map((wd) => (
              <div key={wd.day}>{wd.short}</div>
            ))}
          </div>
          <div className="mgr-month-grid">
            {monthCalendarCells.map((cell) => {
              if (cell.type === 'blank') {
                return <div key={cell.key} />;
              }
              const stats = dayStatsMap[cell.iso] || {
                count: 0,
                unassigned: 0,
                revenuePence: 0
              };
              const dayNum = Number(cell.iso.slice(-2));
              const isSelected = selectedDayFilter === cell.iso;
              return (
                <button
                  key={cell.key}
                  type="button"
                  className={`mgr-day-cell ${isSelected ? 'active' : ''} ${
                    cell.iso === todayIso ? 'is-today' : ''
                  } ${stats.count === 0 ? 'is-muted' : ''}`}
                  onClick={() =>
                    setSelectedDayFilter((prev) =>
                      prev === cell.iso ? '' : cell.iso
                    )
                  }
                >
                  <div className="mgr-day-cell-head">
                    <span className="mgr-day-cell-num tabular-nums">
                      {dayNum}
                    </span>
                    {stats.unassigned > 0 && (
                      <span className="mgr-unassigned-tag">
                        {stats.unassigned}!
                      </span>
                    )}
                  </div>
                  <div className="mgr-day-cell-meta tabular-nums">
                    {stats.count > 0 ? `${stats.count} jobs` : '—'}
                  </div>
                  {stats.count > 0 && (
                    <div className="mgr-day-cell-rev">
                      {formatGBP(stats.revenuePence)}
                    </div>
                  )}
                </button>
              );
            })}
          </div>

          {/* Mobile compact day summary list */}
          <div className="mgr-month-mobile-list">
            {Object.keys(dayStatsMap).length === 0 ? (
              <div className="text-sage" style={{ fontSize: '0.85rem' }}>
                No bookings scheduled in this month.
              </div>
            ) : (
              Object.keys(dayStatsMap)
                .sort()
                .map((iso) => {
                  const st = dayStatsMap[iso];
                  return (
                    <button
                      key={iso}
                      type="button"
                      className={`mgr-day-cell ${
                        selectedDayFilter === iso ? 'active' : ''
                      }`}
                      onClick={() =>
                        setSelectedDayFilter((prev) =>
                          prev === iso ? '' : iso
                        )
                      }
                    >
                      <div className="cluster-between">
                        <strong>{formatDate(iso)}</strong>
                        <span className="tabular-nums">
                          {st.count} job{st.count === 1 ? '' : 's'} ·{' '}
                          {formatGBP(st.revenuePence)}
                        </span>
                      </div>
                    </button>
                  );
                })
            )}
          </div>
        </section>
      )}

      {/* Booking Search & Filters */}
      <section className="mgr-filter-bar" aria-label="Booking filters">
        <div className="field">
          <label className="label" htmlFor="mgr-booking-search">
            Search bookings
          </label>
          <div style={{ position: 'relative' }}>
            <input
              id="mgr-booking-search"
              type="search"
              className="input"
              placeholder="Ref (TMC-...), customer, postcode, address..."
              value={searchFilter}
              onChange={(e) => setSearchFilter(e.target.value)}
            />
          </div>
        </div>

        <div className="field">
          <label className="label" htmlFor="mgr-booking-status">
            Status
          </label>
          <select
            id="mgr-booking-status"
            className="select"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            {BOOKING_STATUS_OPTIONS.map((st) => (
              <option key={st} value={st}>
                {st === 'all'
                  ? 'All statuses'
                  : st.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label className="label" htmlFor="mgr-booking-cleaner">
            Assigned Cleaner
          </label>
          <select
            id="mgr-booking-cleaner"
            className="select"
            value={cleanerFilter}
            onChange={(e) => setCleanerFilter(e.target.value)}
          >
            <option value="all">All cleaners</option>
            <option value="unassigned">Unassigned only</option>
            {cleaners.map((c) => (
              <option key={c.id} value={String(c.id)}>
                {c.full_name} ({c.employee_code})
              </option>
            ))}
          </select>
        </div>

        <label
          className={`mgr-checkbox-pill ${unassignedOnly ? 'active' : ''}`}
          htmlFor="mgr-unassigned-toggle"
        >
          <input
            id="mgr-unassigned-toggle"
            type="checkbox"
            checked={unassignedOnly}
            onChange={(e) => setUnassignedOnly(e.target.checked)}
          />
          <span>Unassigned only</span>
        </label>
      </section>

      {/* Bookings Table */}
      <div className="table-wrap">
        {loadingBookings ? (
          <div className="loading-center">
            <div className="spinner" />
            <span>Loading London dispatch schedule...</span>
          </div>
        ) : displayedBookings.length === 0 ? (
          <div className="empty-state" style={{ margin: '1rem' }}>
            No bookings match the selected date range and filters.
          </div>
        ) : (
          <table className="data-table" id="mgr-bookings-table">
            <thead>
              <tr>
                <th>Reference &amp; Service</th>
                <th>Schedule</th>
                <th>Customer &amp; Address</th>
                <th>Assigned Cleaner</th>
                <th>Status &amp; Payment</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {displayedBookings.map((b) => (
                <tr key={b.id}>
                  <td>
                    <div className="mgr-ref-cell">{b.reference_code}</div>
                    <div className="mgr-subline">{b.service_name}</div>
                  </td>
                  <td className="tabular-nums" style={{ whiteSpace: 'nowrap' }}>
                    <div style={{ fontWeight: 600 }}>
                      {formatDate(b.scheduled_date)}
                    </div>
                    <div className="mgr-subline">
                      {b.scheduled_time} · {formatDuration(b.estimated_duration_mins)}
                    </div>
                  </td>
                  <td>
                    <div style={{ fontWeight: 600 }}>
                      {b.customer_name || 'Guest'}
                      {b.is_guest ? (
                        <span
                          className="mgr-chip mgr-chip-brass"
                          style={{ marginLeft: '0.4rem' }}
                        >
                          Guest
                        </span>
                      ) : null}
                    </div>
                    <div className="mgr-subline">
                      {b.address_line1}, <strong>{b.postcode}</strong>
                    </div>
                  </td>
                  <td>
                    {b.cleaner_name ? (
                      <div>
                        <div style={{ fontWeight: 600 }}>{b.cleaner_name}</div>
                        <div className="mgr-subline">
                          {b.cleaner_employee_code}{' '}
                          {b.cleaner_acknowledged ? '· Ack' : '· Pending ack'}
                        </div>
                      </div>
                    ) : (
                      <span className="badge badge-danger">Unassigned</span>
                    )}
                  </td>
                  <td>
                    <div className="stack-xs">
                      <StatusBadge status={b.status} />
                      <span
                        className="tabular-nums"
                        style={{ fontSize: '0.82rem', fontWeight: 600 }}
                      >
                        {formatGBP(b.total_price_pence)}
                        {b.payment_status ? ` · ${b.payment_status}` : ''}
                      </span>
                    </div>
                  </td>
                  <td>
                    <button
                      id={`btn-manage-booking-${b.reference_code}`}
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => openBookingControl(b.id)}
                    >
                      Manage
                    </button>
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
