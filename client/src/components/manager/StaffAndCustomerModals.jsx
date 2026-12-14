import { useEffect, useRef, useState } from 'react';
import { Check, Copy, KeyRound, X } from 'lucide-react';
import { api, formatDate } from '../../api/client.js';
import { useModalA11y } from '../../hooks/useModalA11y.js';
import { WEEKLY_DAYS } from '../../utils/formatters.js';
import StatusBadge from '../StatusBadge.jsx';

const INITIAL_CLEANER_FORM = {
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
};

const INITIAL_CUSTOMER_FORM = {
  full_name: '',
  email: '',
  phone: '',
  default_address: '',
  default_postcode: '',
  password: ''
};

function penceToInputGbp(pence) {
  return (Number(pence || 0) / 100).toFixed(2);
}

function inputGbpToPence(val) {
  const parsed = Number(val);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.round(parsed * 100);
}

function AddCleanerModal({
  isOpen,
  onClose,
  showToast,
  onIssuedTempCredential,
  onCleanerChanged
}) {
  const panelRef = useRef(null);
  const [newCleanerForm, setNewCleanerForm] = useState(INITIAL_CLEANER_FORM);
  const [savingCleaner, setSavingCleaner] = useState(false);

  useModalA11y(isOpen, onClose, panelRef);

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
        onIssuedTempCredential({
          email: res.cleaner.email,
          fullName: res.cleaner.full_name,
          role: 'Cleaner',
          temporaryPassword: res.temporaryPassword
        });
      }
      onClose();
      setNewCleanerForm(INITIAL_CLEANER_FORM);
      await onCleanerChanged();
    } catch (err) {
      showToast('error', err.message || 'Unable to create cleaner.');
    } finally {
      setSavingCleaner(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-cleaner-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-panel" ref={panelRef}>
        <div className="modal-header">
          <h2 id="add-cleaner-title">Add New Cleaner</h2>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="Close add cleaner modal"
            onClick={onClose}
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
              onClick={onClose}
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
  );
}

function EditCleanerModal({
  editCleanerTarget,
  onClose,
  showToast,
  onCleanerChanged
}) {
  const panelRef = useRef(null);
  const [editCleanerForm, setEditCleanerForm] = useState(null);
  const [savingCleaner, setSavingCleaner] = useState(false);

  useEffect(() => {
    if (!editCleanerTarget) {
      setEditCleanerForm(null);
      return;
    }
    setEditCleanerForm({
      full_name: editCleanerTarget.full_name || '',
      email: editCleanerTarget.email || '',
      phone: editCleanerTarget.phone || '',
      default_address: editCleanerTarget.default_address || '',
      default_postcode: editCleanerTarget.default_postcode || '',
      employee_code: editCleanerTarget.employee_code || '',
      hourly_rate_gbp: penceToInputGbp(editCleanerTarget.hourly_rate_pence),
      employment_status: editCleanerTarget.employment_status || 'available',
      coverage_postcodes: (editCleanerTarget.coverage_postcodes || []).join(', '),
      skills: (editCleanerTarget.skills || []).join(', '),
      bio: editCleanerTarget.bio || '',
      password: '',
      is_active: Boolean(editCleanerTarget.is_active)
    });
  }, [editCleanerTarget]);

  const isOpen = Boolean(editCleanerTarget && editCleanerForm);
  useModalA11y(isOpen, onClose, panelRef);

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
      onClose();
      await onCleanerChanged();
    } catch (err) {
      showToast('error', err.message || 'Unable to update cleaner.');
    } finally {
      setSavingCleaner(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-cleaner-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-panel" ref={panelRef}>
        <div className="modal-header">
          <h2 id="edit-cleaner-title">
            Edit Cleaner · {editCleanerTarget.full_name}
          </h2>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="Close edit cleaner modal"
            onClick={onClose}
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
              onClick={onClose}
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
  );
}

function ScheduleCleanerModal({
  scheduleCleanerTarget,
  todayIso,
  onClose,
  showToast,
  onScheduleChanged
}) {
  const panelRef = useRef(null);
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

  useEffect(() => {
    if (!scheduleCleanerTarget) return;
    const existingSlots = scheduleCleanerTarget.availability || [];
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
      WEEKLY_DAYS.map((wd) => {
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
    setNewOverride({
      specific_date: todayIso,
      start_time: '08:00',
      end_time: '18:00',
      is_available: false,
      notes: ''
    });
  }, [scheduleCleanerTarget, todayIso]);

  const isOpen = Boolean(scheduleCleanerTarget);
  useModalA11y(isOpen, onClose, panelRef);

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
      onClose();
      await onScheduleChanged();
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
      await onScheduleChanged();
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
      await onScheduleChanged();
    } catch (err) {
      showToast('error', err.message || 'Unable to remove date override.');
    } finally {
      setSavingCleaner(false);
    }
  };

  const updateRowByDay = (dayOfWeek, patch) => {
    setScheduleRows((prev) => {
      const idx = prev.findIndex((r) => Number(r.day_of_week) === dayOfWeek);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], ...patch };
        return next;
      }
      const weekday = WEEKLY_DAYS.find((w) => w.day === dayOfWeek);
      return [
        ...prev,
        {
          day_of_week: dayOfWeek,
          label: weekday?.label || '',
          enabled: false,
          start_time: '08:00',
          end_time: '18:00',
          notes: 'Standard London shift',
          ...patch
        }
      ];
    });
  };

  if (!isOpen) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="schedule-cleaner-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-panel mgr-modal-lg" ref={panelRef}>
        <div className="modal-header">
          <h2 id="schedule-cleaner-title">
            Working Schedule · {scheduleCleanerTarget.full_name}
          </h2>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="Close schedule modal"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>
        <div className="modal-body stack-md">
          <form onSubmit={handleSaveWeeklySchedule} className="stack-sm">
            <h3>Recurring Weekly Shifts</h3>
            {WEEKLY_DAYS.map((wd) => {
              const row = scheduleRows.find(
                (r) => Number(r.day_of_week) === wd.day
              ) || {
                day_of_week: wd.day,
                label: wd.label,
                enabled: false,
                start_time: '08:00',
                end_time: '18:00'
              };
              return (
                <div key={wd.day} className="mgr-schedule-row">
                  <label className="cluster" style={{ fontWeight: 600 }}>
                    <input
                      type="checkbox"
                      checked={row.enabled}
                      onChange={(e) =>
                        updateRowByDay(wd.day, { enabled: e.target.checked })
                      }
                    />
                    <span>{wd.label}</span>
                  </label>
                  <input
                    type="time"
                    className="input"
                    disabled={!row.enabled}
                    value={row.start_time}
                    onChange={(e) =>
                      updateRowByDay(wd.day, { start_time: e.target.value })
                    }
                  />
                  <input
                    type="time"
                    className="input"
                    disabled={!row.enabled}
                    value={row.end_time}
                    onChange={(e) =>
                      updateRowByDay(wd.day, { end_time: e.target.value })
                    }
                  />
                  <span className="text-muted" style={{ fontSize: '0.78rem' }}>
                    {row.enabled ? 'Working' : 'Off'}
                  </span>
                </div>
              );
            })}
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
  );
}

function AddCustomerModal({
  isOpen,
  onClose,
  showToast,
  onIssuedTempCredential,
  onCustomerChanged
}) {
  const panelRef = useRef(null);
  const [newCustomerForm, setNewCustomerForm] = useState(INITIAL_CUSTOMER_FORM);
  const [savingCustomer, setSavingCustomer] = useState(false);

  useModalA11y(isOpen, onClose, panelRef);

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
        onIssuedTempCredential({
          email: res.customer.email,
          fullName: res.customer.full_name,
          role: 'Customer',
          temporaryPassword: res.temporaryPassword
        });
      }
      onClose();
      setNewCustomerForm(INITIAL_CUSTOMER_FORM);
      await onCustomerChanged();
    } catch (err) {
      showToast('error', err.message || 'Unable to create customer.');
    } finally {
      setSavingCustomer(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-customer-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-panel" ref={panelRef}>
        <div className="modal-header">
          <h2 id="add-customer-title">Add New Customer</h2>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="Close add customer modal"
            onClick={onClose}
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
              onClick={onClose}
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
  );
}

function EditCustomerModal({
  editCustomerTarget,
  onClose,
  showToast,
  onCustomerChanged
}) {
  const panelRef = useRef(null);
  const [editCustomerForm, setEditCustomerForm] = useState(null);
  const [savingCustomer, setSavingCustomer] = useState(false);

  useEffect(() => {
    if (!editCustomerTarget) {
      setEditCustomerForm(null);
      return;
    }
    setEditCustomerForm({
      full_name: editCustomerTarget.full_name || '',
      email: editCustomerTarget.email || '',
      phone: editCustomerTarget.phone || '',
      default_address: editCustomerTarget.default_address || '',
      default_postcode: editCustomerTarget.default_postcode || '',
      password: '',
      is_active: Boolean(editCustomerTarget.is_active)
    });
  }, [editCustomerTarget]);

  const isOpen = Boolean(editCustomerTarget && editCustomerForm);
  useModalA11y(isOpen, onClose, panelRef);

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
      onClose();
      await onCustomerChanged();
    } catch (err) {
      showToast('error', err.message || 'Unable to update customer.');
    } finally {
      setSavingCustomer(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-customer-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-panel" ref={panelRef}>
        <div className="modal-header">
          <h2 id="edit-customer-title">
            Edit Customer · {editCustomerTarget.full_name}
          </h2>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="Close edit customer modal"
            onClick={onClose}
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
              onClick={onClose}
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
  );
}

function TempCredentialModal({
  issuedTempCredential,
  dismissTempCredential
}) {
  const isOpen = Boolean(issuedTempCredential);
  const panelRef = useRef(null);
  const [copiedTempPassword, setCopiedTempPassword] = useState(false);

  useEffect(() => {
    setCopiedTempPassword(false);
  }, [issuedTempCredential]);

  useModalA11y(isOpen, dismissTempCredential, panelRef);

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

  if (!isOpen) return null;

  return (
    <div
      id="temp-credential-dialog"
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="temp-credential-title"
    >
      <div className="modal-panel" ref={panelRef}>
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
  );
}

export default function StaffAndCustomerModals({
  todayIso,
  showToast,
  addCleanerOpen,
  setAddCleanerOpen,
  editCleanerTarget,
  setEditCleanerTarget,
  scheduleCleanerTarget,
  setScheduleCleanerTarget,
  onCleanerChanged,
  onScheduleChanged,
  addCustomerOpen,
  setAddCustomerOpen,
  editCustomerTarget,
  setEditCustomerTarget,
  onCustomerChanged,
  issuedTempCredential,
  setIssuedTempCredential
}) {
  return (
    <>
      <AddCleanerModal
        isOpen={addCleanerOpen}
        onClose={() => setAddCleanerOpen(false)}
        showToast={showToast}
        onIssuedTempCredential={setIssuedTempCredential}
        onCleanerChanged={onCleanerChanged}
      />
      <EditCleanerModal
        editCleanerTarget={editCleanerTarget}
        onClose={() => setEditCleanerTarget(null)}
        showToast={showToast}
        onCleanerChanged={onCleanerChanged}
      />
      <ScheduleCleanerModal
        scheduleCleanerTarget={scheduleCleanerTarget}
        todayIso={todayIso}
        onClose={() => setScheduleCleanerTarget(null)}
        showToast={showToast}
        onScheduleChanged={onScheduleChanged}
      />
      <AddCustomerModal
        isOpen={addCustomerOpen}
        onClose={() => setAddCustomerOpen(false)}
        showToast={showToast}
        onIssuedTempCredential={setIssuedTempCredential}
        onCustomerChanged={onCustomerChanged}
      />
      <EditCustomerModal
        editCustomerTarget={editCustomerTarget}
        onClose={() => setEditCustomerTarget(null)}
        showToast={showToast}
        onCustomerChanged={onCustomerChanged}
      />
      <TempCredentialModal
        issuedTempCredential={issuedTempCredential}
        dismissTempCredential={() => setIssuedTempCredential(null)}
      />
    </>
  );
}
