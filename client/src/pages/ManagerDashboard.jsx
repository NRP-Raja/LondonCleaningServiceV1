import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BellRing,
  Calendar,
  CheckCircle2,
  ClipboardList,
  PoundSterling,
  RefreshCw,
  Settings,
  ShieldAlert,
  UserCheck,
  Users,
  X
} from 'lucide-react';
import {
  api,
  formatGBP,
  getLondonTodayIso
} from '../api/client.js';
import { useDebouncedValue } from '../hooks/useDebouncedValue.js';
import OverviewBookingsTab from '../components/manager/OverviewBookingsTab.jsx';
import CleanersTab from '../components/manager/CleanersTab.jsx';
import CustomersTab from '../components/manager/CustomersTab.jsx';
import ServicesPricingTab from '../components/manager/ServicesPricingTab.jsx';
import JobReportsTab from '../components/manager/JobReportsTab.jsx';
import FinancialsTab from '../components/manager/FinancialsTab.jsx';
import BookingControlModal from '../components/manager/BookingControlModal.jsx';
import StaffAndCustomerModals from '../components/manager/StaffAndCustomerModals.jsx';
import FinancialAndServiceModals from '../components/manager/FinancialAndServiceModals.jsx';
import '../styles/manager.css';

const TABS = [
  { id: 'overview', label: 'Operations & Bookings', icon: Calendar },
  { id: 'cleaners', label: 'Cleaners & Availability', icon: UserCheck },
  { id: 'customers', label: 'Customers Directory', icon: Users },
  { id: 'services', label: 'Services, Pricing & Policy', icon: Settings },
  { id: 'reports', label: 'Job Reports & Photos', icon: ClipboardList },
  { id: 'financials', label: 'Financials & Exports', icon: PoundSterling }
];

function shiftIsoDate(isoDate, deltaDays) {
  const [y, m, d] = String(isoDate || getLondonTodayIso())
    .split('-')
    .map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function shiftIsoMonth(isoDate, deltaMonths) {
  const [y, m, d] = String(isoDate || getLondonTodayIso())
    .split('-')
    .map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + deltaMonths, 1));
  const lastDay = new Date(
    Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)
  ).getUTCDate();
  const clampedDay = Math.min(d, lastDay);
  const finalDt = new Date(
    Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), clampedDay)
  );
  return finalDt.toISOString().slice(0, 10);
}

function penceToInputGbp(pence) {
  return (Number(pence || 0) / 100).toFixed(2);
}

function inputGbpToPence(val) {
  const parsed = Number(val);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.round(parsed * 100);
}

export default function ManagerDashboard() {
  const todayIso = useMemo(() => getLondonTodayIso(), []);
  const [activeTab, setActiveTab] = useState('overview');

  const [banner, setBanner] = useState(null); // { type: 'success'|'error'|'info', text }
  const [issuedTempCredential, setIssuedTempCredential] = useState(null);

  // Overview + Bookings state
  const [overview, setOverview] = useState(null);
  const [loadingOverview, setLoadingOverview] = useState(true);
  const [bookingsData, setBookingsData] = useState({
    bookings: [],
    range: { view: 'all', anchorDate: todayIso, dateFrom: null, dateTo: null },
    summary: { total: 0, unassigned: 0, totalRevenuePence: 0, byStatus: {} }
  });
  const [loadingBookings, setLoadingBookings] = useState(true);

  const [viewMode, setViewMode] = useState('week');
  const [anchorDate, setAnchorDate] = useState(todayIso);
  const [statusFilter, setStatusFilter] = useState('all');
  const [cleanerFilter, setCleanerFilter] = useState('all');
  const [searchFilter, setSearchFilter] = useState('');
  const debouncedBookingSearch = useDebouncedValue(searchFilter, 250);
  const [unassignedOnly, setUnassignedOnly] = useState(false);
  const [selectedDayFilter, setSelectedDayFilter] = useState('');

  // Booking Control Modal state
  const [bookingModalOpen, setBookingModalOpen] = useState(false);
  const [bookingDetail, setBookingDetail] = useState(null);
  const [loadingBookingDetail, setLoadingBookingDetail] = useState(false);

  // Cleaners tab state
  const [cleaners, setCleaners] = useState([]);
  const [loadingCleaners, setLoadingCleaners] = useState(false);
  const [addCleanerOpen, setAddCleanerOpen] = useState(false);
  const [editCleanerTarget, setEditCleanerTarget] = useState(null);
  const [scheduleCleanerTarget, setScheduleCleanerTarget] = useState(null);

  // Customers tab state
  const [customers, setCustomers] = useState([]);
  const [customerSearch, setCustomerSearch] = useState('');
  const debouncedCustomerSearch = useDebouncedValue(customerSearch, 250);
  const [loadingCustomers, setLoadingCustomers] = useState(false);
  const [addCustomerOpen, setAddCustomerOpen] = useState(false);
  const [editCustomerTarget, setEditCustomerTarget] = useState(null);
  const [togglingCustomerId, setTogglingCustomerId] = useState(null);
  const togglingCustomerIdRef = useRef(null);

  // Services, Addons & Settings tab state
  const [servicesDrafts, setServicesDrafts] = useState([]);
  const [addonsDrafts, setAddonsDrafts] = useState([]);
  const [settingsDraft, setSettingsDraft] = useState({
    company_name: 'Thames & Mayfair Cleaning',
    free_cancel_hours: '24',
    partial_cancel_hours: '12',
    partial_refund_percent: '50',
    min_reschedule_hours: '12',
    vat_rate_percent: '20'
  });
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [savingConfigId, setSavingConfigId] = useState(null);

  // Reports tab state
  const [reports, setReports] = useState([]);
  const [reportFilters, setReportFilters] = useState({
    reportType: '',
    severity: '',
    status: ''
  });
  const [loadingReports, setLoadingReports] = useState(false);
  const [updatingReportId, setUpdatingReportId] = useState(null);
  const updatingReportIdRef = useRef(null);
  const [lightboxReport, setLightboxReport] = useState(null);

  // Financials tab state
  const [financials, setFinancials] = useState({
    summary: {
      grossRevenuePence: 0,
      totalRefundedPence: 0,
      netRevenuePence: 0,
      paymentCount: 0,
      refundCount: 0
    },
    payments: []
  });
  const [financialSearch, setFinancialSearch] = useState('');
  const debouncedFinancialSearch = useDebouncedValue(financialSearch, 250);
  const [financialStatus, setFinancialStatus] = useState('');
  const [loadingFinancials, setLoadingFinancials] = useState(false);
  const [refundTarget, setRefundTarget] = useState(null);
  const [runningReminders, setRunningReminders] = useState(false);
  const [downloadingKey, setDownloadingKey] = useState('');

  const showToast = useCallback((type, text) => {
    setBanner({ type, text });
  }, []);

  const fetchOverview = useCallback(async () => {
    setLoadingOverview(true);
    try {
      const data = await api.get('/api/manager/overview');
      setOverview(data);
    } catch (err) {
      showToast('error', err.message || 'Failed to load operations overview.');
    } finally {
      setLoadingOverview(false);
    }
  }, [showToast]);

  const fetchBookings = useCallback(async () => {
    setLoadingBookings(true);
    try {
      const data = await api.get('/api/manager/bookings', {
        view: viewMode,
        anchorDate,
        status: statusFilter !== 'all' ? statusFilter : undefined,
        cleanerId: cleanerFilter !== 'all' ? cleanerFilter : undefined,
        unassignedOnly: unassignedOnly ? 'true' : undefined,
        search: debouncedBookingSearch.trim() || undefined
      });
      setBookingsData(data);
    } catch (err) {
      showToast('error', err.message || 'Failed to load bookings.');
    } finally {
      setLoadingBookings(false);
    }
  }, [
    viewMode,
    anchorDate,
    statusFilter,
    cleanerFilter,
    unassignedOnly,
    debouncedBookingSearch,
    showToast
  ]);

  const fetchCleaners = useCallback(async () => {
    setLoadingCleaners(true);
    try {
      const data = await api.get('/api/manager/cleaners');
      setCleaners(data.cleaners || []);
    } catch (err) {
      showToast('error', err.message || 'Failed to load cleaners.');
    } finally {
      setLoadingCleaners(false);
    }
  }, [showToast]);

  const fetchCustomers = useCallback(
    async (overrideSearch) => {
      setLoadingCustomers(true);
      const searchValue =
        typeof overrideSearch === 'string'
          ? overrideSearch
          : debouncedCustomerSearch;
      try {
        const data = await api.get('/api/manager/customers', {
          search: searchValue.trim() || undefined
        });
        setCustomers(data.customers || []);
      } catch (err) {
        showToast('error', err.message || 'Failed to load customers.');
      } finally {
        setLoadingCustomers(false);
      }
    },
    [debouncedCustomerSearch, showToast]
  );

  const fetchServicesConfig = useCallback(async () => {
    setLoadingConfig(true);
    try {
      const data = await api.get('/api/manager/services');
      setServicesDrafts(
        (data.services || []).map((svc) => ({
          ...svc,
          base_price_gbp: penceToInputGbp(svc.base_price_pence),
          per_bedroom_gbp: penceToInputGbp(svc.per_bedroom_pence),
          per_bathroom_gbp: penceToInputGbp(svc.per_bathroom_pence),
          per_100sqft_gbp: penceToInputGbp(svc.per_100sqft_pence)
        }))
      );
      setAddonsDrafts(
        (data.addons || []).map((addon) => ({
          ...addon,
          price_gbp: penceToInputGbp(addon.price_pence)
        }))
      );
      if (data.settings) {
        setSettingsDraft((prev) => ({ ...prev, ...data.settings }));
      }
    } catch (err) {
      showToast('error', err.message || 'Failed to load service configuration.');
    } finally {
      setLoadingConfig(false);
    }
  }, [showToast]);

  const fetchReports = useCallback(async () => {
    setLoadingReports(true);
    try {
      const data = await api.get('/api/manager/reports', {
        reportType: reportFilters.reportType || undefined,
        severity: reportFilters.severity || undefined,
        status: reportFilters.status || undefined
      });
      setReports(data.reports || []);
    } catch (err) {
      showToast('error', err.message || 'Failed to load job reports.');
    } finally {
      setLoadingReports(false);
    }
  }, [reportFilters, showToast]);

  const fetchFinancials = useCallback(async () => {
    setLoadingFinancials(true);
    try {
      const data = await api.get('/api/manager/financials', {
        status: financialStatus || undefined,
        search: debouncedFinancialSearch.trim() || undefined
      });
      setFinancials(data);
    } catch (err) {
      showToast('error', err.message || 'Failed to load financials.');
    } finally {
      setLoadingFinancials(false);
    }
  }, [financialStatus, debouncedFinancialSearch, showToast]);

  useEffect(() => {
    fetchOverview();
    fetchCleaners();
  }, [fetchOverview, fetchCleaners]);

  useEffect(() => {
    fetchBookings();
  }, [fetchBookings]);

  useEffect(() => {
    if (activeTab === 'cleaners') fetchCleaners();
    if (activeTab === 'customers') fetchCustomers();
    if (activeTab === 'services') fetchServicesConfig();
    if (activeTab === 'reports') fetchReports();
    if (activeTab === 'financials') fetchFinancials();
  }, [
    activeTab,
    fetchCleaners,
    fetchCustomers,
    fetchServicesConfig,
    fetchReports,
    fetchFinancials
  ]);

  const openBookingControl = useCallback(
    async (bookingId) => {
      setBookingModalOpen(true);
      setLoadingBookingDetail(true);
      try {
        const data = await api.get(`/api/manager/bookings/${bookingId}`);
        setBookingDetail(data);
      } catch (err) {
        showToast('error', err.message || 'Unable to load booking detail.');
        setBookingModalOpen(false);
      } finally {
        setLoadingBookingDetail(false);
      }
    },
    [showToast]
  );

  const refreshOperationalViews = useCallback(async () => {
    await Promise.all([fetchOverview(), fetchBookings(), fetchCleaners()]);
    if (activeTab === 'financials') {
      await fetchFinancials();
    }
  }, [activeTab, fetchOverview, fetchBookings, fetchCleaners, fetchFinancials]);

  const handleStepDate = (direction) => {
    setSelectedDayFilter('');
    if (viewMode === 'month') {
      setAnchorDate((prev) => shiftIsoMonth(prev, direction));
    } else if (viewMode === 'week') {
      setAnchorDate((prev) => shiftIsoDate(prev, direction * 7));
    } else {
      if (viewMode === 'all') setViewMode('day');
      setAnchorDate((prev) => shiftIsoDate(prev, direction));
    }
  };

  const handleToggleCustomerActive = async (cust) => {
    if (togglingCustomerIdRef.current !== null) return;
    togglingCustomerIdRef.current = cust.id;
    setTogglingCustomerId(cust.id);
    try {
      await api.patch(`/api/manager/customers/${cust.id}`, {
        is_active: !cust.is_active
      });
      showToast(
        'success',
        `${cust.full_name} ${cust.is_active ? 'deactivated' : 'reactivated'}.`
      );
      await fetchCustomers();
    } catch (err) {
      showToast('error', err.message || 'Unable to update customer status.');
    } finally {
      togglingCustomerIdRef.current = null;
      setTogglingCustomerId(null);
    }
  };

  const handleSaveService = async (svc) => {
    setSavingConfigId(`svc-${svc.id}`);
    try {
      await api.patch(`/api/manager/services/${svc.id}`, {
        name: svc.name,
        description: svc.description,
        base_price_pence: inputGbpToPence(svc.base_price_gbp),
        per_bedroom_pence: inputGbpToPence(svc.per_bedroom_gbp),
        per_bathroom_pence: inputGbpToPence(svc.per_bathroom_gbp),
        per_100sqft_pence: inputGbpToPence(svc.per_100sqft_gbp),
        base_duration_mins: Number(svc.base_duration_mins),
        mins_per_bedroom: Number(svc.mins_per_bedroom),
        mins_per_bathroom: Number(svc.mins_per_bathroom),
        is_active: Boolean(svc.is_active)
      });
      showToast('success', `Saved pricing & duration for ${svc.name}.`);
      await fetchServicesConfig();
    } catch (err) {
      showToast('error', err.message || 'Failed to update service.');
    } finally {
      setSavingConfigId(null);
    }
  };

  const handleSaveAddon = async (addon) => {
    setSavingConfigId(`addon-${addon.id}`);
    try {
      await api.patch(`/api/manager/addons/${addon.id}`, {
        name: addon.name,
        description: addon.description,
        price_pence: inputGbpToPence(addon.price_gbp),
        extra_duration_mins: Number(addon.extra_duration_mins),
        is_active: Boolean(addon.is_active)
      });
      showToast('success', `Saved add-on "${addon.name}".`);
      await fetchServicesConfig();
    } catch (err) {
      showToast('error', err.message || 'Failed to update add-on.');
    } finally {
      setSavingConfigId(null);
    }
  };

  const handleSaveSettings = async (e) => {
    e.preventDefault();
    setSavingConfigId('settings');
    try {
      await api.put('/api/manager/settings', settingsDraft);
      showToast('success', 'Business cancellation, reschedule & VAT rules saved.');
      await fetchServicesConfig();
    } catch (err) {
      showToast('error', err.message || 'Failed to save policy settings.');
    } finally {
      setSavingConfigId(null);
    }
  };

  const handleUpdateReportStatus = async (reportId, nextStatus) => {
    if (updatingReportIdRef.current !== null) return;
    updatingReportIdRef.current = reportId;
    setUpdatingReportId(reportId);
    try {
      await api.patch(`/api/manager/reports/${reportId}`, {
        status: nextStatus
      });
      showToast('success', `Report marked as ${nextStatus}.`);
      await Promise.all([fetchReports(), fetchOverview()]);
    } catch (err) {
      showToast('error', err.message || 'Unable to update report status.');
    } finally {
      updatingReportIdRef.current = null;
      setUpdatingReportId(null);
    }
  };

  const handleRunReminders = async () => {
    setRunningReminders(true);
    try {
      const res = await api.post('/api/notifications/reminders/run', {});
      const sent = Number(res?.sentCount || 0);
      showToast(
        sent > 0 ? 'success' : 'info',
        sent > 0
          ? `Dispatched ${sent} appointment reminder${sent === 1 ? '' : 's'} for the next 24 hours.`
          : 'No new 24-hour appointment reminders needed (all upcoming appointments already notified).'
      );
    } catch (err) {
      showToast('error', err.message || 'Unable to dispatch 24h reminders.');
    } finally {
      setRunningReminders(false);
    }
  };

  const handleDownloadExport = async (kind, format) => {
    const key = `${kind}-${format}`;
    setDownloadingKey(key);
    try {
      const endpoint =
        kind === 'bookings'
          ? '/api/manager/exports/bookings'
          : '/api/manager/exports/financials';
      const params =
        kind === 'bookings'
          ? {
              format,
              view: viewMode,
              anchorDate,
              status: statusFilter !== 'all' ? statusFilter : undefined,
              cleanerId: cleanerFilter !== 'all' ? cleanerFilter : undefined,
              unassignedOnly: unassignedOnly ? 'true' : undefined,
              search: searchFilter.trim() || undefined
            }
          : {
              format,
              status: financialStatus || undefined,
              search: financialSearch.trim() || undefined
            };

      await api.download(
        endpoint,
        `thames-mayfair-${kind}.${format}`,
        params
      );
      showToast(
        'success',
        `Downloaded ${kind} export (${format.toUpperCase()}).`
      );
    } catch (err) {
      showToast('error', err.message || 'Failed to download export.');
    } finally {
      setDownloadingKey('');
    }
  };

  const kpis = overview?.kpis || {};
  const ovFinancials = overview?.financials || {};
  const liveCleaners = overview?.liveCleaners || [];
  const hasOpenModal = Boolean(
    issuedTempCredential ||
      bookingModalOpen ||
      addCleanerOpen ||
      editCleanerTarget ||
      scheduleCleanerTarget ||
      addCustomerOpen ||
      editCustomerTarget ||
      refundTarget ||
      lightboxReport
  );

  return (
    <div className="page-shell">
      <div className="container mgr-shell">
        <header className="dashboard-header">
          <div>
            <p className="dashboard-eyebrow">Mayfair Operations Desk</p>
            <h1>Manager Control Center</h1>
            <p className="dashboard-subtitle">
              Real-time London dispatch, cleaner allocation, service pricing, and financial exports
            </p>
          </div>
          <div className="mgr-header-actions">
            <button
              id="btn-header-run-reminders"
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleRunReminders}
              disabled={runningReminders}
            >
              <BellRing size={15} />
              <span>{runningReminders ? 'Running...' : 'Run 24h Reminders'}</span>
            </button>
            <button
              id="btn-header-refresh"
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                fetchOverview();
                fetchBookings();
                if (activeTab === 'cleaners') fetchCleaners();
                if (activeTab === 'customers') fetchCustomers();
                if (activeTab === 'services') fetchServicesConfig();
                if (activeTab === 'reports') fetchReports();
                if (activeTab === 'financials') fetchFinancials();
              }}
            >
              <RefreshCw size={15} />
              <span>Refresh</span>
            </button>
          </div>
        </header>

        {banner && (
          <div
            className={`alert alert-${banner.type === 'error' ? 'error' : banner.type === 'info' ? 'info' : 'success'} mgr-toast ${hasOpenModal ? 'mgr-toast-floating' : ''}`}
            role="status"
          >
            <div className="cluster" style={{ gap: '0.55rem' }}>
              {banner.type === 'error' ? (
                <AlertTriangle size={18} />
              ) : (
                <CheckCircle2 size={18} />
              )}
              <span>{banner.text}</span>
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              aria-label="Dismiss notification"
              onClick={() => setBanner(null)}
            >
              <X size={16} />
            </button>
          </div>
        )}

        {/* Top 4-Card KPI Strip */}
        <section className="kpi-grid" aria-label="Operational Key Performance Indicators">
          <div className="kpi-card mgr-kpi-card">
            <div className="mgr-kpi-top">
              <span className="kpi-label">Active &amp; Upcoming Jobs</span>
              <span className="mgr-kpi-icon">
                <Calendar size={16} />
              </span>
            </div>
            <div className="kpi-value tabular-nums">
              {loadingOverview ? '—' : kpis.activeUpcomingCount ?? 0}
            </div>
            <div className="kpi-meta">
              {kpis.activeTodayCount ?? 0} today · {kpis.completedCount ?? 0} completed
            </div>
          </div>

          <div
            className={`kpi-card mgr-kpi-card ${
              Number(kpis.unassignedCount || 0) > 0 ? 'mgr-kpi-card-alert' : ''
            }`}
          >
            <div className="mgr-kpi-top">
              <span className="kpi-label">Unassigned Alerts</span>
              <span className="mgr-kpi-icon">
                <ShieldAlert size={16} />
              </span>
            </div>
            <div
              className="kpi-value tabular-nums"
              style={{
                color:
                  Number(kpis.unassignedCount || 0) > 0
                    ? 'var(--status-danger)'
                    : 'var(--text-charcoal)'
              }}
            >
              {loadingOverview ? '—' : kpis.unassignedCount ?? 0}
            </div>
            <div className="kpi-meta">
              {kpis.openIssueReportsCount ?? 0} open issue report
              {kpis.openIssueReportsCount === 1 ? '' : 's'}
            </div>
            <button
              id="btn-kpi-filter-unassigned"
              type="button"
              className="mgr-kpi-action"
              onClick={() => {
                setActiveTab('overview');
                setViewMode('all');
                setUnassignedOnly((prev) => !prev);
                setSelectedDayFilter('');
              }}
            >
              {unassignedOnly ? 'Showing unassigned only · Clear' : 'Filter unassigned →'}
            </button>
          </div>

          <div className="kpi-card mgr-kpi-card">
            <div className="mgr-kpi-top">
              <span className="kpi-label">Net Revenue (£)</span>
              <span className="mgr-kpi-icon">
                <PoundSterling size={16} />
              </span>
            </div>
            <div className="kpi-value tabular-nums">
              {loadingOverview
                ? '—'
                : formatGBP(ovFinancials.netRevenuePence ?? 0)}
            </div>
            <div className="kpi-meta tabular-nums">
              Gross {formatGBP(ovFinancials.grossRevenuePence ?? 0)} · Refunded{' '}
              {formatGBP(ovFinancials.totalRefundedPence ?? 0)}
            </div>
          </div>

          <div className="kpi-card mgr-kpi-card">
            <div className="mgr-kpi-top">
              <span className="kpi-label">Live Cleaners Active</span>
              <span className="mgr-kpi-icon">
                <UserCheck size={16} />
              </span>
            </div>
            <div className="kpi-value tabular-nums">
              {loadingOverview
                ? '—'
                : `${kpis.liveCleanersActiveCount ?? 0} / ${liveCleaners.length}`}
            </div>
            <div className="kpi-meta">
              {kpis.onJobCleanersCount ?? 0} currently on active job
            </div>
          </div>
        </section>

        {/* Tabs Navigation */}
        <nav className="tabs" role="tablist" aria-label="Manager sections">
          {TABS.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                id={`mgr-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={`tab ${isActive ? 'active' : ''}`}
                onClick={() => setActiveTab(tab.id)}
              >
                <Icon size={16} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </nav>

        {activeTab === 'overview' && (
          <OverviewBookingsTab
            todayIso={todayIso}
            liveCleaners={liveCleaners}
            bookingsData={bookingsData}
            loadingBookings={loadingBookings}
            cleaners={cleaners}
            viewMode={viewMode}
            setViewMode={setViewMode}
            anchorDate={anchorDate}
            setAnchorDate={setAnchorDate}
            statusFilter={statusFilter}
            setStatusFilter={setStatusFilter}
            cleanerFilter={cleanerFilter}
            setCleanerFilter={setCleanerFilter}
            searchFilter={searchFilter}
            setSearchFilter={setSearchFilter}
            unassignedOnly={unassignedOnly}
            setUnassignedOnly={setUnassignedOnly}
            selectedDayFilter={selectedDayFilter}
            setSelectedDayFilter={setSelectedDayFilter}
            handleStepDate={handleStepDate}
            openBookingControl={openBookingControl}
          />
        )}

        {activeTab === 'cleaners' && (
          <CleanersTab
            cleaners={cleaners}
            loadingCleaners={loadingCleaners}
            onOpenAddCleaner={() => setAddCleanerOpen(true)}
            onOpenEditCleaner={setEditCleanerTarget}
            onOpenScheduleModal={setScheduleCleanerTarget}
          />
        )}

        {activeTab === 'customers' && (
          <CustomersTab
            customers={customers}
            customerSearch={customerSearch}
            setCustomerSearch={setCustomerSearch}
            loadingCustomers={loadingCustomers}
            togglingCustomerId={togglingCustomerId}
            onOpenAddCustomer={() => setAddCustomerOpen(true)}
            onSearchCustomers={fetchCustomers}
            onOpenEditCustomer={setEditCustomerTarget}
            onToggleCustomerActive={handleToggleCustomerActive}
          />
        )}

        {activeTab === 'services' && (
          <ServicesPricingTab
            loadingConfig={loadingConfig}
            servicesDrafts={servicesDrafts}
            setServicesDrafts={setServicesDrafts}
            addonsDrafts={addonsDrafts}
            setAddonsDrafts={setAddonsDrafts}
            settingsDraft={settingsDraft}
            setSettingsDraft={setSettingsDraft}
            savingConfigId={savingConfigId}
            handleSaveService={handleSaveService}
            handleSaveAddon={handleSaveAddon}
            handleSaveSettings={handleSaveSettings}
          />
        )}

        {activeTab === 'reports' && (
          <JobReportsTab
            reports={reports}
            reportFilters={reportFilters}
            setReportFilters={setReportFilters}
            loadingReports={loadingReports}
            updatingReportId={updatingReportId}
            onOpenLightbox={setLightboxReport}
            onUpdateReportStatus={handleUpdateReportStatus}
          />
        )}

        {activeTab === 'financials' && (
          <FinancialsTab
            financials={financials}
            financialSearch={financialSearch}
            setFinancialSearch={setFinancialSearch}
            financialStatus={financialStatus}
            setFinancialStatus={setFinancialStatus}
            loadingFinancials={loadingFinancials}
            runningReminders={runningReminders}
            downloadingKey={downloadingKey}
            handleRunReminders={handleRunReminders}
            handleDownloadExport={handleDownloadExport}
            openRefundModal={setRefundTarget}
          />
        )}
      </div>

      <BookingControlModal
        isOpen={bookingModalOpen}
        onClose={() => setBookingModalOpen(false)}
        todayIso={todayIso}
        bookingDetail={bookingDetail}
        loadingBookingDetail={loadingBookingDetail}
        onReloadBooking={openBookingControl}
        onRefreshOperationalViews={refreshOperationalViews}
        showToast={showToast}
      />

      <StaffAndCustomerModals
        todayIso={todayIso}
        showToast={showToast}
        addCleanerOpen={addCleanerOpen}
        setAddCleanerOpen={setAddCleanerOpen}
        editCleanerTarget={editCleanerTarget}
        setEditCleanerTarget={setEditCleanerTarget}
        scheduleCleanerTarget={scheduleCleanerTarget}
        setScheduleCleanerTarget={setScheduleCleanerTarget}
        onCleanerChanged={() => Promise.all([fetchCleaners(), fetchOverview()])}
        onScheduleChanged={fetchCleaners}
        addCustomerOpen={addCustomerOpen}
        setAddCustomerOpen={setAddCustomerOpen}
        editCustomerTarget={editCustomerTarget}
        setEditCustomerTarget={setEditCustomerTarget}
        onCustomerChanged={fetchCustomers}
        issuedTempCredential={issuedTempCredential}
        setIssuedTempCredential={setIssuedTempCredential}
      />

      <FinancialAndServiceModals
        lightboxReport={lightboxReport}
        setLightboxReport={setLightboxReport}
        refundTarget={refundTarget}
        setRefundTarget={setRefundTarget}
        showToast={showToast}
        onRefundSuccess={() =>
          Promise.all([fetchFinancials(), fetchOverview(), fetchBookings()])
        }
      />
    </div>
  );
}
