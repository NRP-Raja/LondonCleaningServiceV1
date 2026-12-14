import { queryGet } from '../../config/db.js';

export function findReportOwnershipByFilename(filename) {
  return queryGet(
    `SELECT
       jr.id,
       jr.booking_id,
       jr.cleaner_id AS report_cleaner_id,
       jr.report_type,
       jr.photo_url,
       b.customer_id AS booking_customer_id,
       b.cleaner_id AS booking_cleaner_id
     FROM job_reports jr
     JOIN bookings b ON b.id = jr.booking_id
     WHERE jr.photo_url IN (?, ?)
     LIMIT 1`,
    [`/uploads/${filename}`, `/api/uploads/${filename}`]
  );
}
