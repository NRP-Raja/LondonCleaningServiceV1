import { queryAll, queryGet, execute } from '../../config/db.js';

export function createJobReport({
  bookingId,
  cleanerId,
  reportType,
  severity = 'low',
  title,
  notes = '',
  photoUrl = null,
  status = 'open'
}) {
  const res = execute(
    `INSERT INTO job_reports (
      booking_id, cleaner_id, report_type, severity, title, notes, photo_url, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [bookingId, cleanerId, reportType, severity, title, notes, photoUrl, status]
  );
  return findReportById(res.lastInsertRowid);
}

export function findReportById(id) {
  return queryGet(
    `SELECT jr.*, u.full_name AS cleaner_name, b.reference_code, b.postcode, b.scheduled_date
     FROM job_reports jr
     JOIN users u ON u.id = jr.cleaner_id
     JOIN bookings b ON b.id = jr.booking_id
     WHERE jr.id = ?`,
    [id]
  );
}

export function listReportsByBooking(bookingId, { cleanerId } = {}) {
  const conditions = ['jr.booking_id = ?'];
  const params = [bookingId];

  if (cleanerId !== undefined) {
    conditions.push('jr.cleaner_id = ?');
    params.push(cleanerId);
  }

  return queryAll(
    `SELECT jr.*, u.full_name AS cleaner_name
     FROM job_reports jr
     JOIN users u ON u.id = jr.cleaner_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY jr.created_at DESC, jr.id DESC`,
    params
  );
}

export function listReports({
  reportType,
  severity,
  status,
  cleanerId,
  bookingId
} = {}) {
  const conditions = [];
  const params = [];

  if (reportType) {
    conditions.push('jr.report_type = ?');
    params.push(reportType);
  }
  if (severity) {
    conditions.push('jr.severity = ?');
    params.push(severity);
  }
  if (status) {
    conditions.push('jr.status = ?');
    params.push(status);
  }
  if (cleanerId !== undefined) {
    conditions.push('jr.cleaner_id = ?');
    params.push(cleanerId);
  }
  if (bookingId !== undefined) {
    conditions.push('jr.booking_id = ?');
    params.push(bookingId);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return queryAll(
    `SELECT jr.*, u.full_name AS cleaner_name, b.reference_code, b.postcode, b.address_line1, b.scheduled_date
     FROM job_reports jr
     JOIN users u ON u.id = jr.cleaner_id
     JOIN bookings b ON b.id = jr.booking_id
     ${where}
     ORDER BY jr.created_at DESC, jr.id DESC`,
    params
  );
}

export function countOpenReports() {
  const openIssueRow = queryGet(
    "SELECT COUNT(*) AS count FROM job_reports WHERE status = 'open' AND report_type = 'issue'"
  );
  const openAllRow = queryGet(
    "SELECT COUNT(*) AS count FROM job_reports WHERE status = 'open'"
  );
  return {
    openIssueReportsCount: Number(openIssueRow?.count || 0),
    openReportsCount: Number(openAllRow?.count || 0)
  };
}

export function findReportByPhotoFilename(filename) {
  if (!filename || typeof filename !== 'string') return null;
  const clean = filename.trim();
  if (!clean) return null;
  return queryGet(
    `SELECT
       jr.*,
       u.full_name AS cleaner_name,
       b.reference_code,
       b.postcode,
       b.scheduled_date,
       b.customer_id AS booking_customer_id,
       b.cleaner_id AS booking_cleaner_id,
       b.is_guest AS booking_is_guest,
       b.status AS booking_status
     FROM job_reports jr
     JOIN users u ON u.id = jr.cleaner_id
     JOIN bookings b ON b.id = jr.booking_id
     WHERE jr.photo_url IN (?, ?)
     ORDER BY jr.id DESC
     LIMIT 1`,
    [`/uploads/${clean}`, `/api/uploads/${clean}`]
  );
}

export function updateReportStatus(id, status) {
  execute('UPDATE job_reports SET status = ? WHERE id = ?', [status, id]);
  return findReportById(id);
}
