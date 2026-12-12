import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  Camera,
  Check,
  CheckCircle2,
  ClipboardList,
  Clock,
  FileText,
  Home,
  MapPin,
  Phone,
  Plus,
  RefreshCw,
  Sparkles,
  Star,
  Trash2,
  Truck,
  Upload,
  User,
  X
} from 'lucide-react';
import {
  api,
  formatDate,
  formatDateTime,
  getLondonTodayIso,
  getScheduledWindowStatus,
  resolveAssetUrl
} from '../api/client.js';
import { useAuth } from '../context/AuthContext.jsx';
import StatusBadge from '../components/StatusBadge.jsx';
import '../styles/cleaner.css';

const WORK_DAYS = [
  { day: 1, label: 'Monday' },
  { day: 2, label: 'Tuesday' },
  { day: 3, label: 'Wednesday' },
  { day: 4, label: 'Thursday' },
  { day: 5, label: 'Friday' },
  { day: 6, label: 'Saturday' }
];

const JOB_STEPS = [
  { key: 'assigned', label: 'Assigned' },
  { key: 'on_the_way', label: 'On the Way' },
  { key: 'in_progress', label: 'In Progress' },
  { key: 'completed', label: 'Completed' }
];

function canSubmitCompletionReport(job) {
  return Boolean(job && ['in_progress', 'completed'].includes(job.status));
}

function formatDuration(mins) {
  const total = Number(mins || 0);
  if (!total) return '—';
  const hrs = Math.floor(total / 60);
  const rem = total % 60;
  if (hrs === 0) return `${rem} mins`;
  if (rem === 0) return `${hrs}h`;
  return `${hrs}h ${rem}m`;
}

function getStepIndex(status) {
  if (status === 'completed') return 3;
  if (status === 'in_progress') return 2;
  if (status === 'on_the_way') return 1;
  return 0;
}

function buildWeeklyDraft(slots = []) {
  const map = {};
  const weeklySlots = slots.filter((s) => s.specific_date === null);

  for (const { day } of WORK_DAYS) {
    const found = weeklySlots.find((s) => Number(s.day_of_week) === day);
    map[day] = {
      day_of_week: day,
      is_available: found ? Boolean(found.is_available) : false,
      start_time: found?.start_time || '08:00',
      end_time: found?.end_time || '18:00',
      notes: found?.notes || ''
    };
  }
  return map;
}

export default function CleanerDashboard() {
  const { user, refreshUser } = useAuth();

  const [activeTab, setActiveTab] = useState('active');
  const [jobs, setJobs] = useState([]);
  const [profile, setProfile] = useState(null);
  const [slots, setSlots] = useState([]);
  const [weeklyDraft, setWeeklyDraft] = useState(() => buildWeeklyDraft([]));

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyJobId, setBusyJobId] = useState(null);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [banner, setBanner] = useState(null);

  // Date override form state
  const [overrideDate, setOverrideDate] = useState('');
  const [overrideAvailable, setOverrideAvailable] = useState('0');
  const [overrideStart, setOverrideStart] = useState('08:00');
  const [overrideEnd, setOverrideEnd] = useState('18:00');
  const [overrideNotes, setOverrideNotes] = useState('');

  // Report / Photo modal state
  const [reportModalJob, setReportModalJob] = useState(null);
  const [reportType, setReportType] = useState('completion');
  const [reportSeverity, setReportSeverity] = useState('low');
  const [reportTitle, setReportTitle] = useState('');
  const [reportNotes, setReportNotes] = useState('');
  const [photoFile, setPhotoFile] = useState(null);
  const [photoPreviewUrl, setPhotoPreviewUrl] = useState('');
  const [reportError, setReportError] = useState('');
  const [submittingReport, setSubmittingReport] = useState(false);

  // Photo lightbox state
  const [lightboxPhoto, setLightboxPhoto] = useState(null);

  const [nowMs, setNowMs] = useState(() => Date.now());
  const todayStr = useMemo(() => getLondonTodayIso(new Date(nowMs)), [nowMs]);

  useEffect(() => {
    const interval = setInterval(() => {
      setNowMs(Date.now());
    }, 30000);
    return () => clearInterval(interval);
  }, []);

  const loadPortalData = useCallback(async ({ silent = false } = {}) => {
    if (silent) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }

    try {
      const [jobsRes, availRes] = await Promise.all([
        api.get('/api/cleaner/jobs', { bucket: 'all' }),
        api.get('/api/cleaner/availability')
      ]);

      setJobs(Array.isArray(jobsRes?.jobs) ? jobsRes.jobs : []);
      setProfile(jobsRes?.profile || null);

      const loadedSlots = Array.isArray(availRes?.slots) ? availRes.slots : [];
      setSlots(loadedSlots);
      setWeeklyDraft(buildWeeklyDraft(loadedSlots));
    } catch (err) {
      setBanner({
        type: 'error',
        text: err.message || 'Unable to load your cleaner assignments.'
      });
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadPortalData();
  }, [loadPortalData]);

  // Clean up local object URL preview when changed or unmounted
  useEffect(() => {
    return () => {
      if (photoPreviewUrl) {
        URL.revokeObjectURL(photoPreviewUrl);
      }
    };
  }, [photoPreviewUrl]);

  const activeJobs = useMemo(() => {
    return jobs.filter(
      (b) =>
        ['assigned', 'rescheduled', 'on_the_way', 'in_progress'].includes(
          b.status
        ) ||
        (b.scheduled_date === todayStr && b.status !== 'cancelled')
    );
  }, [jobs, todayStr]);

  const upcomingJobs = useMemo(() => {
    return jobs.filter(
      (b) =>
        ['assigned', 'rescheduled'].includes(b.status) &&
        b.scheduled_date > todayStr
    );
  }, [jobs, todayStr]);

  const historyJobs = useMemo(() => {
    return jobs
      .filter((b) => b.status === 'completed')
      .slice()
      .sort((a, b) => {
        const d = String(b.scheduled_date).localeCompare(
          String(a.scheduled_date)
        );
        if (d !== 0) return d;
        const t = String(b.scheduled_time).localeCompare(
          String(a.scheduled_time)
        );
        if (t !== 0) return t;
        return b.id - a.id;
      });
  }, [jobs]);

  const needsAckCount = useMemo(() => {
    return jobs.filter(
      (b) =>
        ['assigned', 'rescheduled'].includes(b.status) &&
        !b.cleaner_acknowledged
    ).length;
  }, [jobs]);

  const dateOverrides = useMemo(() => {
    return slots.filter((s) => Boolean(s.specific_date));
  }, [slots]);

  const sundaySlot = useMemo(() => {
    return slots.find(
      (s) => s.specific_date === null && Number(s.day_of_week) === 0
    );
  }, [slots]);

  const displayedProfile = profile || {
    full_name: user?.full_name || 'Cleaning Specialist',
    employee_code: user?.cleaner_profile?.employee_code || 'TMC-CLN',
    employment_status:
      user?.cleaner_profile?.employment_status || 'available',
    rating_avg: user?.cleaner_profile?.rating_avg ?? 4.9,
    completed_jobs_count: user?.cleaner_profile?.completed_jobs_count ?? 0,
    coverage_postcodes: user?.cleaner_profile?.coverage_postcodes || [],
    skills: user?.cleaner_profile?.skills || [],
    bio: user?.cleaner_profile?.bio || ''
  };

  async function handleAcknowledge(job) {
    setBusyJobId(job.id);
    setBanner(null);
    try {
      const data = await api.post(`/api/cleaner/jobs/${job.id}/acknowledge`);
      const updated = data?.job;
      if (updated) {
        setJobs((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item))
        );
      }
      setBanner({
        type: 'success',
        text: `Job ${job.reference_code} acknowledged.`
      });
    } catch (err) {
      setBanner({
        type: 'error',
        text: err.message || 'Could not acknowledge job.'
      });
    } finally {
      setBusyJobId(null);
    }
  }

  async function handleAdvanceStatus(job, nextStatus) {
    setBusyJobId(job.id);
    setBanner(null);
    try {
      const data = await api.patch(`/api/cleaner/jobs/${job.id}/status`, {
        status: nextStatus
      });
      const updated = data?.job;
      if (updated) {
        setJobs((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item))
        );
      }
      await loadPortalData({ silent: true });
      refreshUser?.();

      const labelMap = {
        on_the_way: 'marked On the Way',
        in_progress: 'started (In Progress)',
        completed: 'marked Completed'
      };
      setBanner({
        type: 'success',
        text: `Job ${job.reference_code} ${labelMap[nextStatus] || 'updated'}.`
      });
    } catch (err) {
      const message =
        err?.message ||
        (err?.code === 'JOB_NOT_ACKNOWLEDGED'
          ? 'Please acknowledge this job before marking On the Way.'
          : err?.code === 'SCHEDULE_WINDOW_BLOCKED'
            ? 'This action is outside the permitted Europe/London schedule window.'
            : 'Unable to update job status.');
      setBanner({
        type: 'error',
        text: message
      });
    } finally {
      setBusyJobId(null);
    }
  }

  function openReportModal(job, preferredType = null) {
    const completionAllowed = canSubmitCompletionReport(job);
    const defaultType =
      preferredType === 'completion' && !completionAllowed
        ? 'issue'
        : preferredType || (completionAllowed ? 'completion' : 'issue');

    setReportModalJob(job);
    setReportType(defaultType);
    setReportSeverity(defaultType === 'issue' ? 'medium' : 'low');
    setReportTitle('');
    setReportNotes('');
    setPhotoFile(null);
    setPhotoPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return '';
    });
    setReportError('');
  }

  function closeReportModal() {
    setReportModalJob(null);
    setPhotoFile(null);
    setPhotoPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return '';
    });
    setReportError('');
  }

  function handlePhotoSelect(e) {
    const file = e.target.files?.[0];
    setReportError('');
    if (!file) {
      setPhotoFile(null);
      setPhotoPreviewUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return '';
      });
      return;
    }

    const allowedTypes = ['image/png', 'image/jpeg', 'image/webp'];
    if (!allowedTypes.includes(file.type)) {
      setReportError('Please select a PNG, JPEG, or WEBP image.');
      e.target.value = '';
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setReportError('Photo must be 5MB or smaller.');
      e.target.value = '';
      return;
    }

    setPhotoFile(file);
    setPhotoPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return URL.createObjectURL(file);
    });
  }

  async function handleSubmitReport(e) {
    e.preventDefault();
    if (!reportModalJob) return;

    const cleanTitle = reportTitle.trim();
    if (!cleanTitle) {
      setReportError('Please enter a short summary title for this report.');
      return;
    }
    if (
      reportType === 'completion' &&
      !canSubmitCompletionReport(reportModalJob)
    ) {
      setReportError(
        'Completion reports are only available once cleaning is in progress or completed.'
      );
      return;
    }

    setSubmittingReport(true);
    setReportError('');

    try {
      const formData = new FormData();
      formData.append('reportType', reportType);
      formData.append('severity', reportSeverity);
      formData.append('title', cleanTitle);
      formData.append('notes', reportNotes.trim());
      if (photoFile) {
        formData.append('photo', photoFile);
      }

      const data = await api.upload(
        `/api/cleaner/jobs/${reportModalJob.id}/reports`,
        formData
      );

      const createdReport = data?.report;
      if (createdReport) {
        setJobs((prev) =>
          prev.map((j) =>
            j.id === reportModalJob.id
              ? {
                  ...j,
                  own_reports: [createdReport, ...(j.own_reports || [])]
                }
              : j
          )
        );
      }

      setBanner({
        type: 'success',
        text: `${reportType === 'issue' ? 'Issue report' : 'Completion update'} submitted for ${reportModalJob.reference_code}.`
      });
      closeReportModal();
    } catch (err) {
      setReportError(err.message || 'Failed to upload job report.');
    } finally {
      setSubmittingReport(false);
    }
  }

  function handleWeeklyDayChange(day, field, value) {
    setWeeklyDraft((prev) => ({
      ...prev,
      [day]: {
        ...prev[day],
        [field]: value
      }
    }));
  }

  async function handleSaveWeeklySchedule(e) {
    e.preventDefault();
    setSavingSchedule(true);
    setBanner(null);

    try {
      const weeklySlots = WORK_DAYS.map(({ day }) => ({
        day_of_week: day,
        start_time: weeklyDraft[day].start_time,
        end_time: weeklyDraft[day].end_time,
        is_available: Boolean(weeklyDraft[day].is_available),
        notes: weeklyDraft[day].notes?.trim() || null
      }));

      if (sundaySlot) {
        weeklySlots.unshift({
          day_of_week: 0,
          start_time: sundaySlot.start_time,
          end_time: sundaySlot.end_time,
          is_available: Boolean(sundaySlot.is_available),
          notes: sundaySlot.notes || null
        });
      }

      const data = await api.put('/api/cleaner/availability', { weeklySlots });
      const updatedSlots = Array.isArray(data?.slots) ? data.slots : [];
      setSlots(updatedSlots);
      setWeeklyDraft(buildWeeklyDraft(updatedSlots));
      setBanner({
        type: 'success',
        text: 'Weekly working hours saved.'
      });
    } catch (err) {
      setBanner({
        type: 'error',
        text: err.message || 'Unable to save weekly schedule.'
      });
    } finally {
      setSavingSchedule(false);
    }
  }

  async function handleAddOverride(e) {
    e.preventDefault();
    if (!overrideDate) {
      setBanner({
        type: 'error',
        text: 'Please choose a date for the availability override.'
      });
      return;
    }

    setSavingSchedule(true);
    setBanner(null);

    try {
      const data = await api.put('/api/cleaner/availability', {
        addOverride: {
          specific_date: overrideDate,
          start_time: overrideStart,
          end_time: overrideEnd,
          is_available: overrideAvailable === '1',
          notes: overrideNotes.trim() || null
        }
      });

      const updatedSlots = Array.isArray(data?.slots) ? data.slots : [];
      setSlots(updatedSlots);
      setOverrideDate('');
      setOverrideNotes('');
      setBanner({
        type: 'success',
        text: 'Date override added to your schedule.'
      });
    } catch (err) {
      setBanner({
        type: 'error',
        text: err.message || 'Could not add date override.'
      });
    } finally {
      setSavingSchedule(false);
    }
  }

  async function handleDeleteOverride(slotId) {
    setSavingSchedule(true);
    setBanner(null);
    try {
      const data = await api.put('/api/cleaner/availability', {
        deleteSlotId: slotId
      });
      const updatedSlots = Array.isArray(data?.slots) ? data.slots : [];
      setSlots(updatedSlots);
      setBanner({
        type: 'success',
        text: 'Date override removed.'
      });
    } catch (err) {
      setBanner({
        type: 'error',
        text: err.message || 'Could not remove date override.'
      });
    } finally {
      setSavingSchedule(false);
    }
  }

  function renderJobCard(job) {
    const isBusy = busyJobId === job.id;
    const isToday = job.scheduled_date === todayStr;
    const canAcknowledge =
      ['assigned', 'rescheduled'].includes(job.status) &&
      !job.cleaner_acknowledged;
    const canGoOnWay = ['assigned', 'rescheduled'].includes(job.status);
    const canStart = job.status === 'on_the_way';
    const canComplete = job.status === 'in_progress';
    const canReport = [
      'assigned',
      'rescheduled',
      'on_the_way',
      'in_progress',
      'completed'
    ].includes(job.status);
    const hideContact = job.status === 'completed' || job.status === 'cancelled';
    const stepIdx = getStepIndex(job.status);
    const windowStatus = getScheduledWindowStatus(
      job.scheduled_date,
      job.scheduled_time,
      Boolean(job.cleaner_acknowledged),
      job.status,
      { startedAt: job.started_at, now: new Date(nowMs) }
    );
    const activeWindowHint = canGoOnWay
      ? windowStatus.onTheWay.allowed
        ? ''
        : windowStatus.onTheWay.reason
      : canStart
        ? windowStatus.inProgress.allowed
          ? ''
          : windowStatus.inProgress.reason
        : canComplete
          ? windowStatus.completed.allowed
            ? ''
            : windowStatus.completed.reason
          : '';

    const addons = Array.isArray(job.addons) ? job.addons : [];
    const reports = Array.isArray(job.own_reports) ? job.own_reports : [];

    return (
      <article
        key={job.id}
        id={`cleaner-job-card-${job.id}`}
        className={`cleaner-job-card ${canAcknowledge ? 'needs-ack' : ''}`}
      >
        <div className="cleaner-job-header">
          <div>
            <div className="cleaner-job-ref-row">
              <span className="cleaner-job-ref tabular-nums">
                {job.reference_code}
              </span>
              {isToday && <span className="cleaner-today-pill">Today</span>}
            </div>
            <h3 className="cleaner-job-service">
              {job.service_name || 'Cleaning Appointment'}
            </h3>
          </div>

          <div className="cleaner-status-cluster">
            <StatusBadge status={job.status} />
            {['assigned', 'rescheduled'].includes(job.status) && (
              <span
                className={`cleaner-ack-pill ${
                  job.cleaner_acknowledged ? 'confirmed' : 'pending'
                }`}
              >
                {job.cleaner_acknowledged ? (
                  <>
                    <Check size={13} aria-hidden="true" />
                    <span>Acknowledged</span>
                  </>
                ) : (
                  <>
                    <AlertTriangle size={13} aria-hidden="true" />
                    <span>Action Needed</span>
                  </>
                )}
              </span>
            )}
          </div>
        </div>

        <div className="cleaner-stepper" aria-label="Job progress">
          {JOB_STEPS.map((step, idx) => {
            const stateClass =
              idx < stepIdx ? 'done' : idx === stepIdx ? 'current' : '';
            return (
              <div key={step.key} className={`cleaner-step ${stateClass}`}>
                <div className="cleaner-step-bar" />
                <span className="cleaner-step-label">{step.label}</span>
              </div>
            );
          })}
        </div>

        <div className="cleaner-job-body">
          <div className="cleaner-job-schedule-bar">
            <span className="cleaner-inline-meta tabular-nums">
              <Calendar size={15} className="text-forest" aria-hidden="true" />
              <span>{formatDate(job.scheduled_date)}</span>
            </span>
            <span className="cleaner-inline-meta tabular-nums">
              <Clock size={15} className="text-forest" aria-hidden="true" />
              <span>{job.scheduled_time} (London time)</span>
            </span>
            <span className="cleaner-inline-meta text-sage tabular-nums">
              <span>Est. {formatDuration(job.estimated_duration_mins)}</span>
            </span>
          </div>

          <div className="cleaner-address-block">
            <div className="cleaner-address-text">
              <MapPin
                size={16}
                className="text-forest"
                style={{ flexShrink: 0, marginTop: 3 }}
                aria-hidden="true"
              />
              <div>
                <div style={{ fontWeight: 600 }}>{job.address_line1}</div>
                <div className="text-sage" style={{ fontSize: '0.85rem' }}>
                  {[job.address_line2, job.city].filter(Boolean).join(' · ')}
                </div>
              </div>
            </div>
            <span
              id={`job-postcode-${job.id}`}
              className="cleaner-postcode-tag tabular-nums"
            >
              {job.postcode}
            </span>
          </div>

          <div className="cleaner-property-row">
            {job.bedrooms > 0 && (
              <span className="cleaner-spec-chip">
                <Home size={13} aria-hidden="true" />
                <span>
                  {job.bedrooms} {job.bedrooms === 1 ? 'Bedroom' : 'Bedrooms'}
                </span>
              </span>
            )}
            <span className="cleaner-spec-chip">
              <span>
                {job.bathrooms}{' '}
                {job.bathrooms === 1 ? 'Bathroom' : 'Bathrooms'}
              </span>
            </span>
            {job.square_footage > 0 && (
              <span className="cleaner-spec-chip tabular-nums">
                <span>{job.square_footage.toLocaleString('en-GB')} sq ft</span>
              </span>
            )}
          </div>

          {addons.length > 0 && (
            <div className="cleaner-addons-row" aria-label="Selected add-ons">
              {addons.map((addon, idx) => {
                const label =
                  typeof addon === 'string'
                    ? addon
                    : addon.name || addon.slug || 'Add-on';
                const extraMins =
                  typeof addon === 'object'
                    ? Number(addon.extra_duration_mins || 0)
                    : 0;
                return (
                  <span key={`${job.id}-addon-${idx}`} className="cleaner-addon-chip">
                    <Sparkles size={12} aria-hidden="true" />
                    <span>
                      {label}
                      {extraMins > 0 ? ` (+${extraMins}m)` : ''}
                    </span>
                  </span>
                );
              })}
            </div>
          )}

          <div className="cleaner-client-row">
            <span className="cleaner-inline-meta">
              <User size={15} className="text-sage" aria-hidden="true" />
              <span>
                <strong>Client:</strong> {job.customer_name || 'Client'}
              </span>
            </span>
            {!hideContact && job.customer_phone && (
              <a
                id={`job-phone-${job.id}`}
                href={`tel:${job.customer_phone}`}
                className="cleaner-phone-link tabular-nums"
              >
                <Phone size={14} aria-hidden="true" />
                <span>{job.customer_phone}</span>
              </a>
            )}
          </div>

          <div
            id={`job-instructions-${job.id}`}
            className="cleaning-instructions-box"
          >
            <span className="cleaning-instructions-title">
              <ClipboardList size={14} aria-hidden="true" />
              <span>Cleaning Instructions</span>
            </span>
            <p className="cleaning-instructions-text">
              {job.cleaning_instructions?.trim()
                ? job.cleaning_instructions
                : 'No special instructions provided for this visit.'}
            </p>
          </div>

          <div className="cleaner-job-actions">
            {canAcknowledge && (
              <button
                id={`ack-job-${job.id}`}
                type="button"
                className="btn btn-primary cleaner-touch-btn"
                disabled={isBusy}
                onClick={() => handleAcknowledge(job)}
              >
                <Check size={16} aria-hidden="true" />
                <span>{isBusy ? 'Saving...' : 'Accept / Acknowledge Job'}</span>
              </button>
            )}

            {canGoOnWay && (
              <button
                id={`on-the-way-job-${job.id}`}
                type="button"
                className={`btn ${
                  canAcknowledge ? 'btn-brass' : 'btn-primary'
                } cleaner-touch-btn`}
                disabled={isBusy || !windowStatus.onTheWay.allowed}
                title={
                  windowStatus.onTheWay.allowed
                    ? undefined
                    : windowStatus.onTheWay.reason
                }
                onClick={() => handleAdvanceStatus(job, 'on_the_way')}
              >
                <Truck size={16} aria-hidden="true" />
                <span>{isBusy ? 'Updating...' : 'Mark On the Way'}</span>
              </button>
            )}

            {canStart && (
              <button
                id={`start-cleaning-job-${job.id}`}
                type="button"
                className="btn btn-primary cleaner-touch-btn"
                disabled={isBusy || !windowStatus.inProgress.allowed}
                title={
                  windowStatus.inProgress.allowed
                    ? undefined
                    : windowStatus.inProgress.reason
                }
                onClick={() => handleAdvanceStatus(job, 'in_progress')}
              >
                <Sparkles size={16} aria-hidden="true" />
                <span>{isBusy ? 'Updating...' : 'Start Cleaning'}</span>
              </button>
            )}

            {canComplete && (
              <button
                id={`complete-job-${job.id}`}
                type="button"
                className="btn btn-primary cleaner-touch-btn"
                disabled={isBusy || !windowStatus.completed.allowed}
                title={
                  windowStatus.completed.allowed
                    ? undefined
                    : windowStatus.completed.reason
                }
                onClick={() => handleAdvanceStatus(job, 'completed')}
              >
                <CheckCircle2 size={16} aria-hidden="true" />
                <span>{isBusy ? 'Completing...' : 'Mark Completed'}</span>
              </button>
            )}

            {canReport && (
              <button
                id={`open-report-modal-${job.id}`}
                type="button"
                className="btn btn-secondary cleaner-touch-btn"
                disabled={isBusy}
                onClick={() => openReportModal(job)}
              >
                <Camera size={16} aria-hidden="true" />
                <span>Report Issue / Upload Photo</span>
              </button>
            )}
          </div>

          {activeWindowHint && (
            <p
              id={`job-window-hint-${job.id}`}
              className="text-muted"
              style={{ fontSize: '0.78rem', margin: 0 }}
            >
              {activeWindowHint}
            </p>
          )}

          {reports.length > 0 && (
            <div
              id={`job-reports-${job.id}`}
              className="cleaner-reports-section"
            >
              <span className="cleaner-reports-heading">
                Submitted Reports &amp; Photos ({reports.length})
              </span>
              {reports.map((report) => (
                <div key={report.id} className="cleaner-report-item">
                  <div className="cleaner-report-content">
                    <div className="cluster" style={{ gap: '0.4rem' }}>
                      <StatusBadge status={report.report_type} />
                      {report.report_type === 'issue' && (
                        <StatusBadge status={report.severity} />
                      )}
                      <StatusBadge status={report.status} />
                    </div>
                    <div className="cleaner-report-title">{report.title}</div>
                    {report.notes && (
                      <div className="cleaner-report-notes">{report.notes}</div>
                    )}
                    <div
                      className="text-muted"
                      style={{ fontSize: '0.75rem' }}
                    >
                      {formatDateTime(report.created_at)}
                    </div>
                  </div>

                  {report.photo_url && (
                    <button
                      type="button"
                      className="cleaner-report-thumb-btn"
                      aria-label={`View photo for ${report.title}`}
                      onClick={() =>
                        setLightboxPhoto({
                          url: report.photo_url,
                          title: report.title
                        })
                      }
                    >
                      <img
                        src={resolveAssetUrl(report.photo_url)}
                        alt={report.title}
                        className="cleaner-report-thumb"
                      />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </article>
    );
  }

  if (loading) {
    return (
      <div className="page-shell">
        <div className="container">
          <div className="loading-center" role="status" aria-live="polite">
            <div className="spinner" />
            <span>Loading your London cleaning schedule...</span>
          </div>
        </div>
      </div>
    );
  }

  const currentTabJobs =
    activeTab === 'active'
      ? activeJobs
      : activeTab === 'upcoming'
        ? upcomingJobs
        : historyJobs;

  return (
    <div className="page-shell">
      <div className="container cleaner-portal">
        {/* Top Cleaner Profile Header (Own Profile Only) */}
        <section
          className="cleaner-profile-hero"
          aria-label="Cleaner profile summary"
        >
          <div>
            <div className="cleaner-profile-eyebrow">
              Thames &amp; Mayfair · Staff Portal
            </div>
            <div className="cleaner-profile-title-row">
              <h1 id="cleaner-profile-name">{displayedProfile.full_name}</h1>
              {displayedProfile.employee_code && (
                <span id="cleaner-employee-code" className="cleaner-code-pill">
                  {displayedProfile.employee_code}
                </span>
              )}
              <StatusBadge status={displayedProfile.employment_status} />
            </div>

            {displayedProfile.bio && (
              <p className="cleaner-profile-bio">{displayedProfile.bio}</p>
            )}

            {Array.isArray(displayedProfile.skills) &&
              displayedProfile.skills.length > 0 && (
                <div
                  className="cleaner-skills-row"
                  aria-label="Specialties and skills"
                >
                  {displayedProfile.skills.map((skill) => (
                    <span key={skill} className="cleaner-skill-chip">
                      {skill}
                    </span>
                  ))}
                </div>
              )}
          </div>

          <div className="cleaner-profile-stats-panel">
            <div className="cleaner-metrics-pair">
              <div className="cleaner-metric-box">
                <span className="cleaner-metric-label">Client Rating</span>
                <span
                  id="cleaner-rating"
                  className="cleaner-metric-value tabular-nums"
                >
                  <Star
                    size={18}
                    fill="#e2c896"
                    color="#e2c896"
                    aria-hidden="true"
                  />
                  <span>
                    {Number(displayedProfile.rating_avg || 0).toFixed(2)}
                  </span>
                </span>
              </div>
              <div className="cleaner-metric-box">
                <span className="cleaner-metric-label">Completed Cleans</span>
                <span
                  id="cleaner-completed-count"
                  className="cleaner-metric-value tabular-nums"
                >
                  {displayedProfile.completed_jobs_count ?? historyJobs.length}
                </span>
              </div>
            </div>

            <div className="cleaner-zones-block">
              <span className="cleaner-metric-label">
                London Postcode Zones Covered
              </span>
              <div
                id="cleaner-coverage-zones"
                className="cleaner-zones-list"
              >
                {Array.isArray(displayedProfile.coverage_postcodes) &&
                displayedProfile.coverage_postcodes.length > 0 ? (
                  displayedProfile.coverage_postcodes.map((zone) => (
                    <span key={zone} className="cleaner-zone-pill">
                      <MapPin size={12} aria-hidden="true" />
                      <span>{zone}</span>
                    </span>
                  ))
                ) : (
                  <span style={{ fontSize: '0.84rem', opacity: 0.8 }}>
                    All Greater London zones
                  </span>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* Operational KPI Strip */}
        <section
          className="kpi-grid cleaner-kpi-strip"
          aria-label="Operational job counts"
        >
          <div className="kpi-card">
            <span className="kpi-label">Today &amp; Active</span>
            <span className="kpi-value">{activeJobs.length}</span>
            <span className="kpi-meta">Assigned or live today</span>
          </div>
          <div
            className={`kpi-card ${
              needsAckCount > 0 ? 'cleaner-kpi-highlight' : ''
            }`}
          >
            <span className="kpi-label">Needs Acknowledgement</span>
            <span className="kpi-value">{needsAckCount}</span>
            <span className="kpi-meta">
              {needsAckCount > 0
                ? 'Please confirm receipt'
                : 'All active jobs confirmed'}
            </span>
          </div>
          <div className="kpi-card">
            <span className="kpi-label">Upcoming Future</span>
            <span className="kpi-value">{upcomingJobs.length}</span>
            <span className="kpi-meta">Scheduled beyond today</span>
          </div>
          <div className="kpi-card">
            <span className="kpi-label">History Logged</span>
            <span className="kpi-value">{historyJobs.length}</span>
            <span className="kpi-meta">Completed visits on file</span>
          </div>
        </section>

        {banner && (
          <div
            role={banner.type === 'error' ? 'alert' : 'status'}
            className={`alert ${
              banner.type === 'error' ? 'alert-error' : 'alert-success'
            } cluster-between`}
          >
            <span>{banner.text}</span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              aria-label="Dismiss notification"
              onClick={() => setBanner(null)}
            >
              <X size={15} />
            </button>
          </div>
        )}

        {/* Navigation Tabs */}
        <div className="cleaner-tabs-row">
          <div
            className="tabs"
            role="tablist"
            aria-label="Cleaner portal sections"
          >
            <button
              id="cleaner-tab-active"
              type="button"
              role="tab"
              aria-selected={activeTab === 'active'}
              className={`tab ${activeTab === 'active' ? 'active' : ''}`}
              onClick={() => setActiveTab('active')}
            >
              <span>Today &amp; Active</span>
              <span className="cleaner-tab-count tabular-nums">
                {activeJobs.length}
              </span>
            </button>

            <button
              id="cleaner-tab-upcoming"
              type="button"
              role="tab"
              aria-selected={activeTab === 'upcoming'}
              className={`tab ${activeTab === 'upcoming' ? 'active' : ''}`}
              onClick={() => setActiveTab('upcoming')}
            >
              <span>Upcoming</span>
              <span className="cleaner-tab-count tabular-nums">
                {upcomingJobs.length}
              </span>
            </button>

            <button
              id="cleaner-tab-history"
              type="button"
              role="tab"
              aria-selected={activeTab === 'history'}
              className={`tab ${activeTab === 'history' ? 'active' : ''}`}
              onClick={() => setActiveTab('history')}
            >
              <span>Job History</span>
              <span className="cleaner-tab-count tabular-nums">
                {historyJobs.length}
              </span>
            </button>

            <button
              id="cleaner-tab-schedule"
              type="button"
              role="tab"
              aria-selected={activeTab === 'schedule'}
              className={`tab ${activeTab === 'schedule' ? 'active' : ''}`}
              onClick={() => setActiveTab('schedule')}
            >
              <Calendar size={15} aria-hidden="true" />
              <span>My Schedule</span>
            </button>
          </div>

          <button
            id="cleaner-refresh-btn"
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={refreshing}
            onClick={() => loadPortalData({ silent: true })}
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span>{refreshing ? 'Refreshing...' : 'Refresh'}</span>
          </button>
        </div>

        {/* Job List Tabs */}
        {activeTab !== 'schedule' ? (
          currentTabJobs.length > 0 ? (
            <section
              className="cleaner-jobs-grid"
              aria-label="Assigned cleaning jobs"
            >
              {currentTabJobs.map(renderJobCard)}
            </section>
          ) : (
            <div className="empty-state stack-sm">
              <h3>
                {activeTab === 'active'
                  ? 'No active jobs right now'
                  : activeTab === 'upcoming'
                    ? 'No upcoming jobs scheduled'
                    : 'No completed jobs yet'}
              </h3>
              <p>
                {activeTab === 'active'
                  ? 'New dispatches from Mayfair Operations will appear here immediately.'
                  : activeTab === 'upcoming'
                    ? 'Check My Schedule to make sure your weekly availability is up to date.'
                    : 'Completed appointments and uploaded completion photos will appear here.'}
              </p>
            </div>
          )
        ) : (
          /* My Schedule Tab */
          <section
            className="cleaner-schedule-grid"
            aria-label="Weekly schedule and date overrides"
          >
            <div className="card">
              <div className="card-header">
                <div>
                  <h3>Weekly Working Hours (Monday – Saturday)</h3>
                  <p className="text-sage" style={{ fontSize: '0.84rem' }}>
                    Toggle the days you are available for London dispatches.
                  </p>
                </div>
              </div>

              <form onSubmit={handleSaveWeeklySchedule}>
                <div className="card-body stack-md">
                  <div className="cleaner-weekly-list">
                    {WORK_DAYS.map(({ day, label }) => {
                      const entry = weeklyDraft[day] || {
                        day_of_week: day,
                        is_available: false,
                        start_time: '08:00',
                        end_time: '18:00'
                      };

                      return (
                        <div
                          key={day}
                          className={`cleaner-weekly-row ${
                            entry.is_available ? '' : 'off'
                          }`}
                        >
                          <label
                            className="cleaner-day-toggle"
                            htmlFor={`weekly-day-${day}-toggle`}
                          >
                            <input
                              id={`weekly-day-${day}-toggle`}
                              type="checkbox"
                              checked={entry.is_available}
                              onChange={(e) =>
                                handleWeeklyDayChange(
                                  day,
                                  'is_available',
                                  e.target.checked
                                )
                              }
                            />
                            <span>{label}</span>
                          </label>

                          <div className="cleaner-time-pair">
                            <div className="field">
                              <label
                                className="label"
                                htmlFor={`weekly-day-${day}-start`}
                                style={{ fontSize: '0.74rem' }}
                              >
                                Start
                              </label>
                              <input
                                id={`weekly-day-${day}-start`}
                                type="time"
                                className="input"
                                value={entry.start_time}
                                disabled={!entry.is_available}
                                onChange={(e) =>
                                  handleWeeklyDayChange(
                                    day,
                                    'start_time',
                                    e.target.value
                                  )
                                }
                                required
                              />
                            </div>
                            <div className="field">
                              <label
                                className="label"
                                htmlFor={`weekly-day-${day}-end`}
                                style={{ fontSize: '0.74rem' }}
                              >
                                End
                              </label>
                              <input
                                id={`weekly-day-${day}-end`}
                                type="time"
                                className="input"
                                value={entry.end_time}
                                disabled={!entry.is_available}
                                onChange={(e) =>
                                  handleWeeklyDayChange(
                                    day,
                                    'end_time',
                                    e.target.value
                                  )
                                }
                                required
                              />
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="card-footer cluster-between">
                  <span className="text-sage" style={{ fontSize: '0.82rem' }}>
                    Changes apply immediately to future dispatch checks.
                  </span>
                  <button
                    id="save-weekly-schedule-btn"
                    type="submit"
                    className="btn btn-primary"
                    disabled={savingSchedule}
                  >
                    <Check size={16} aria-hidden="true" />
                    <span>
                      {savingSchedule ? 'Saving...' : 'Save Weekly Hours'}
                    </span>
                  </button>
                </div>
              </form>
            </div>

            <div className="stack-md">
              <div className="card">
                <div className="card-header">
                  <div>
                    <h3>Add Date Override</h3>
                    <p className="text-sage" style={{ fontSize: '0.84rem' }}>
                      Block time off or add an extra shift on a specific date.
                    </p>
                  </div>
                </div>

                <form id="override-form" onSubmit={handleAddOverride}>
                  <div className="card-body stack-md">
                    <div className="form-grid">
                      <div className="field">
                        <label className="label" htmlFor="override-date">
                          Date
                        </label>
                        <input
                          id="override-date"
                          type="date"
                          className="input"
                          value={overrideDate}
                          onChange={(e) => setOverrideDate(e.target.value)}
                          required
                        />
                      </div>

                      <div className="field">
                        <label className="label" htmlFor="override-available">
                          Override Type
                        </label>
                        <select
                          id="override-available"
                          className="select"
                          value={overrideAvailable}
                          onChange={(e) => setOverrideAvailable(e.target.value)}
                        >
                          <option value="0">Unavailable / Time Off</option>
                          <option value="1">Available / Extra Shift</option>
                        </select>
                      </div>
                    </div>

                    <div className="form-grid">
                      <div className="field">
                        <label className="label" htmlFor="override-start">
                          From
                        </label>
                        <input
                          id="override-start"
                          type="time"
                          className="input"
                          value={overrideStart}
                          onChange={(e) => setOverrideStart(e.target.value)}
                          required
                        />
                      </div>

                      <div className="field">
                        <label className="label" htmlFor="override-end">
                          To
                        </label>
                        <input
                          id="override-end"
                          type="time"
                          className="input"
                          value={overrideEnd}
                          onChange={(e) => setOverrideEnd(e.target.value)}
                          required
                        />
                      </div>
                    </div>

                    <div className="field">
                      <label className="label" htmlFor="override-notes">
                        Reason / Notes (Optional)
                      </label>
                      <input
                        id="override-notes"
                        type="text"
                        className="input"
                        placeholder="e.g. Afternoon appointment or extra Kensington cover"
                        value={overrideNotes}
                        onChange={(e) => setOverrideNotes(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="card-footer cluster" style={{ justifyContent: 'flex-end' }}>
                    <button
                      id="add-override-btn"
                      type="submit"
                      className="btn btn-brass"
                      disabled={savingSchedule}
                    >
                      <Plus size={16} aria-hidden="true" />
                      <span>Add Date Override</span>
                    </button>
                  </div>
                </form>
              </div>

              <div className="card">
                <div className="card-header">
                  <h3>Active Date Overrides ({dateOverrides.length})</h3>
                </div>
                <div className="card-body stack-sm" id="override-list">
                  {dateOverrides.length === 0 ? (
                    <p className="text-sage" style={{ fontSize: '0.88rem' }}>
                      No date overrides configured. Your standard weekly working
                      hours apply.
                    </p>
                  ) : (
                    dateOverrides.map((slot) => (
                      <div key={slot.id} className="cleaner-override-item">
                        <div className="stack-xs" style={{ minWidth: 0 }}>
                          <div className="cluster" style={{ gap: '0.45rem' }}>
                            <strong className="tabular-nums">
                              {formatDate(slot.specific_date)}
                            </strong>
                            <StatusBadge
                              status={slot.is_available ? 'available' : 'off_duty'}
                              label={
                                slot.is_available ? 'Extra Shift' : 'Time Off'
                              }
                            />
                          </div>
                          <span className="text-sage tabular-nums" style={{ fontSize: '0.83rem' }}>
                            {slot.start_time} – {slot.end_time}
                            {slot.notes ? ` · ${slot.notes}` : ''}
                          </span>
                        </div>

                        <button
                          id={`delete-override-${slot.id}`}
                          type="button"
                          className="btn btn-danger-outline btn-sm"
                          disabled={savingSchedule}
                          aria-label={`Remove override for ${slot.specific_date}`}
                          onClick={() => handleDeleteOverride(slot.id)}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                          <span>Remove</span>
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </section>
        )}
      </div>

      {/* Report Issue / Upload Completion Photo Modal */}
      {reportModalJob && (
        <div
          id="cleaner-report-modal"
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="report-modal-title"
        >
          <div className="modal-panel">
            <div className="modal-header">
              <div>
                <span
                  className="text-brass"
                  style={{
                    fontSize: '0.75rem',
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    letterSpacing: '0.08em'
                  }}
                >
                  {reportModalJob.reference_code} · {reportModalJob.postcode}
                </span>
                <h2 id="report-modal-title" style={{ fontSize: '1.25rem' }}>
                  Submit Job Report &amp; Photo
                </h2>
              </div>
              <button
                id="close-report-modal-btn"
                type="button"
                className="btn btn-ghost btn-sm"
                aria-label="Close report modal"
                onClick={closeReportModal}
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSubmitReport}>
              <div className="modal-body stack-md">
                {reportError && (
                  <div className="alert alert-error" role="alert">
                    <AlertTriangle size={17} style={{ flexShrink: 0, marginTop: 2 }} />
                    <span>{reportError}</span>
                  </div>
                )}

                <div className="field">
                  <span className="label">Report Category</span>
                  <div className="cleaner-report-type-toggle">
                    <button
                      id="report-type-completion"
                      type="button"
                      disabled={!canSubmitCompletionReport(reportModalJob)}
                      title={
                        canSubmitCompletionReport(reportModalJob)
                          ? 'Submit completion photo and notes'
                          : 'Available once cleaning is in progress or completed'
                      }
                      className={`cleaner-type-option ${
                        reportType === 'completion' ? 'active' : ''
                      }`}
                      onClick={() => {
                        if (!canSubmitCompletionReport(reportModalJob)) return;
                        setReportType('completion');
                        setReportSeverity('low');
                      }}
                    >
                      <Camera size={16} aria-hidden="true" />
                      <span>Completion Photo &amp; Notes</span>
                    </button>

                    <button
                      id="report-type-issue"
                      type="button"
                      className={`cleaner-type-option ${
                        reportType === 'issue' ? 'active' : ''
                      }`}
                      onClick={() => {
                        setReportType('issue');
                        if (reportSeverity === 'low') {
                          setReportSeverity('medium');
                        }
                      }}
                    >
                      <AlertTriangle size={16} aria-hidden="true" />
                      <span>Report Property Issue</span>
                    </button>
                  </div>
                  {!canSubmitCompletionReport(reportModalJob) && (
                    <span className="text-muted" style={{ fontSize: '0.78rem' }}>
                      Completion reports are available once cleaning is in
                      progress or completed. Issue reporting remains open for
                      active assigned jobs.
                    </span>
                  )}
                </div>

                <div className="form-grid">
                  <div className="field">
                    <label className="label" htmlFor="report-severity">
                      Severity
                    </label>
                    <select
                      id="report-severity"
                      className="select"
                      value={reportSeverity}
                      onChange={(e) => setReportSeverity(e.target.value)}
                    >
                      <option value="low">Low (Routine / Info)</option>
                      <option value="medium">Medium (Needs Attention)</option>
                      <option value="high">High (Urgent Follow-Up)</option>
                    </select>
                  </div>

                  <div className="field">
                    <label className="label" htmlFor="report-title">
                      Summary Title
                    </label>
                    <input
                      id="report-title"
                      type="text"
                      className="input"
                      placeholder={
                        reportType === 'issue'
                          ? 'e.g. Tap drip in guest bathroom'
                          : 'e.g. Kitchen & living room spotless'
                      }
                      value={reportTitle}
                      onChange={(e) => setReportTitle(e.target.value)}
                      required
                    />
                  </div>
                </div>

                <div className="field">
                  <label className="label" htmlFor="report-notes">
                    Notes for Operations Manager
                  </label>
                  <textarea
                    id="report-notes"
                    className="textarea"
                    placeholder={
                      reportType === 'issue'
                        ? 'Describe location, condition noticed, and any action taken...'
                        : 'Add completion checklist notes, key return confirmation, etc...'
                    }
                    value={reportNotes}
                    onChange={(e) => setReportNotes(e.target.value)}
                  />
                </div>

                <div className="field">
                  <label className="label" htmlFor="report-photo-input">
                    Photo Evidence (PNG, JPEG, or WEBP · max 5MB)
                  </label>
                  <div className="cleaner-upload-dropzone">
                    <div className="cluster-between">
                      <span className="cluster text-sage" style={{ fontSize: '0.84rem' }}>
                        <Upload size={15} aria-hidden="true" />
                        <span>
                          {photoFile
                            ? `${photoFile.name} (${Math.round(
                                photoFile.size / 1024
                              )} KB)`
                            : 'Attach before/after or issue photo'}
                        </span>
                      </span>

                      <input
                        id="report-photo-input"
                        type="file"
                        className="cleaner-file-input"
                        accept="image/png,image/jpeg,image/webp"
                        onChange={handlePhotoSelect}
                      />
                    </div>

                    {photoPreviewUrl && (
                      <div className="cleaner-upload-preview-wrap">
                        <img
                          id="report-photo-preview"
                          src={photoPreviewUrl}
                          alt="Selected upload preview"
                          className="cleaner-upload-preview-img"
                        />
                        <button
                          id="clear-report-photo-btn"
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => {
                            setPhotoFile(null);
                            setPhotoPreviewUrl((prev) => {
                              if (prev) URL.revokeObjectURL(prev);
                              return '';
                            });
                          }}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                          <span>Remove photo</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={closeReportModal}
                  disabled={submittingReport}
                >
                  Cancel
                </button>
                <button
                  id="submit-report-btn"
                  type="submit"
                  className="btn btn-primary"
                  disabled={submittingReport}
                >
                  <FileText size={16} aria-hidden="true" />
                  <span>
                    {submittingReport ? 'Uploading...' : 'Submit Report'}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Photo Lightbox Modal */}
      {lightboxPhoto && (
        <div
          id="cleaner-photo-lightbox"
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={lightboxPhoto.title}
          onClick={() => setLightboxPhoto(null)}
        >
          <div
            className="modal-panel"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h3 style={{ fontSize: '1.05rem' }}>{lightboxPhoto.title}</h3>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-label="Close photo preview"
                onClick={() => setLightboxPhoto(null)}
              >
                <X size={18} />
              </button>
            </div>
            <div className="modal-body">
              <img
                src={resolveAssetUrl(lightboxPhoto.url)}
                alt={lightboxPhoto.title}
                className="cleaner-lightbox-img"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
