import * as managerAdminService from './managerAdminService.js';
import { asyncHandler } from '../../middleware/validate.js';

function extractIdempotencyKey(req) {
  const primary = req.get('Idempotency-Key');
  if (primary !== undefined) return primary;
  const secondary = req.get('X-Idempotency-Key');
  if (secondary !== undefined) return secondary;
  return null;
}

export const getOverview = asyncHandler(async (_req, res) => {
  res.json(managerAdminService.getOverview());
});

export const listBookings = asyncHandler(async (req, res) => {
  res.json(managerAdminService.listBookings(req.query));
});

export const getBookingDetail = asyncHandler(async (req, res) => {
  res.json(managerAdminService.getBookingDetail(req.params.id));
});

export const assignCleanerToBooking = asyncHandler(async (req, res) => {
  const booking = managerAdminService.assignCleanerToBooking({
    rawBookingId: req.params.id,
    body: req.body || {},
    actorUser: req.user
  });
  res.json({ booking });
});

export const overrideBookingStatus = asyncHandler(async (req, res) => {
  const booking = managerAdminService.overrideBookingStatus({
    rawBookingId: req.params.id,
    body: req.body || {},
    actorUser: req.user
  });
  res.json({ booking });
});

export const cancelBooking = asyncHandler(async (req, res) => {
  const result = await managerAdminService.cancelBooking({
    rawBookingId: req.params.id,
    body: req.body || {},
    rawIdempotencyKey: extractIdempotencyKey(req),
    actorUser: req.user
  });

  if (result.replayed) {
    res.set('X-Idempotency-Replayed', 'true');
    return res.status(result.statusCode || 200).json(result.responseBody);
  }

  res.json(result.responseBody);
});

export const rescheduleBooking = asyncHandler(async (req, res) => {
  const result = managerAdminService.rescheduleBooking({
    rawBookingId: req.params.id,
    body: req.body || {},
    actorUser: req.user
  });
  res.json(result);
});

export const listCustomers = asyncHandler(async (req, res) => {
  const customers = managerAdminService.listCustomers(req.query);
  res.json({ customers });
});

export const createCustomer = asyncHandler(async (req, res) => {
  const result = await managerAdminService.createCustomer({
    actorUser: req.user,
    body: req.body || {}
  });
  res.status(201).json(result);
});

export const updateCustomer = asyncHandler(async (req, res) => {
  const customer = await managerAdminService.updateCustomer({
    rawCustomerId: req.params.id,
    actorUser: req.user,
    body: req.body || {}
  });
  res.json({ customer });
});

export const listCleaners = asyncHandler(async (_req, res) => {
  const cleaners = managerAdminService.listCleaners();
  res.json({ cleaners });
});

export const createCleaner = asyncHandler(async (req, res) => {
  const result = await managerAdminService.createCleaner({
    actorUser: req.user,
    body: req.body || {}
  });
  res.status(201).json(result);
});

export const updateCleaner = asyncHandler(async (req, res) => {
  const cleaner = await managerAdminService.updateCleaner({
    rawCleanerId: req.params.id,
    actorUser: req.user,
    body: req.body || {}
  });
  res.json({ cleaner });
});

export const updateCleanerAvailability = asyncHandler(async (req, res) => {
  const result = managerAdminService.updateCleanerAvailability({
    rawCleanerId: req.params.id,
    actorUser: req.user,
    body: req.body || {}
  });
  res.json(result);
});

export const listServicesAndConfig = asyncHandler(async (_req, res) => {
  res.json(managerAdminService.listServicesAndConfig());
});

export const updateService = asyncHandler(async (req, res) => {
  const service = managerAdminService.updateService({
    rawServiceId: req.params.id,
    actorUser: req.user,
    body: req.body || {}
  });
  res.json({ service });
});

export const updateAddon = asyncHandler(async (req, res) => {
  const addon = managerAdminService.updateAddon({
    rawAddonId: req.params.id,
    actorUser: req.user,
    body: req.body || {}
  });
  res.json({ addon });
});

export const getSettings = asyncHandler(async (_req, res) => {
  res.json({ settings: managerAdminService.getSettings() });
});

export const updateSettings = asyncHandler(async (req, res) => {
  const settings = managerAdminService.updateSettings({
    actorUser: req.user,
    body: req.body || {}
  });
  res.json({ settings });
});

export const getFinancials = asyncHandler(async (req, res) => {
  res.json(managerAdminService.getFinancials(req.query));
});

export const refundPaymentById = asyncHandler(async (req, res) => {
  const result = await managerAdminService.refundPaymentById({
    rawPaymentId: req.params.id,
    body: req.body || {},
    rawIdempotencyKey: extractIdempotencyKey(req),
    actorUser: req.user
  });

  if (result.replayed) {
    res.set('X-Idempotency-Replayed', 'true');
    return res.status(result.statusCode || 200).json(result.responseBody);
  }

  res.json(result.responseBody);
});

export const reconcilePayments = asyncHandler(async (req, res) => {
  const result = await managerAdminService.reconcilePayments({
    body: req.body || {},
    actorUser: req.user
  });
  res.json(result);
});

export const listReports = asyncHandler(async (req, res) => {
  const reports = managerAdminService.listReports(req.query);
  res.json({ reports });
});

export const updateReportStatus = asyncHandler(async (req, res) => {
  const report = managerAdminService.updateReportStatus({
    rawReportId: req.params.id,
    body: req.body || {},
    actorUser: req.user
  });
  res.json({ report });
});

export const exportBookings = asyncHandler(async (req, res) => {
  const { buffer, contentType, filename } =
    await managerAdminService.exportBookings({
      query: req.query,
      actorUser: req.user
    });

  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buffer);
});

export const exportFinancials = asyncHandler(async (req, res) => {
  const { buffer, contentType, filename } =
    await managerAdminService.exportFinancials({
      query: req.query,
      actorUser: req.user
    });

  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buffer);
});
