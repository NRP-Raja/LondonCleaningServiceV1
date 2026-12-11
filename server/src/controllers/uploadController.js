import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';
import { queryGet } from '../config/db.js';
import { AppError, asyncHandler } from '../middleware/validate.js';
import {
  isSafeUploadFilename,
  verifyUploadSignature
} from '../utils/uploadUrls.js';

const EXT_CONTENT_TYPE = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp'
};

function findReportOwnershipByFilename(filename) {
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

function isUserAuthorizedForReport(user, row) {
  if (!user || !row) return false;
  if (user.role === 'manager') {
    return true;
  }
  if (user.role === 'cleaner') {
    return (
      row.booking_cleaner_id !== null &&
      row.booking_cleaner_id !== undefined &&
      Number(row.booking_cleaner_id) === Number(user.id)
    );
  }
  if (user.role === 'customer') {
    return (
      row.booking_customer_id !== null &&
      row.booking_customer_id !== undefined &&
      Number(row.booking_customer_id) === Number(user.id) &&
      row.report_type === 'completion'
    );
  }
  return false;
}

export const serveAuthorizedUpload = asyncHandler(async (req, res) => {
  const filename = String(req.params?.filename ?? '');
  if (!isSafeUploadFilename(filename)) {
    throw new AppError(400, 'INVALID_FILENAME', 'Invalid upload filename.');
  }

  const rawExp = req.query?.exp;
  const rawSig = req.query?.sig;
  const hasSignedParams =
    (rawExp !== undefined && rawExp !== '') ||
    (rawSig !== undefined && rawSig !== '');

  let cacheMaxAgeSec = 300;

  if (hasSignedParams) {
    const valid = verifyUploadSignature(filename, rawExp, rawSig);
    if (!valid) {
      throw new AppError(
        403,
        'INVALID_UPLOAD_SIGNATURE',
        'Upload signature is invalid or has expired.'
      );
    }
    const expInt = Number.parseInt(String(rawExp), 10);
    const nowSec = Math.floor(Date.now() / 1000);
    cacheMaxAgeSec = Math.max(1, Math.min(86400, expInt - nowSec));
  } else {
    if (!req.user) {
      throw new AppError(
        401,
        'UNAUTHORIZED',
        'Authentication is required to access this upload.'
      );
    }

    const reportRow = findReportOwnershipByFilename(filename);
    if (!isUserAuthorizedForReport(req.user, reportRow)) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'You do not have permission to view this upload.'
      );
    }
  }

  const uploadsRoot = path.resolve(env.uploadsDir);
  const resolvedPath = path.resolve(uploadsRoot, filename);
  const relative = path.relative(uploadsRoot, resolvedPath);

  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    relative.startsWith('../') ||
    path.isAbsolute(relative)
  ) {
    throw new AppError(400, 'INVALID_FILENAME', 'Invalid upload filename.');
  }

  let stat;
  try {
    stat = fs.statSync(resolvedPath);
  } catch {
    throw new AppError(
      404,
      'FILE_NOT_FOUND',
      'Requested upload could not be found.'
    );
  }

  if (!stat.isFile()) {
    throw new AppError(
      404,
      'FILE_NOT_FOUND',
      'Requested upload could not be found.'
    );
  }

  const ext = path.extname(filename).toLowerCase();
  const contentType = EXT_CONTENT_TYPE[ext] || 'application/octet-stream';

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Cache-Control', `private, max-age=${cacheMaxAgeSec}`);
  res.setHeader('Content-Type', contentType);

  return res.sendFile(filename, {
    root: uploadsRoot,
    cacheControl: false,
    dotfiles: 'deny'
  });
});
