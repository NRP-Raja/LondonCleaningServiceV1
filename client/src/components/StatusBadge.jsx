const STATUS_LABELS = {
  pending: 'Pending',
  confirmed: 'Confirmed',
  assigned: 'Assigned',
  on_the_way: 'On the Way',
  in_progress: 'In Progress',
  completed: 'Completed',
  cancelled: 'Cancelled',
  rescheduled: 'Rescheduled',
  succeeded: 'Paid',
  failed: 'Failed',
  partially_refunded: 'Partially Refunded',
  refunded: 'Refunded',
  available: 'Available',
  on_job: 'On Job',
  off_duty: 'Off Duty',
  inactive: 'Inactive',
  open: 'Open',
  reviewed: 'Reviewed',
  resolved: 'Resolved',
  low: 'Low Severity',
  medium: 'Medium Severity',
  high: 'High Severity',
  completion: 'Completion Report',
  issue: 'Issue Report'
};

export default function StatusBadge({ status, label }) {
  const normalized = String(status || 'pending').toLowerCase();
  const display =
    label ||
    STATUS_LABELS[normalized] ||
    normalized.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

  return (
    <span className={`badge badge-${normalized}`} data-status={normalized}>
      {display}
    </span>
  );
}
