import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BellRing,
  Calendar,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardList,
  Copy,
  Download,
  Edit3,
  FileSpreadsheet,
  KeyRound,
  PoundSterling,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  Sparkles,
  UserCheck,
  UserPlus,
  Users,
  X
} from 'lucide-react';
import {
  api,
  createIdempotencyKey,
  formatDate,
  formatDateTime,
  formatGBP,
  resolveAssetUrl
} from '../api/client.js';
import StatusBadge from '../components/StatusBadge.jsx';
import '../styles/manager.css';

const TABS = [
  { id: 'overview', label: 'Operations & Bookings', icon: Calendar },
  { id: 'cleaners', label: 'Cleaners & Availability', icon: UserCheck },
  { id: 'customers', label: 'Customers Directory', icon: Users },
  { id: 'services', label: 'Services, Pricing & Policy', icon: Settings },
  { id: 'reports', label: 'Job Reports & Photos', icon: ClipboardList },
  { id: 'financials', label: 'Financials & Exports', icon: PoundSterling }
];

const WEEKDAYS = [
  { day: 1, label: 'Monday', short: 'Mon' },
  { day: 2, label: 'Tuesday', short: 'Tue' },
  { day: 3, label: 'Wednesday', short: 'Wed' },
  { day: 4, label: 'Thursday', short: 'Thu' },
  { day: 5, label: 'Friday', short: 'Fri' },
  { day: 6, label: 'Saturday', short: 'Sat' },
  { day: 0, label: 'Sunday', short: 'Sun' }
];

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

function getTodayIso() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function shiftIsoDate(isoDate, deltaDays) {
  const [y, m, d] = String(isoDate || getTodayIso())
    .split('-')
    .map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function shiftIsoMonth(isoDate, deltaMonths) {
  const [y, m, d] = String(isoDate || getTodayIso())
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

function penceToInputGbp(pence) {
  return (Number(pence || 0) / 100).toFixed(2);
}

function inputGbpToPence(val) {
  const parsed = Number(val);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.round(parsed * 100);
}

export default function ManagerDashboard() {
  const todayIso = useMemo(() => getTodayIso(), []);
  const [activeTab, setActiveTab] = useState('overview');

  const [banner, setBanner] = useState(null); // { type: 'success'|'error'|'info', text }
  const [issuedTempCredential, setIssuedTempCredential] = useState(null); // { email, fullName, role, temporaryPassword }
  const [copiedTempPassword, setCopiedTempPassword] = useState(false);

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
  const [unassignedOnly, setUnassignedOnly] = useState(false);
  const [selectedDayFilter, setSelectedDayFilter] = useState('');

  // Booking Control Modal state
  const [bookingModalOpen, setBookingModalOpen] = useState(false);
  const [bookingDetail, setBookingDetail] = useState(null);
  const [loadingBookingDetail, setLoadingBookingDetail] = useState(false);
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

  // Cleaners tab state
  const [cleaners, setCleaners] = useState([]);
  const [loadingCleaners, setLoadingCleaners] = useState(false);
  const [addCleanerOpen, setAddCleanerOpen] = useState(false);
  const [newCleanerForm, setNewCleanerForm] = useState({
    full_name: '',
    email: '',
    phone: '',
    password: '',
    employee_code: '',
    hourly_rate_gbp: '18.50',
    employment_status: 'available',
    coverage_postcodes: 'SW1, W1',
    skills: 'House Cleaning, Deep Clean',
    bio: ''
  });
  const [editCleanerTarget, setEditCleanerTarget] = useState(null);
  const [editCleanerForm, setEditCleanerForm] = useState(null);
  const [scheduleCleanerTarget, setScheduleCleanerTarget] = useState(null);
  const [scheduleRows, setScheduleRows] = useState([]);
  const [scheduleOverrides, setScheduleOverrides] = useState([]);
  const [newOverride, setNewOverride] = useState({
    specific_date: todayIso,
    start_time: '08:00',
    end_time: '18:00',
    is_available: false,
    notes: ''
  });
  const [savingCleaner, setSavingCleaner] = useState(false);

  // Customers tab state
  const [customers, setCustomers] = useState([]);
  const [customerSearch, setCustomerSearch] = useState('');
  const [loadingCustomers, setLoadingCustomers] = useState(false);
  const [addCustomerOpen, setAddCustomerOpen] = useState(false);
  const [newCustomerForm, setNewCustomerForm] = useState({
    full_name: '',
    email: '',
    phone: '',
    default_address: '',
    default_postcode: '',
    password: ''
  });
  const [editCustomerTarget, setEditCustomerTarget] = useState(null);
  const [editCustomerForm, setEditCustomerForm] = useState(null);
  const [savingCustomer, setSavingCustomer] = useState(false);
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
  const [financialStatus, setFinancialStatus] = useState('');
  const [loadingFinancials, setLoadingFinancials] = useState(false);
  const [refundTarget, setRefundTarget] = useState(null);
  const [refundAmountGbp, setRefundAmountGbp] = useState('');
  const [refundReason, setRefundReason] = useState('');
  const [submittingRefund, setSubmittingRefund] = useState(false);
  const submittingRefundRef = useRef(false);
  const refundIdempotencyKeyRef = useRef(null);
  const refundAttemptSignatureRef = useRef('');
  const [runningReminders, setRunningReminders] = useState(false);
  const [downloadingKey, setDownloadingKey] = useState('');

  const showToast = useCallback((type, text) => {
    setBanner({ type, text });
  }, []);

  const dismissTempCredential = useCallback(() => {
    setIssuedTempCredential(null);
    setCopiedTempPassword(false);
  }, []);

  const handleCopyTempPassword = async () => {
    if (!issuedTempCredential?.temporaryPassword) return;
    try {
      await navigator.clipboard.writeText(issuedTempCredential.temporaryPassword);
      setCopiedTempPassword(true);
      setTimeout(() => setCopiedTempPassword(false), 2000);
    } catch {
      // Clipboard API may be unavailable; manager can copy manually from the dialog
    }
  };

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
        search: searchFilter.trim() || undefined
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
    searchFilter,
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

  const fetchCustomers = useCallback(async () => {
    setLoadingCustomers(true);
    try {
      const data = await api.get('/api/manager/customers', {
        search: customerSearch.trim() || undefined
      });
      setCustomers(data.customers || []);
    } catch (err) {
      showToast('error', err.message || 'Failed to load customers.');
    } finally {
      setLoadingCustomers(false);
    }
  }, [customerSearch, showToast]);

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
        search: financialSearch.trim() || undefined
      });
      setFinancials(data);
    } catch (err) {
      showToast('error', err.message || 'Failed to load financials.');
    } finally {
      setLoadingFinancials(false);
    }
  }, [financialStatus, financialSearch, showToast]);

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

  const closeBookingModal = useCallback(() => {
    setBookingModalOpen(false);
    cancelIdempotencyKeyRef.current = null;
    cancelAttemptSignatureRef.current = '';
  }, []);

  const closeRefundModal = useCallback(() => {
    setRefundTarget(null);
    refundIdempotencyKeyRef.current = null;
    refundAttemptSignatureRef.current = '';
  }, []);

  // Close topmost modal on Escape
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key !== 'Escape') return;
      if (issuedTempCredential) dismissTempCredential();
      else if (lightboxReport) setLightboxReport(null);
      else if (refundTarget) closeRefundModal();
      else if (scheduleCleanerTarget) setScheduleCleanerTarget(null);
      else if (editCleanerTarget) setEditCleanerTarget(null);
      else if (addCleanerOpen) setAddCleanerOpen(false);
      else if (editCustomerTarget) setEditCustomerTarget(null);
      else if (addCustomerOpen) setAddCustomerOpen(false);
      else if (bookingModalOpen) closeBookingModal();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    issuedTempCredential,
    dismissTempCredential,
    lightboxReport,
    refundTarget,
    scheduleCleanerTarget,
    editCleanerTarget,
    addCleanerOpen,
    editCustomerTarget,
    addCustomerOpen,
    bookingModalOpen,
    closeRefundModal,
    closeBookingModal
  ]);

  const openBookingControl = async (bookingId) => {
    cancelIdempotencyKeyRef.current = null;
    cancelAttemptSignatureRef.current = '';
    setBookingModalOpen(true);
    setLoadingBookingDetail(true);
    setModalActionTab('assign');
    setForceAssign(false);
    setCancelReason('');
    setCancelOverridePercent('');
    setRescheduleReason('');
    try {
      const data = await api.get(`/api/manager/bookings/${bookingId}`);
      setBookingDetail(data);
      const b = data.booking;
      const defaultCandidate =
        data.candidate_cleaners?.find((c) => c.is_currently_assigned) ||
        data.candidate_cleaners?.find((c) => c.available && c.covers_postcode) ||
        data.candidate_cleaners?.find((c) => c.available) ||
        data.candidate_cleaners?.[0];
      setSelectedCleanerId(
        b.cleaner_id ? String(b.cleaner_id) : defaultCandidate ? String(defaultCandidate.id) : ''
      );
      setRescheduleDate(b.scheduled_date || todayIso);
      setRescheduleTime(b.scheduled_time || '10:00');
    } catch (err) {
      showToast('error', err.message || 'Unable to load booking detail.');
      closeBookingModal();
    } finally {
      setLoadingBookingDetail(false);
    }
  };

  const refreshOperationalViews = async () => {
    await Promise.all([fetchOverview(), fetchBookings(), fetchCleaners()]);
    if (activeTab === 'financials') {
      await fetchFinancials();
    }
  };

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
      await openBookingControl(bookingDetail.booking.id);
      await refreshOperationalViews();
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
      await openBookingControl(bookingDetail.booking.id);
      await refreshOperationalViews();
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
      await openBookingControl(bookingDetail.booking.id);
      await refreshOperationalViews();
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

  // Day breakdown for Week & Month calendar summaries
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

  // Cleaner modal handlers
  const handleCreateCleaner = async (e) => {
    e.preventDefault();
    if (newCleanerForm.password && newCleanerForm.password.length < 12) {
      showToast('error', 'Password must be at least 12 characters.');
      return;
    }
    setSavingCleaner(true);
    try {
      const res = await api.post('/api/manager/cleaners', {
        full_name: newCleanerForm.full_name,
        email: newCleanerForm.email,
        phone: newCleanerForm.phone || undefined,
        password: newCleanerForm.password || undefined,
        employee_code: newCleanerForm.employee_code || undefined,
        hourly_rate_pence: inputGbpToPence(newCleanerForm.hourly_rate_gbp),
        employment_status: newCleanerForm.employment_status,
        coverage_postcodes: newCleanerForm.coverage_postcodes,
        skills: newCleanerForm.skills,
        bio: newCleanerForm.bio
      });
      showToast(
        'success',
        `Cleaner ${res.cleaner.full_name} (${res.cleaner.employee_code}) added.`
      );
      if (res.temporaryPassword) {
        setCopiedTempPassword(false);
        setIssuedTempCredential({
          email: res.cleaner.email,
          fullName: res.cleaner.full_name,
          role: 'Cleaner',
          temporaryPassword: res.temporaryPassword
        });
      }
      setAddCleanerOpen(false);
      setNewCleanerForm({
        full_name: '',
        email: '',
        phone: '',
        password: '',
        employee_code: '',
        hourly_rate_gbp: '18.50',
        employment_status: 'available',
        coverage_postcodes: 'SW1, W1',
        skills: 'House Cleaning, Deep Clean',
        bio: ''
      });
      await Promise.all([fetchCleaners(), fetchOverview()]);
    } catch (err) {
      showToast('error', err.message || 'Unable to create cleaner.');
    } finally {
      setSavingCleaner(false);
    }
  };

  const openEditCleaner = (cleaner) => {
    setEditCleanerTarget(cleaner);
    setEditCleanerForm({
      full_name: cleaner.full_name || '',
      email: cleaner.email || '',
      phone: cleaner.phone || '',
      default_address: cleaner.default_address || '',
      default_postcode: cleaner.default_postcode || '',
      employee_code: cleaner.employee_code || '',
      hourly_rate_gbp: penceToInputGbp(cleaner.hourly_rate_pence),
      employment_status: cleaner.employment_status || 'available',
      coverage_postcodes: (cleaner.coverage_postcodes || []).join(', '),
      skills: (cleaner.skills || []).join(', '),
      bio: cleaner.bio || '',
      password: '',
      is_active: Boolean(cleaner.is_active)
    });
  };

  const handleUpdateCleaner = async (e) => {
    e.preventDefault();
    if (!editCleanerTarget || !editCleanerForm) return;
    if (editCleanerForm.password && editCleanerForm.password.length < 12) {
      showToast('error', 'Password must be at least 12 characters.');
      return;
    }
    setSavingCleaner(true);
    try {
      await api.patch(`/api/manager/cleaners/${editCleanerTarget.id}`, {
        full_name: editCleanerForm.full_name,
        email: editCleanerForm.email,
        phone: editCleanerForm.phone,
        default_address: editCleanerForm.default_address,
        default_postcode: editCleanerForm.default_postcode,
        employee_code: editCleanerForm.employee_code,
        hourly_rate_pence: inputGbpToPence(editCleanerForm.hourly_rate_gbp),
        employment_status: editCleanerForm.employment_status,
        coverage_postcodes: editCleanerForm.coverage_postcodes,
        skills: editCleanerForm.skills,
        bio: editCleanerForm.bio,
        is_active: editCleanerForm.is_active,
        ...(editCleanerForm.password ? { password: editCleanerForm.password } : {})
      });
      showToast('success', `Updated cleaner profile for ${editCleanerForm.full_name}.`);
      setEditCleanerTarget(null);
      await Promise.all([fetchCleaners(), fetchOverview()]);
    } catch (err) {
      showToast('error', err.message || 'Unable to update cleaner.');
    } finally {
      setSavingCleaner(false);
    }
  };

  const openScheduleModal = (cleaner) => {
    setScheduleCleanerTarget(cleaner);
    const existingSlots = cleaner.availability || [];
    const weeklyMap = new Map();
    const overrides = [];
    for (const slot of existingSlots) {
      if (slot.specific_date) {
        overrides.push(slot);
      } else if (slot.day_of_week !== null && slot.day_of_week !== undefined) {
        weeklyMap.set(Number(slot.day_of_week), slot);
      }
    }

    setScheduleRows(
      WEEKDAYS.map((wd) => {
        const match = weeklyMap.get(wd.day);
        return {
          day_of_week: wd.day,
          label: wd.label,
          enabled: Boolean(match && match.is_available),
          start_time: match?.start_time || '08:00',
          end_time: match?.end_time || '18:00',
          notes: match?.notes || 'Standard London shift'
        };
      })
    );
    setScheduleOverrides(overrides);
  };

  const handleSaveWeeklySchedule = async (e) => {
    e.preventDefault();
    if (!scheduleCleanerTarget) return;
    setSavingCleaner(true);
    try {
      const slots = scheduleRows
        .filter((r) => r.enabled)
        .map((r) => ({
          day_of_week: r.day_of_week,
          start_time: r.start_time,
          end_time: r.end_time,
          is_available: 1,
          notes: r.notes || 'Standard shift'
        }));

      const res = await api.put(
        `/api/manager/cleaners/${scheduleCleanerTarget.id}/availability`,
        { slots }
      );
      setScheduleOverrides((res.slots || []).filter((s) => s.specific_date));
      showToast(
        'success',
        `Saved weekly working hours for ${scheduleCleanerTarget.full_name}.`
      );
      setScheduleCleanerTarget(null);
      await fetchCleaners();
    } catch (err) {
      showToast('error', err.message || 'Unable to update cleaner schedule.');
    } finally {
      setSavingCleaner(false);
    }
  };

  const handleAddScheduleOverride = async (e) => {
    e.preventDefault();
    if (!scheduleCleanerTarget) return;
    setSavingCleaner(true);
    try {
      const res = await api.put(
        `/api/manager/cleaners/${scheduleCleanerTarget.id}/availability`,
        {
          action: 'add_override',
          ...newOverride
        }
      );
      setScheduleOverrides((res.slots || []).filter((s) => s.specific_date));
      showToast('success', `Date override added for ${newOverride.specific_date}.`);
      await fetchCleaners();
    } catch (err) {
      showToast('error', err.message || 'Unable to add date override.');
    } finally {
      setSavingCleaner(false);
    }
  };

  const handleDeleteScheduleOverride = async (slotId) => {
    if (!scheduleCleanerTarget) return;
    setSavingCleaner(true);
    try {
      const res = await api.put(
        `/api/manager/cleaners/${scheduleCleanerTarget.id}/availability`,
        {
          action: 'delete_slot',
          slotId
        }
      );
      setScheduleOverrides((res.slots || []).filter((s) => s.specific_date));
      showToast('success', 'Date override removed.');
      await fetchCleaners();
    } catch (err) {
      showToast('error', err.message || 'Unable to remove date override.');
    } finally {
      setSavingCleaner(false);
    }
  };

  // Customers handlers
  const handleCreateCustomer = async (e) => {
    e.preventDefault();
    if (newCustomerForm.password && newCustomerForm.password.length < 12) {
      showToast('error', 'Password must be at least 12 characters.');
      return;
    }
    setSavingCustomer(true);
    try {
      const res = await api.post('/api/manager/customers', {
        full_name: newCustomerForm.full_name,
        email: newCustomerForm.email,
        phone: newCustomerForm.phone || undefined,
        default_address: newCustomerForm.default_address || undefined,
        default_postcode: newCustomerForm.default_postcode || undefined,
        password: newCustomerForm.password || undefined
      });
      showToast(
        'success',
        `Customer ${res.customer.full_name} added to directory.`
      );
      if (res.temporaryPassword) {
        setCopiedTempPassword(false);
        setIssuedTempCredential({
          email: res.customer.email,
          fullName: res.customer.full_name,
          role: 'Customer',
          temporaryPassword: res.temporaryPassword
        });
      }
      setAddCustomerOpen(false);
      setNewCustomerForm({
        full_name: '',
        email: '',
        phone: '',
        default_address: '',
        default_postcode: '',
        password: ''
      });
      await fetchCustomers();
    } catch (err) {
      showToast('error', err.message || 'Unable to create customer.');
    } finally {
      setSavingCustomer(false);
    }
  };

  const openEditCustomer = (cust) => {
    setEditCustomerTarget(cust);
    setEditCustomerForm({
      full_name: cust.full_name || '',
      email: cust.email || '',
      phone: cust.phone || '',
      default_address: cust.default_address || '',
      default_postcode: cust.default_postcode || '',
      password: '',
      is_active: Boolean(cust.is_active)
    });
  };

  const handleUpdateCustomer = async (e) => {
    e.preventDefault();
    if (!editCustomerTarget || !editCustomerForm) return;
    if (editCustomerForm.password && editCustomerForm.password.length < 12) {
      showToast('error', 'Password must be at least 12 characters.');
      return;
    }
    setSavingCustomer(true);
    try {
      await api.patch(`/api/manager/customers/${editCustomerTarget.id}`, {
        full_name: editCustomerForm.full_name,
        email: editCustomerForm.email,
        phone: editCustomerForm.phone,
        default_address: editCustomerForm.default_address,
        default_postcode: editCustomerForm.default_postcode,
        is_active: editCustomerForm.is_active,
        ...(editCustomerForm.password ? { password: editCustomerForm.password } : {})
      });
      showToast('success', `Updated customer ${editCustomerForm.full_name}.`);
      setEditCustomerTarget(null);
      await fetchCustomers();
    } catch (err) {
      showToast('error', err.message || 'Unable to update customer.');
    } finally {
      setSavingCustomer(false);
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

  // Services, Addons & Settings handlers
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

  // Reports handlers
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

  // Financials & Exports handlers
  const openRefundModal = (payment) => {
    const remaining =
      Number(payment.amount_pence || 0) -
      Number(payment.refunded_amount_pence || 0);
    refundIdempotencyKeyRef.current = null;
    refundAttemptSignatureRef.current = '';
    setRefundTarget(payment);
    setRefundAmountGbp(penceToInputGbp(remaining));
    setRefundReason('Manager courtesy refund');
  };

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
      closeRefundModal();
      await Promise.all([fetchFinancials(), fetchOverview(), fetchBookings()]);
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

        {/* TAB 1: OPERATIONS OVERVIEW & BOOKINGS */}
        {activeTab === 'overview' && (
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
                  {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((lbl) => (
                    <div key={lbl}>{lbl}</div>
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
                            {b.scheduled_time} · {b.estimated_duration_mins}m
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
        )}

        {/* TAB 2: CLEANERS & AVAILABILITY */}
        {activeTab === 'cleaners' && (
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
                onClick={() => setAddCleanerOpen(true)}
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
                      const weeklyDays = (c.availability || [])
                        .filter((s) => !s.specific_date && s.is_available)
                        .map((s) =>
                          WEEKDAYS.find((w) => w.day === s.day_of_week)?.short || ''
                        )
                        .filter(Boolean);

                      return (
                        <tr key={c.id}>
                          <td>
                            <div style={{ fontWeight: 600 }}>{c.full_name}</div>
                            <div className="mgr-subline">
                              {c.employee_code} · {c.email}
                            </div>
                            {c.phone && (
                              <div className="mgr-subline">{c.phone}</div>
                            )}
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
                                onClick={() => openEditCleaner(c)}
                              >
                                <Edit3 size={14} />
                                <span>Edit</span>
                              </button>
                              <button
                                id={`btn-schedule-cleaner-${c.id}`}
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => openScheduleModal(c)}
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
        )}

        {/* TAB 3: CUSTOMERS DIRECTORY */}
        {activeTab === 'customers' && (
          <div className="stack-md">
            <div className="cluster-between">
              <div>
                <h2>Customers Directory</h2>
                <p className="text-sage" style={{ fontSize: '0.88rem' }}>
                  Registered London residential and corporate accounts with lifetime spend.
                </p>
              </div>
              <button
                id="btn-add-customer"
                type="button"
                className="btn btn-primary"
                onClick={() => setAddCustomerOpen(true)}
              >
                <UserPlus size={16} />
                <span>Add Customer</span>
              </button>
            </div>

            <div className="filter-bar">
              <div className="field">
                <label className="label" htmlFor="mgr-customer-search">
                  Search Customers
                </label>
                <input
                  id="mgr-customer-search"
                  type="search"
                  className="input"
                  placeholder="Search by name, email, phone, postcode..."
                  value={customerSearch}
                  onChange={(e) => setCustomerSearch(e.target.value)}
                />
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={fetchCustomers}
              >
                <Search size={15} />
                <span>Search</span>
              </button>
            </div>

            <div className="table-wrap">
              {loadingCustomers ? (
                <div className="loading-center">
                  <div className="spinner" />
                  <span>Loading customers...</span>
                </div>
              ) : customers.length === 0 ? (
                <div className="empty-state" style={{ margin: '1rem' }}>
                  No customers found.
                </div>
              ) : (
                <table className="data-table" id="mgr-customers-table">
                  <thead>
                    <tr>
                      <th>Customer</th>
                      <th>Default London Address</th>
                      <th>Bookings</th>
                      <th>Lifetime Spend</th>
                      <th>Status</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {customers.map((cust) => (
                      <tr key={cust.id}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{cust.full_name}</div>
                          <div className="mgr-subline">{cust.email}</div>
                          {cust.phone && (
                            <div className="mgr-subline">{cust.phone}</div>
                          )}
                        </td>
                        <td>
                          <div>{cust.default_address || '—'}</div>
                          {cust.default_postcode && (
                            <div className="mgr-subline">
                              <strong>{cust.default_postcode}</strong>
                            </div>
                          )}
                        </td>
                        <td className="tabular-nums">
                          <strong>{cust.booking_count}</strong> total
                          <div className="mgr-subline">
                            {cust.completed_count} completed
                          </div>
                        </td>
                        <td className="tabular-nums" style={{ fontWeight: 600 }}>
                          {formatGBP(cust.lifetime_spend_pence)}
                        </td>
                        <td>
                          <StatusBadge
                            status={cust.is_active ? 'available' : 'inactive'}
                            label={cust.is_active ? 'Active' : 'Inactive'}
                          />
                        </td>
                        <td>
                          <div className="cluster" style={{ gap: '0.45rem' }}>
                            <button
                              id={`btn-edit-customer-${cust.id}`}
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => openEditCustomer(cust)}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              className={`btn btn-sm ${
                                cust.is_active
                                  ? 'btn-danger-outline'
                                  : 'btn-secondary'
                              }`}
                              disabled={togglingCustomerId !== null}
                              onClick={() => handleToggleCustomerActive(cust)}
                            >
                              {togglingCustomerId === cust.id
                                ? 'Updating...'
                                : cust.is_active
                                  ? 'Deactivate'
                                  : 'Activate'}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}

        {/* TAB 4: SERVICES, PRICING & POLICY */}
        {activeTab === 'services' && (
          <div className="stack-lg">
            {loadingConfig ? (
              <div className="loading-center">
                <div className="spinner" />
                <span>Loading pricing &amp; policy rules...</span>
              </div>
            ) : (
              <>
                <section className="stack-md">
                  <div>
                    <h2>Service Rates &amp; Duration Rules</h2>
                    <p className="text-sage" style={{ fontSize: '0.88rem' }}>
                      Live GBP rates and time estimates applied immediately to the customer quote engine.
                    </p>
                  </div>
                  <div className="mgr-service-grid">
                    {servicesDrafts.map((svc, idx) => (
                      <div key={svc.id} className="card">
                        <div className="card-header">
                          <div>
                            <h3>{svc.name}</h3>
                            <span className="mgr-subline">Slug: {svc.slug}</span>
                          </div>
                          <label className="cluster" style={{ fontSize: '0.82rem' }}>
                            <input
                              type="checkbox"
                              checked={Boolean(svc.is_active)}
                              onChange={(e) => {
                                const next = [...servicesDrafts];
                                next[idx] = { ...svc, is_active: e.target.checked };
                                setServicesDrafts(next);
                              }}
                            />
                            <span>Active</span>
                          </label>
                        </div>
                        <div className="card-body stack-sm">
                          <div className="form-grid">
                            <div className="field">
                              <label className="label">Base Price (£)</label>
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                className="input tabular-nums"
                                value={svc.base_price_gbp}
                                onChange={(e) => {
                                  const next = [...servicesDrafts];
                                  next[idx] = {
                                    ...svc,
                                    base_price_gbp: e.target.value
                                  };
                                  setServicesDrafts(next);
                                }}
                              />
                            </div>
                            <div className="field">
                              <label className="label">Per Bedroom (£)</label>
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                className="input tabular-nums"
                                value={svc.per_bedroom_gbp}
                                onChange={(e) => {
                                  const next = [...servicesDrafts];
                                  next[idx] = {
                                    ...svc,
                                    per_bedroom_gbp: e.target.value
                                  };
                                  setServicesDrafts(next);
                                }}
                              />
                            </div>
                            <div className="field">
                              <label className="label">Per Bathroom (£)</label>
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                className="input tabular-nums"
                                value={svc.per_bathroom_gbp}
                                onChange={(e) => {
                                  const next = [...servicesDrafts];
                                  next[idx] = {
                                    ...svc,
                                    per_bathroom_gbp: e.target.value
                                  };
                                  setServicesDrafts(next);
                                }}
                              />
                            </div>
                            <div className="field">
                              <label className="label">Per 100 sq ft (£)</label>
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                className="input tabular-nums"
                                value={svc.per_100sqft_gbp}
                                onChange={(e) => {
                                  const next = [...servicesDrafts];
                                  next[idx] = {
                                    ...svc,
                                    per_100sqft_gbp: e.target.value
                                  };
                                  setServicesDrafts(next);
                                }}
                              />
                            </div>
                          </div>

                          <div className="form-grid-3">
                            <div className="field">
                              <label className="label">Base Mins</label>
                              <input
                                type="number"
                                min="15"
                                className="input tabular-nums"
                                value={svc.base_duration_mins}
                                onChange={(e) => {
                                  const next = [...servicesDrafts];
                                  next[idx] = {
                                    ...svc,
                                    base_duration_mins: e.target.value
                                  };
                                  setServicesDrafts(next);
                                }}
                              />
                            </div>
                            <div className="field">
                              <label className="label">Mins/Bed</label>
                              <input
                                type="number"
                                min="0"
                                className="input tabular-nums"
                                value={svc.mins_per_bedroom}
                                onChange={(e) => {
                                  const next = [...servicesDrafts];
                                  next[idx] = {
                                    ...svc,
                                    mins_per_bedroom: e.target.value
                                  };
                                  setServicesDrafts(next);
                                }}
                              />
                            </div>
                            <div className="field">
                              <label className="label">Mins/Bath</label>
                              <input
                                type="number"
                                min="0"
                                className="input tabular-nums"
                                value={svc.mins_per_bathroom}
                                onChange={(e) => {
                                  const next = [...servicesDrafts];
                                  next[idx] = {
                                    ...svc,
                                    mins_per_bathroom: e.target.value
                                  };
                                  setServicesDrafts(next);
                                }}
                              />
                            </div>
                          </div>
                        </div>
                        <div className="card-footer cluster-between">
                          <span className="text-muted" style={{ fontSize: '0.78rem' }}>
                            ID #{svc.id}
                          </span>
                          <button
                            id={`btn-save-service-${svc.slug}`}
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={savingConfigId === `svc-${svc.id}`}
                            onClick={() => handleSaveService(svc)}
                          >
                            {savingConfigId === `svc-${svc.id}`
                              ? 'Saving...'
                              : 'Save Service'}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>

                <section className="stack-md">
                  <h2>Optional Add-ons</h2>
                  <div className="card">
                    {addonsDrafts.map((addon, idx) => (
                      <div key={addon.id} className="mgr-addon-row">
                        <div className="field">
                          <label className="label">Add-on Name</label>
                          <input
                            type="text"
                            className="input"
                            value={addon.name}
                            onChange={(e) => {
                              const next = [...addonsDrafts];
                              next[idx] = { ...addon, name: e.target.value };
                              setAddonsDrafts(next);
                            }}
                          />
                        </div>
                        <div className="field">
                          <label className="label">Price (£)</label>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            className="input tabular-nums"
                            value={addon.price_gbp}
                            onChange={(e) => {
                              const next = [...addonsDrafts];
                              next[idx] = { ...addon, price_gbp: e.target.value };
                              setAddonsDrafts(next);
                            }}
                          />
                        </div>
                        <div className="field">
                          <label className="label">Extra Mins</label>
                          <input
                            type="number"
                            min="0"
                            className="input tabular-nums"
                            value={addon.extra_duration_mins}
                            onChange={(e) => {
                              const next = [...addonsDrafts];
                              next[idx] = {
                                ...addon,
                                extra_duration_mins: e.target.value
                              };
                              setAddonsDrafts(next);
                            }}
                          />
                        </div>
                        <label className="cluster" style={{ paddingBottom: '0.45rem' }}>
                          <input
                            type="checkbox"
                            checked={Boolean(addon.is_active)}
                            onChange={(e) => {
                              const next = [...addonsDrafts];
                              next[idx] = { ...addon, is_active: e.target.checked };
                              setAddonsDrafts(next);
                            }}
                          />
                          <span>Active</span>
                        </label>
                        <button
                          id={`btn-save-addon-${addon.slug}`}
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={savingConfigId === `addon-${addon.id}`}
                          onClick={() => handleSaveAddon(addon)}
                        >
                          {savingConfigId === `addon-${addon.id}`
                            ? 'Saving...'
                            : 'Save'}
                        </button>
                      </div>
                    ))}
                  </div>
                </section>

                <section className="stack-md">
                  <h2>Cancellation, Reschedule &amp; VAT Policy Rules</h2>
                  <form className="card" onSubmit={handleSaveSettings}>
                    <div className="card-body form-grid-3">
                      <div className="field">
                        <label className="label" htmlFor="setting-company-name">
                          Trading Name
                        </label>
                        <input
                          id="setting-company-name"
                          type="text"
                          className="input"
                          value={settingsDraft.company_name || ''}
                          onChange={(e) =>
                            setSettingsDraft((s) => ({
                              ...s,
                              company_name: e.target.value
                            }))
                          }
                        />
                      </div>
                      <div className="field">
                        <label className="label" htmlFor="setting-free-cancel">
                          Free Cancellation (Hours Prior)
                        </label>
                        <input
                          id="setting-free-cancel"
                          type="number"
                          min="0"
                          className="input tabular-nums"
                          value={settingsDraft.free_cancel_hours || '24'}
                          onChange={(e) =>
                            setSettingsDraft((s) => ({
                              ...s,
                              free_cancel_hours: e.target.value
                            }))
                          }
                        />
                      </div>
                      <div className="field">
                        <label className="label" htmlFor="setting-partial-cancel">
                          Partial Refund Window (Hours Prior)
                        </label>
                        <input
                          id="setting-partial-cancel"
                          type="number"
                          min="0"
                          className="input tabular-nums"
                          value={settingsDraft.partial_cancel_hours || '12'}
                          onChange={(e) =>
                            setSettingsDraft((s) => ({
                              ...s,
                              partial_cancel_hours: e.target.value
                            }))
                          }
                        />
                      </div>
                      <div className="field">
                        <label className="label" htmlFor="setting-partial-percent">
                          Partial Refund (%)
                        </label>
                        <input
                          id="setting-partial-percent"
                          type="number"
                          min="0"
                          max="100"
                          className="input tabular-nums"
                          value={settingsDraft.partial_refund_percent || '50'}
                          onChange={(e) =>
                            setSettingsDraft((s) => ({
                              ...s,
                              partial_refund_percent: e.target.value
                            }))
                          }
                        />
                      </div>
                      <div className="field">
                        <label className="label" htmlFor="setting-min-reschedule">
                          Min Reschedule Notice (Hours)
                        </label>
                        <input
                          id="setting-min-reschedule"
                          type="number"
                          min="0"
                          className="input tabular-nums"
                          value={settingsDraft.min_reschedule_hours || '12'}
                          onChange={(e) =>
                            setSettingsDraft((s) => ({
                              ...s,
                              min_reschedule_hours: e.target.value
                            }))
                          }
                        />
                      </div>
                      <div className="field">
                        <label className="label" htmlFor="setting-vat-rate">
                          UK VAT Rate (%)
                        </label>
                        <input
                          id="setting-vat-rate"
                          type="number"
                          min="0"
                          max="100"
                          className="input tabular-nums"
                          value={settingsDraft.vat_rate_percent || '20'}
                          onChange={(e) =>
                            setSettingsDraft((s) => ({
                              ...s,
                              vat_rate_percent: e.target.value
                            }))
                          }
                        />
                      </div>
                    </div>
                    <div className="card-footer cluster-between">
                      <span className="text-sage" style={{ fontSize: '0.82rem' }}>
                        Changes apply immediately to customer self-service cancellation/reschedule previews and VAT calculations.
                      </span>
                      <button
                        id="btn-save-policy-settings"
                        type="submit"
                        className="btn btn-primary"
                        disabled={savingConfigId === 'settings'}
                      >
                        {savingConfigId === 'settings'
                          ? 'Saving Policy...'
                          : 'Save Policy Settings'}
                      </button>
                    </div>
                  </form>
                </section>
              </>
            )}
          </div>
        )}

        {/* TAB 5: JOB REPORTS & PHOTOS */}
        {activeTab === 'reports' && (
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
                              onClick={() => setLightboxReport(rep)}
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
                                onClick={() =>
                                  handleUpdateReportStatus(rep.id, 'reviewed')
                                }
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
                                onClick={() =>
                                  handleUpdateReportStatus(rep.id, 'resolved')
                                }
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
        )}

        {/* TAB 6: FINANCIALS & EXPORTS */}
        {activeTab === 'financials' && (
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
        )}
      </div>

      {/* MODAL: BOOKING CONTROL MODAL */}
      {bookingModalOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="booking-control-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeBookingModal();
          }}
        >
          <div className="modal-panel mgr-modal-lg">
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
                onClick={closeBookingModal}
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
                          {bookingDetail.booking.estimated_duration_mins}m)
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
      )}

      {/* MODAL: ADD NEW CLEANER */}
      {addCleanerOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-cleaner-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setAddCleanerOpen(false);
          }}
        >
          <div className="modal-panel">
            <div className="modal-header">
              <h2 id="add-cleaner-title">Add New Cleaner</h2>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setAddCleanerOpen(false)}
              >
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleCreateCleaner}>
              <div className="modal-body stack-md">
                <div className="form-grid">
                  <div className="field">
                    <label className="label" htmlFor="new-cln-name">
                      Full Name
                    </label>
                    <input
                      id="new-cln-name"
                      type="text"
                      className="input"
                      required
                      value={newCleanerForm.full_name}
                      onChange={(e) =>
                        setNewCleanerForm((f) => ({
                          ...f,
                          full_name: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label" htmlFor="new-cln-email">
                      Email
                    </label>
                    <input
                      id="new-cln-email"
                      type="email"
                      className="input"
                      required
                      value={newCleanerForm.email}
                      onChange={(e) =>
                        setNewCleanerForm((f) => ({
                          ...f,
                          email: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label" htmlFor="new-cln-phone">
                      Phone
                    </label>
                    <input
                      id="new-cln-phone"
                      type="tel"
                      className="input"
                      placeholder="+44 7700 900120"
                      value={newCleanerForm.phone}
                      onChange={(e) =>
                        setNewCleanerForm((f) => ({
                          ...f,
                          phone: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label" htmlFor="new-cln-password">
                      Password (optional, min 12 chars)
                    </label>
                    <input
                      id="new-cln-password"
                      type="password"
                      minLength={12}
                      autoComplete="new-password"
                      className="input"
                      placeholder="Min 12 chars, or leave blank to auto-generate"
                      value={newCleanerForm.password}
                      onChange={(e) =>
                        setNewCleanerForm((f) => ({
                          ...f,
                          password: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label" htmlFor="new-cln-code">
                      Employee Code
                    </label>
                    <input
                      id="new-cln-code"
                      type="text"
                      className="input"
                      placeholder="Auto (e.g. TMC-CLN-04)"
                      value={newCleanerForm.employee_code}
                      onChange={(e) =>
                        setNewCleanerForm((f) => ({
                          ...f,
                          employee_code: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label" htmlFor="new-cln-rate">
                      Hourly Rate (£)
                    </label>
                    <input
                      id="new-cln-rate"
                      type="number"
                      step="0.50"
                      min="0"
                      className="input tabular-nums"
                      value={newCleanerForm.hourly_rate_gbp}
                      onChange={(e) =>
                        setNewCleanerForm((f) => ({
                          ...f,
                          hourly_rate_gbp: e.target.value
                        }))
                      }
                    />
                  </div>
                </div>
                <div className="form-grid">
                  <div className="field">
                    <label className="label" htmlFor="new-cln-zones">
                      Coverage Postcodes (comma-separated)
                    </label>
                    <input
                      id="new-cln-zones"
                      type="text"
                      className="input"
                      value={newCleanerForm.coverage_postcodes}
                      onChange={(e) =>
                        setNewCleanerForm((f) => ({
                          ...f,
                          coverage_postcodes: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label" htmlFor="new-cln-status">
                      Employment Status
                    </label>
                    <select
                      id="new-cln-status"
                      className="select"
                      value={newCleanerForm.employment_status}
                      onChange={(e) =>
                        setNewCleanerForm((f) => ({
                          ...f,
                          employment_status: e.target.value
                        }))
                      }
                    >
                      <option value="available">Available</option>
                      <option value="off_duty">Off Duty</option>
                      <option value="on_job">On Job</option>
                      <option value="inactive">Inactive</option>
                    </select>
                  </div>
                </div>
                <div className="field">
                  <label className="label" htmlFor="new-cln-skills">
                    Skills (comma-separated)
                  </label>
                  <input
                    id="new-cln-skills"
                    type="text"
                    className="input"
                    value={newCleanerForm.skills}
                    onChange={(e) =>
                      setNewCleanerForm((f) => ({ ...f, skills: e.target.value }))
                    }
                  />
                </div>
                <div className="field">
                  <label className="label" htmlFor="new-cln-bio">
                    Profile Bio
                  </label>
                  <textarea
                    id="new-cln-bio"
                    className="textarea"
                    value={newCleanerForm.bio}
                    onChange={(e) =>
                      setNewCleanerForm((f) => ({ ...f, bio: e.target.value }))
                    }
                  />
                </div>
              </div>
              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setAddCleanerOpen(false)}
                >
                  Cancel
                </button>
                <button
                  id="btn-submit-new-cleaner"
                  type="submit"
                  className="btn btn-primary"
                  disabled={savingCleaner}
                >
                  {savingCleaner ? 'Creating...' : 'Create Cleaner'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: EDIT CLEANER PROFILE */}
      {editCleanerTarget && editCleanerForm && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="edit-cleaner-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditCleanerTarget(null);
          }}
        >
          <div className="modal-panel">
            <div className="modal-header">
              <h2 id="edit-cleaner-title">
                Edit Cleaner · {editCleanerTarget.full_name}
              </h2>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setEditCleanerTarget(null)}
              >
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleUpdateCleaner}>
              <div className="modal-body stack-md">
                <div className="form-grid">
                  <div className="field">
                    <label className="label">Full Name</label>
                    <input
                      type="text"
                      className="input"
                      required
                      value={editCleanerForm.full_name}
                      onChange={(e) =>
                        setEditCleanerForm((f) => ({
                          ...f,
                          full_name: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label">Email</label>
                    <input
                      type="email"
                      className="input"
                      required
                      value={editCleanerForm.email}
                      onChange={(e) =>
                        setEditCleanerForm((f) => ({ ...f, email: e.target.value }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label">Phone</label>
                    <input
                      type="tel"
                      className="input"
                      value={editCleanerForm.phone}
                      onChange={(e) =>
                        setEditCleanerForm((f) => ({ ...f, phone: e.target.value }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label">Employee Code</label>
                    <input
                      type="text"
                      className="input"
                      required
                      value={editCleanerForm.employee_code}
                      onChange={(e) =>
                        setEditCleanerForm((f) => ({
                          ...f,
                          employee_code: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label">Hourly Rate (£)</label>
                    <input
                      type="number"
                      step="0.50"
                      min="0"
                      className="input tabular-nums"
                      value={editCleanerForm.hourly_rate_gbp}
                      onChange={(e) =>
                        setEditCleanerForm((f) => ({
                          ...f,
                          hourly_rate_gbp: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label">Employment Status</label>
                    <select
                      className="select"
                      value={editCleanerForm.employment_status}
                      onChange={(e) =>
                        setEditCleanerForm((f) => ({
                          ...f,
                          employment_status: e.target.value
                        }))
                      }
                    >
                      <option value="available">Available</option>
                      <option value="on_job">On Job</option>
                      <option value="off_duty">Off Duty</option>
                      <option value="inactive">Inactive</option>
                    </select>
                  </div>
                </div>
                <div className="field">
                  <label className="label">Coverage Postcodes</label>
                  <input
                    type="text"
                    className="input"
                    value={editCleanerForm.coverage_postcodes}
                    onChange={(e) =>
                      setEditCleanerForm((f) => ({
                        ...f,
                        coverage_postcodes: e.target.value
                      }))
                    }
                  />
                </div>
                <div className="field">
                  <label className="label">Skills</label>
                  <input
                    type="text"
                    className="input"
                    value={editCleanerForm.skills}
                    onChange={(e) =>
                      setEditCleanerForm((f) => ({ ...f, skills: e.target.value }))
                    }
                  />
                </div>
                <div className="field">
                  <label className="label">Bio</label>
                  <textarea
                    className="textarea"
                    value={editCleanerForm.bio}
                    onChange={(e) =>
                      setEditCleanerForm((f) => ({ ...f, bio: e.target.value }))
                    }
                  />
                </div>
                <div className="field">
                  <label className="label" htmlFor="edit-cln-password">
                    Reset Password (optional, min 12 chars)
                  </label>
                  <input
                    id="edit-cln-password"
                    type="password"
                    minLength={12}
                    autoComplete="new-password"
                    className="input"
                    placeholder="Leave blank to keep current password (min 12 chars to reset)"
                    value={editCleanerForm.password || ''}
                    onChange={(e) =>
                      setEditCleanerForm((f) => ({
                        ...f,
                        password: e.target.value
                      }))
                    }
                  />
                  <span className="mgr-subline">
                    Setting a new password immediately signs out all active sessions for this cleaner.
                  </span>
                </div>
                <label className="cluster">
                  <input
                    type="checkbox"
                    checked={editCleanerForm.is_active}
                    onChange={(e) =>
                      setEditCleanerForm((f) => ({
                        ...f,
                        is_active: e.target.checked
                      }))
                    }
                  />
                  <span>Account active (can sign in and receive jobs)</span>
                </label>
              </div>
              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setEditCleanerTarget(null)}
                >
                  Cancel
                </button>
                <button
                  id="btn-save-edit-cleaner"
                  type="submit"
                  className="btn btn-primary"
                  disabled={savingCleaner}
                >
                  {savingCleaner ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: EDIT CLEANER WEEKLY SCHEDULE */}
      {scheduleCleanerTarget && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="schedule-cleaner-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setScheduleCleanerTarget(null);
          }}
        >
          <div className="modal-panel mgr-modal-lg">
            <div className="modal-header">
              <h2 id="schedule-cleaner-title">
                Working Schedule · {scheduleCleanerTarget.full_name}
              </h2>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setScheduleCleanerTarget(null)}
              >
                <X size={18} />
              </button>
            </div>
            <div className="modal-body stack-md">
              <form onSubmit={handleSaveWeeklySchedule} className="stack-sm">
                <h3>Recurring Weekly Shifts</h3>
                {scheduleRows.map((row, idx) => (
                  <div key={row.day_of_week} className="mgr-schedule-row">
                    <label className="cluster" style={{ fontWeight: 600 }}>
                      <input
                        type="checkbox"
                        checked={row.enabled}
                        onChange={(e) => {
                          const next = [...scheduleRows];
                          next[idx] = { ...row, enabled: e.target.checked };
                          setScheduleRows(next);
                        }}
                      />
                      <span>{row.label}</span>
                    </label>
                    <input
                      type="time"
                      className="input"
                      disabled={!row.enabled}
                      value={row.start_time}
                      onChange={(e) => {
                        const next = [...scheduleRows];
                        next[idx] = { ...row, start_time: e.target.value };
                        setScheduleRows(next);
                      }}
                    />
                    <input
                      type="time"
                      className="input"
                      disabled={!row.enabled}
                      value={row.end_time}
                      onChange={(e) => {
                        const next = [...scheduleRows];
                        next[idx] = { ...row, end_time: e.target.value };
                        setScheduleRows(next);
                      }}
                    />
                    <span className="text-muted" style={{ fontSize: '0.78rem' }}>
                      {row.enabled ? 'Working' : 'Off'}
                    </span>
                  </div>
                ))}
                <div className="cluster" style={{ justifyContent: 'flex-end' }}>
                  <button
                    id="btn-save-weekly-schedule"
                    type="submit"
                    className="btn btn-primary"
                    disabled={savingCleaner}
                  >
                    {savingCleaner ? 'Saving...' : 'Save Weekly Schedule'}
                  </button>
                </div>
              </form>

              <hr style={{ border: 'none', borderTop: '1px solid var(--border-linen)' }} />

              <div className="stack-sm">
                <h3>Date-Specific Overrides (Holidays / Extra Shifts)</h3>
                {scheduleOverrides.length > 0 && (
                  <div className="stack-xs">
                    {scheduleOverrides.map((ov) => (
                      <div key={ov.id} className="mgr-detail-block">
                        <div className="cluster-between">
                          <div>
                            <strong>{formatDate(ov.specific_date)}</strong> ·{' '}
                            {ov.start_time}–{ov.end_time}{' '}
                            <StatusBadge
                              status={ov.is_available ? 'available' : 'cancelled'}
                              label={ov.is_available ? 'Available Override' : 'Unavailable / Leave'}
                            />
                            {ov.notes && (
                              <span className="mgr-subline" style={{ marginLeft: '0.5rem' }}>
                                ({ov.notes})
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            className="btn btn-danger-outline btn-sm"
                            onClick={() => handleDeleteScheduleOverride(ov.id)}
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <form onSubmit={handleAddScheduleOverride} className="form-grid">
                  <div className="field">
                    <label className="label">Date</label>
                    <input
                      type="date"
                      className="input"
                      required
                      value={newOverride.specific_date}
                      onChange={(e) =>
                        setNewOverride((o) => ({
                          ...o,
                          specific_date: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label">Availability Type</label>
                    <select
                      className="select"
                      value={newOverride.is_available ? 'available' : 'blocked'}
                      onChange={(e) =>
                        setNewOverride((o) => ({
                          ...o,
                          is_available: e.target.value === 'available'
                        }))
                      }
                    >
                      <option value="blocked">Mark Unavailable / Leave</option>
                      <option value="available">Extra Working Window</option>
                    </select>
                  </div>
                  <div className="field">
                    <label className="label">Start Time</label>
                    <input
                      type="time"
                      className="input"
                      value={newOverride.start_time}
                      onChange={(e) =>
                        setNewOverride((o) => ({ ...o, start_time: e.target.value }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label">End Time</label>
                    <input
                      type="time"
                      className="input"
                      value={newOverride.end_time}
                      onChange={(e) =>
                        setNewOverride((o) => ({ ...o, end_time: e.target.value }))
                      }
                    />
                  </div>
                  <div className="field field-span-2">
                    <label className="label">Notes</label>
                    <div className="cluster">
                      <input
                        type="text"
                        className="input"
                        style={{ flex: 1 }}
                        placeholder="e.g., Bank holiday leave"
                        value={newOverride.notes}
                        onChange={(e) =>
                          setNewOverride((o) => ({ ...o, notes: e.target.value }))
                        }
                      />
                      <button
                        type="submit"
                        className="btn btn-secondary"
                        disabled={savingCleaner}
                      >
                        Add Override
                      </button>
                    </div>
                  </div>
                </form>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: ADD CUSTOMER */}
      {addCustomerOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-customer-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setAddCustomerOpen(false);
          }}
        >
          <div className="modal-panel">
            <div className="modal-header">
              <h2 id="add-customer-title">Add New Customer</h2>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setAddCustomerOpen(false)}
              >
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleCreateCustomer}>
              <div className="modal-body stack-md">
                <div className="form-grid">
                  <div className="field">
                    <label className="label" htmlFor="new-cust-name">
                      Full Name
                    </label>
                    <input
                      id="new-cust-name"
                      type="text"
                      className="input"
                      required
                      value={newCustomerForm.full_name}
                      onChange={(e) =>
                        setNewCustomerForm((f) => ({
                          ...f,
                          full_name: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label" htmlFor="new-cust-email">
                      Email
                    </label>
                    <input
                      id="new-cust-email"
                      type="email"
                      className="input"
                      required
                      value={newCustomerForm.email}
                      onChange={(e) =>
                        setNewCustomerForm((f) => ({
                          ...f,
                          email: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label" htmlFor="new-cust-phone">
                      Phone
                    </label>
                    <input
                      id="new-cust-phone"
                      type="tel"
                      className="input"
                      placeholder="+44 7700 900250"
                      value={newCustomerForm.phone}
                      onChange={(e) =>
                        setNewCustomerForm((f) => ({
                          ...f,
                          phone: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label" htmlFor="new-cust-postcode">
                      London Postcode
                    </label>
                    <input
                      id="new-cust-postcode"
                      type="text"
                      className="input"
                      placeholder="SW1X 8HT"
                      value={newCustomerForm.default_postcode}
                      onChange={(e) =>
                        setNewCustomerForm((f) => ({
                          ...f,
                          default_postcode: e.target.value
                        }))
                      }
                    />
                  </div>
                </div>
                <div className="field">
                  <label className="label" htmlFor="new-cust-address">
                    Default Address
                  </label>
                  <input
                    id="new-cust-address"
                    type="text"
                    className="input"
                    placeholder="14 Belgrave Square, London"
                    value={newCustomerForm.default_address}
                    onChange={(e) =>
                      setNewCustomerForm((f) => ({
                        ...f,
                        default_address: e.target.value
                      }))
                    }
                  />
                </div>
                <div className="field">
                  <label className="label" htmlFor="new-cust-password">
                    Password (optional, min 12 chars)
                  </label>
                  <input
                    id="new-cust-password"
                    type="password"
                    minLength={12}
                    autoComplete="new-password"
                    className="input"
                    placeholder="Min 12 chars, or leave blank to auto-generate"
                    value={newCustomerForm.password}
                    onChange={(e) =>
                      setNewCustomerForm((f) => ({
                        ...f,
                        password: e.target.value
                      }))
                    }
                  />
                </div>
              </div>
              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setAddCustomerOpen(false)}
                >
                  Cancel
                </button>
                <button
                  id="btn-submit-new-customer"
                  type="submit"
                  className="btn btn-primary"
                  disabled={savingCustomer}
                >
                  {savingCustomer ? 'Creating...' : 'Create Customer'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: EDIT CUSTOMER */}
      {editCustomerTarget && editCustomerForm && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="edit-customer-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditCustomerTarget(null);
          }}
        >
          <div className="modal-panel">
            <div className="modal-header">
              <h2 id="edit-customer-title">
                Edit Customer · {editCustomerTarget.full_name}
              </h2>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setEditCustomerTarget(null)}
              >
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleUpdateCustomer}>
              <div className="modal-body stack-md">
                <div className="form-grid">
                  <div className="field">
                    <label className="label">Full Name</label>
                    <input
                      type="text"
                      className="input"
                      required
                      value={editCustomerForm.full_name}
                      onChange={(e) =>
                        setEditCustomerForm((f) => ({
                          ...f,
                          full_name: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label">Email</label>
                    <input
                      type="email"
                      className="input"
                      required
                      value={editCustomerForm.email}
                      onChange={(e) =>
                        setEditCustomerForm((f) => ({
                          ...f,
                          email: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label">Phone</label>
                    <input
                      type="tel"
                      className="input"
                      value={editCustomerForm.phone}
                      onChange={(e) =>
                        setEditCustomerForm((f) => ({
                          ...f,
                          phone: e.target.value
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label className="label">London Postcode</label>
                    <input
                      type="text"
                      className="input"
                      value={editCustomerForm.default_postcode}
                      onChange={(e) =>
                        setEditCustomerForm((f) => ({
                          ...f,
                          default_postcode: e.target.value
                        }))
                      }
                    />
                  </div>
                </div>
                <div className="field">
                  <label className="label">Default Address</label>
                  <input
                    type="text"
                    className="input"
                    value={editCustomerForm.default_address}
                    onChange={(e) =>
                      setEditCustomerForm((f) => ({
                        ...f,
                        default_address: e.target.value
                      }))
                    }
                  />
                </div>
                <div className="field">
                  <label className="label" htmlFor="edit-cust-password">
                    Reset Password (optional, min 12 chars)
                  </label>
                  <input
                    id="edit-cust-password"
                    type="password"
                    minLength={12}
                    autoComplete="new-password"
                    className="input"
                    placeholder="Leave blank to keep current password (min 12 chars to reset)"
                    value={editCustomerForm.password || ''}
                    onChange={(e) =>
                      setEditCustomerForm((f) => ({
                        ...f,
                        password: e.target.value
                      }))
                    }
                  />
                  <span className="mgr-subline">
                    Setting a new password immediately signs out all active sessions for this customer.
                  </span>
                </div>
                <label className="cluster">
                  <input
                    type="checkbox"
                    checked={editCustomerForm.is_active}
                    onChange={(e) =>
                      setEditCustomerForm((f) => ({
                        ...f,
                        is_active: e.target.checked
                      }))
                    }
                  />
                  <span>Customer account active</span>
                </label>
              </div>
              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setEditCustomerTarget(null)}
                >
                  Cancel
                </button>
                <button
                  id="btn-save-edit-customer"
                  type="submit"
                  className="btn btn-primary"
                  disabled={savingCustomer}
                >
                  {savingCustomer ? 'Saving...' : 'Save Customer'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: PHOTO LIGHTBOX */}
      {lightboxReport && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="lightbox-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setLightboxReport(null);
          }}
        >
          <div className="modal-panel mgr-modal-lg">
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
                onClick={() => setLightboxReport(null)}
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
                onClick={() => setLightboxReport(null)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: ISSUE MANUAL REFUND */}
      {refundTarget && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="refund-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeRefundModal();
          }}
        >
          <div className="modal-panel">
            <div className="modal-header">
              <h2 id="refund-modal-title">
                Issue Refund · {refundTarget.reference_code}
              </h2>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={closeRefundModal}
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
                  onClick={closeRefundModal}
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
      )}
      {/* MODAL: ONE-TIME TEMPORARY CREDENTIAL (NON-LIVE REGION) */}
      {issuedTempCredential && (
        <div
          id="temp-credential-dialog"
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="temp-credential-title"
        >
          <div className="modal-panel">
            <div className="modal-header">
              <div className="cluster" style={{ gap: '0.5rem' }}>
                <KeyRound size={18} className="text-forest" aria-hidden="true" />
                <h2 id="temp-credential-title">One-Time Temporary Password</h2>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-label="Dismiss temporary password"
                onClick={dismissTempCredential}
              >
                <X size={18} />
              </button>
            </div>
            <div className="modal-body stack-md">
              <p className="text-sage" style={{ fontSize: '0.88rem' }}>
                Share this temporary password securely with the new{' '}
                {issuedTempCredential.role.toLowerCase()}. For security, it is
                shown once and cleared from memory when dismissed.
              </p>

              <div className="mgr-detail-block">
                <div className="mgr-detail-row">
                  <span className="mgr-detail-label">Account Role</span>
                  <strong>{issuedTempCredential.role}</strong>
                </div>
                <div className="mgr-detail-row">
                  <span className="mgr-detail-label">Full Name</span>
                  <strong>{issuedTempCredential.fullName}</strong>
                </div>
                <div className="mgr-detail-row">
                  <span className="mgr-detail-label">Login Email</span>
                  <span>{issuedTempCredential.email}</span>
                </div>
                <div className="mgr-detail-row">
                  <span className="mgr-detail-label">Temporary Password</span>
                  <code
                    id="temp-credential-password"
                    className="mgr-temp-password-code"
                  >
                    {issuedTempCredential.temporaryPassword}
                  </code>
                </div>
              </div>
            </div>
            <div className="modal-footer">
              <button
                id="btn-copy-temp-password"
                type="button"
                className="btn btn-secondary"
                onClick={handleCopyTempPassword}
              >
                {copiedTempPassword ? <Check size={15} /> : <Copy size={15} />}
                <span>{copiedTempPassword ? 'Copied' : 'Copy Password'}</span>
              </button>
              <button
                id="btn-dismiss-temp-credential"
                type="button"
                className="btn btn-primary"
                onClick={dismissTempCredential}
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
