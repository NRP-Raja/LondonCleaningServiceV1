import fs from 'node:fs';
import * as staffService from './staffService.js';
import { AppError, asyncHandler } from '../../middleware/validate.js';

function parsePositiveId(raw, label = 'ID') {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new AppError(400, 'INVALID_ID', `Invalid ${label}.`);
  }
  return id;
}

function cleanupUploadedFile(file) {
  if (file?.path) {
    try {
      fs.unlinkSync(file.path);
    } catch {
      // Ignore cleanup errors
    }
  }
}

export const verifyJobOwnership = asyncHandler(async (req, _res, next) => {
  const bookingId = parsePositiveId(req.params.id, 'booking ID');
  req.cleanerBooking = staffService.getOwnedBookingOrThrow(bookingId, req.user.id);
  next();
});

export const listJobs = asyncHandler(async (req, res) => {
  const result = staffService.listCleanerJobs({
    cleanerUser: req.user,
    bucket: req.query?.bucket
  });
  res.json(result);
});

export const getJobById = asyncHandler(async (req, res) => {
  const bookingId = parsePositiveId(req.params.id, 'booking ID');
  const job = staffService.getCleanerJobDetail({
    bookingId,
    cleanerId: req.user.id
  });
  res.json({ job });
});

export const acknowledgeJob = asyncHandler(async (req, res) => {
  const bookingId = parsePositiveId(req.params.id, 'booking ID');
  const expectedVersion =
    req.body?.expected_version ?? req.body?.expectedVersion;

  const job = staffService.acknowledgeCleanerJob({
    bookingId,
    cleanerUser: req.user,
    expectedVersion
  });

  res.json({ job });
});

export const updateJobStatus = asyncHandler(async (req, res) => {
  const bookingId = parsePositiveId(req.params.id, 'booking ID');
  const nextStatus = req.body?.status ?? req.body?.nextStatus ?? '';
  const expectedVersion =
    req.body?.expected_version ?? req.body?.expectedVersion;

  const job = staffService.updateCleanerJobStatus({
    bookingId,
    cleanerUser: req.user,
    nextStatus,
    expectedVersion
  });

  res.json({ job });
});

export const submitJobReport = asyncHandler(async (req, res) => {
  const bookingId = parsePositiveId(req.params.id, 'booking ID');

  const reportType = req.body?.reportType ?? req.body?.report_type ?? 'completion';
  const severity = req.body?.severity ?? 'low';
  const title = req.body?.title;
  const notes = req.body?.notes;
  const photoUrl = req.file ? `/uploads/${req.file.filename}` : null;

  try {
    const report = staffService.submitCleanerJobReport({
      bookingId,
      cleanerUser: req.user,
      reportType,
      severity,
      title,
      notes,
      photoUrl
    });

    res.status(201).json({ report });
  } catch (err) {
    cleanupUploadedFile(req.file);
    throw err;
  }
});

export const getAvailability = asyncHandler(async (req, res) => {
  const slots = staffService.getCleanerAvailability(req.user.id);
  res.json({ slots });
});

export const updateAvailability = asyncHandler(async (req, res) => {
  const slots = staffService.updateOwnCleanerAvailability({
    cleanerId: req.user.id,
    body: req.body || {},
    parseSlotId: parsePositiveId
  });
  res.json({ slots });
});
