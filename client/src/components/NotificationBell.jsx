import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  Calendar,
  CheckCheck,
  Clock,
  Sparkles,
  X
} from 'lucide-react';
import { api, formatDateTime } from '../api/client.js';
import { useAuth } from '../context/AuthContext.jsx';

const POLL_INTERVAL_MS = 15000;

function getTypeTone(type) {
  switch (type) {
    case 'job_report':
    case 'issue_reported':
    case 'booking_cancelled':
    case 'job_reassigned_away':
      return 'alert';
    case 'appointment_reminder':
    case 'booking_rescheduled':
      return 'schedule';
    case 'booking_confirmed':
    case 'job_completed':
    case 'cleaner_assigned':
    case 'refund_processed':
      return 'success';
    default:
      return 'neutral';
  }
}

function NotificationTypeIcon({ type }) {
  const tone = getTypeTone(type);
  if (tone === 'alert') {
    return <AlertTriangle size={15} aria-hidden="true" />;
  }
  if (tone === 'schedule') {
    return <Calendar size={15} aria-hidden="true" />;
  }
  if (tone === 'success') {
    return <Sparkles size={15} aria-hidden="true" />;
  }
  return <Bell size={15} aria-hidden="true" />;
}

export default function NotificationBell() {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);
  const [error, setError] = useState('');

  const containerRef = useRef(null);
  const bellButtonRef = useRef(null);
  const mountedRef = useRef(true);
  const userRef = useRef(user);
  userRef.current = user;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchNotifications = useCallback(
    async ({ silent = false } = {}) => {
      if (!user || !userRef.current) return;
      if (!silent) setLoading(true);
      try {
        const data = await api.get('/api/notifications', { limit: 30 });
        if (!mountedRef.current || !userRef.current) return;
        setNotifications(Array.isArray(data?.notifications) ? data.notifications : []);
        setUnreadCount(Number(data?.unreadCount || 0));
        setError('');
      } catch (err) {
        if (!mountedRef.current || !userRef.current) return;
        if (err?.status === 401) {
          setOpen(false);
          setNotifications([]);
          setUnreadCount(0);
          setError('');
          return;
        }
        if (!silent) {
          setError(err.message || 'Could not load notifications.');
        }
      } finally {
        if (mountedRef.current && !silent) {
          setLoading(false);
        }
      }
    },
    [user]
  );

  // Initial load + visibility-aware 15s polling while authenticated
  useEffect(() => {
    if (!user) {
      setOpen(false);
      setNotifications([]);
      setUnreadCount(0);
      setError('');
      return undefined;
    }

    let active = true;
    let timer = null;

    function stopPolling() {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    }

    function startPolling() {
      stopPolling();
      if (!active || !userRef.current || document.hidden) return;
      timer = setInterval(() => {
        if (active && userRef.current && !document.hidden) {
          fetchNotifications({ silent: true });
        }
      }, POLL_INTERVAL_MS);
    }

    function handleVisibilityChange() {
      if (!active || !userRef.current) return;
      if (document.hidden) {
        stopPolling();
      } else {
        fetchNotifications({ silent: true });
        startPolling();
      }
    }

    fetchNotifications({ silent: false });
    if (!document.hidden) {
      startPolling();
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      active = false;
      stopPolling();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [user, fetchNotifications]);

  function handleToggleOpen() {
    const next = !open;
    setOpen(next);
    if (next && user) {
      fetchNotifications({ silent: notifications.length > 0 });
    }
  }

  // Close on outside click or Escape key
  useEffect(() => {
    if (!open) return undefined;

    function handlePointerDown(e) {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpen(false);
      }
    }

    function handleKeyDown(e) {
      if (e.key === 'Escape') {
        setOpen(false);
        bellButtonRef.current?.focus();
      }
    }

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  async function handleMarkRead(item) {
    if (!item || item.is_read) return;
    try {
      const data = await api.patch(`/api/notifications/${item.id}/read`);
      if (!mountedRef.current) return;
      setNotifications((prev) =>
        prev.map((n) => (n.id === item.id ? { ...n, is_read: 1 } : n))
      );
      if (typeof data?.unreadCount === 'number') {
        setUnreadCount(data.unreadCount);
      } else {
        setUnreadCount((prev) => Math.max(0, prev - 1));
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err.message || 'Unable to mark notification as read.');
      }
    }
  }

  async function handleMarkAllRead() {
    if (unreadCount === 0 || markingAll) return;
    setMarkingAll(true);
    try {
      await api.patch('/api/notifications/read-all');
      if (!mountedRef.current) return;
      setNotifications((prev) => prev.map((n) => ({ ...n, is_read: 1 })));
      setUnreadCount(0);
      setError('');
    } catch (err) {
      if (mountedRef.current) {
        setError(err.message || 'Unable to mark all notifications as read.');
      }
    } finally {
      if (mountedRef.current) {
        setMarkingAll(false);
      }
    }
  }

  if (!user) {
    return null;
  }

  const badgeText = unreadCount > 99 ? '99+' : String(unreadCount);

  return (
    <div
      id="notification-bell-wrap"
      className="notification-bell-wrap"
      ref={containerRef}
    >
      <button
        id="notification-bell-btn"
        ref={bellButtonRef}
        type="button"
        className={`notification-bell-btn ${open ? 'is-open' : ''}`}
        aria-label={
          unreadCount > 0
            ? `Notifications (${unreadCount} unread)`
            : 'Notifications'
        }
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls="notification-popover"
        onClick={handleToggleOpen}
      >
        <Bell size={18} aria-hidden="true" />
        {unreadCount > 0 && (
          <span
            id="notification-unread-badge"
            className="notification-badge tabular-nums"
            aria-hidden="true"
          >
            {badgeText}
          </span>
        )}
      </button>

      {open && (
        <div
          id="notification-popover"
          className="notification-popover"
          role="dialog"
          aria-label="Notifications"
        >
          <div className="notification-popover-header">
            <div className="notification-popover-title-group">
              <h3 className="notification-popover-title">Notifications</h3>
              {unreadCount > 0 && (
                <span className="notification-unread-pill tabular-nums">
                  {unreadCount} unread
                </span>
              )}
            </div>

            <div className="notification-popover-actions">
              <button
                id="mark-all-notifications-read-btn"
                type="button"
                className="notification-mark-all-btn"
                onClick={handleMarkAllRead}
                disabled={unreadCount === 0 || markingAll}
              >
                <CheckCheck size={14} aria-hidden="true" />
                <span>{markingAll ? 'Marking...' : 'Mark all read'}</span>
              </button>
              <button
                type="button"
                className="notification-close-btn"
                aria-label="Close notifications"
                onClick={() => setOpen(false)}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
          </div>

          {error && (
            <div className="notification-error" role="alert">
              {error}
            </div>
          )}

          <div className="notification-list" role="list">
            {loading && notifications.length === 0 ? (
              <div className="notification-empty">
                <div className="spinner" aria-hidden="true" />
                <span>Loading alerts...</span>
              </div>
            ) : notifications.length === 0 ? (
              <div className="notification-empty">
                <Bell size={20} className="text-muted" aria-hidden="true" />
                <p>All caught up — no notifications yet.</p>
              </div>
            ) : (
              notifications.map((item) => {
                const isUnread = !item.is_read;
                const tone = getTypeTone(item.type);
                return (
                  <div
                    key={item.id}
                    role="listitem"
                    className={`notification-item-wrap ${isUnread ? 'is-unread' : ''}`}
                  >
                    <button
                      type="button"
                      className={`notification-item ${isUnread ? 'is-unread' : ''}`}
                      onClick={() => handleMarkRead(item)}
                      aria-label={`${isUnread ? 'Unread: ' : ''}${item.title}. ${item.message}`}
                    >
                      <span
                        className={`notification-type-icon tone-${tone}`}
                        aria-hidden="true"
                      >
                        <NotificationTypeIcon type={item.type} />
                      </span>

                      <span className="notification-item-content">
                        <span className="notification-item-top">
                          <span className="notification-item-title">
                            {item.title}
                          </span>
                          {isUnread && (
                            <span
                              className="notification-unread-dot"
                              title="Unread"
                              aria-hidden="true"
                            />
                          )}
                        </span>

                        <span className="notification-item-message">
                          {item.message}
                        </span>

                        <span className="notification-item-meta">
                          {item.reference_code && (
                            <span className="notification-ref-tag tabular-nums">
                              {item.reference_code}
                            </span>
                          )}
                          <span className="notification-timestamp">
                            <Clock size={11} aria-hidden="true" />
                            <span>{formatDateTime(item.created_at)}</span>
                          </span>
                        </span>
                      </span>
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
