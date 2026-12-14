import { withTransaction } from '../../config/db.js';
import { AppError } from '../../middleware/validate.js';
import * as bookingRepository from '../bookings/bookingRepository.js';
import * as userRepository from '../auth/userRepository.js';
import * as staffRepository from '../staff/staffRepository.js';
import * as availabilityRepository from '../scheduling/availabilityRepository.js';
import * as assignmentRepository from './assignmentRepository.js';
import * as auditRepository from '../audit/auditRepository.js';
import * as policyService from '../scheduling/policyService.js';
import * as notificationService from '../notifications/notificationService.js';

const ALLOWED_STATUS_TRANSITIONS = {
  assigned: ['on_the_way'],
  rescheduled: ['on_the_way'],
  on_the_way: ['in_progress'],
  in_progress: ['completed']
};

function parseOptionalExpectedVersion(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1) {
    throw new AppError(
      400,
      'INVALID_VERSION',
      'expected_version must be a positive integer.'
    );
  }
  return num;
}

function buildSafeBookingSnapshot(booking) {
  if (!booking) return null;
  return {
    id: booking.id,
    reference_code: booking.reference_code,
    status: booking.status,
    version: Number(booking.version ?? 1),
    cleaner_id: booking.cleaner_id ?? null,
    cleaner_acknowledged: Boolean(booking.cleaner_acknowledged),
    acknowledged_at: booking.acknowledged_at ?? null,
    on_the_way_at: booking.on_the_way_at ?? null,
    started_at: booking.started_at ?? null,
    completed_at: booking.completed_at ?? null,
    scheduled_date: booking.scheduled_date,
    scheduled_time: booking.scheduled_time,
    original_scheduled_date:
      booking.original_scheduled_date ?? booking.scheduled_date,
    original_scheduled_time:
      booking.original_scheduled_time ?? booking.scheduled_time,
    reschedule_count: Number(booking.reschedule_count ?? 0),
    cancellation_reason: booking.cancellation_reason ?? null
  };
}

export function reconcileCleanerAvailabilityAfterLeavingActiveJob(
  cleanerId,
  excludeBookingId
) {
  if (!cleanerId) return;
  const profile = staffRepository.findCleanerProfileByUserId(cleanerId);
  if (!profile || profile.employment_status !== 'on_job') return;

  const otherActiveCount = bookingRepository.countOtherActiveJobsForCleaner(
    cleanerId,
    excludeBookingId
  );

  if (otherActiveCount === 0) {
    staffRepository.updateCleanerProfile(cleanerId, {
      employment_status: 'available'
    });
  }
}

export function assignCleaner({
  bookingId,
  cleanerId,
  actorUser,
  force = false,
  overrideReason = null,
  expectedVersion = undefined
}) {
  const parsedBookingId = Number(bookingId);
  const parsedCleanerId = Number(cleanerId);
  const parsedExpectedVersion = parseOptionalExpectedVersion(expectedVersion);
  const cleanOverrideReason =
    overrideReason !== undefined &&
    overrideReason !== null &&
    String(overrideReason).trim() !== ''
      ? String(overrideReason).trim()
      : null;

  const txResult = withTransaction(() => {
    const booking = bookingRepository.findBookingById(parsedBookingId);
    if (!booking) {
      throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    }

    if (
      parsedExpectedVersion !== undefined &&
      Number(booking.version) !== parsedExpectedVersion
    ) {
      throw new AppError(
        409,
        'CONCURRENT_MODIFICATION',
        'Booking was modified concurrently. Please refresh and retry.'
      );
    }

    if (['pending', 'completed', 'cancelled'].includes(booking.status)) {
      throw new AppError(
        400,
        'INVALID_BOOKING_STATE',
        `Cannot assign a cleaner to a ${booking.status} booking.`
      );
    }

    const cleanerUser = Number.isInteger(parsedCleanerId)
      ? staffRepository.findCleanerWithProfile(parsedCleanerId)
      : null;

    if (
      !cleanerUser ||
      !cleanerUser.is_active ||
      cleanerUser.employment_status === 'inactive'
    ) {
      throw new AppError(
        404,
        'CLEANER_NOT_FOUND',
        'Active cleaner profile was not found.'
      );
    }

    const previousCleanerId = booking.cleaner_id ?? null;
    const fromStatus = booking.status;

    // DI-6: Repeating assignment for the same cleaner on a non-rescheduled booking
    // is an idempotent no-op so in-flight statuses, on_job state, and history stay intact.
    if (
      previousCleanerId &&
      Number(previousCleanerId) === Number(cleanerUser.id) &&
      fromStatus !== 'rescheduled'
    ) {
      const activeAssignment = assignmentRepository.findActiveAssignment(booking.id);
      if (!activeAssignment) {
        assignmentRepository.recordAssignment({
          bookingId: booking.id,
          cleanerId: cleanerUser.id,
          assignedByUserId: actorUser?.id ?? null,
          overrideForced: Boolean(force),
          overrideReason: cleanOverrideReason
        });
      }

      return {
        booking,
        cleanerUser,
        previousCleanerId,
        idempotentNoop: true
      };
    }

    if (!force) {
      if (cleanerUser.employment_status === 'off_duty') {
        throw new AppError(
          409,
          'CLEANER_UNAVAILABLE',
          'Cleaner is currently off duty and cannot be assigned without a manager override.'
        );
      }

      const availability = availabilityRepository.isCleanerAvailable(
        cleanerUser.id,
        booking.scheduled_date,
        booking.scheduled_time,
        booking.estimated_duration_mins,
        booking.id
      );
      if (!availability.available) {
        throw new AppError(
          409,
          'CLEANER_UNAVAILABLE',
          availability.reason || 'Cleaner is unavailable for this booking slot.'
        );
      }
    }

    const isReassignment =
      Boolean(previousCleanerId) &&
      Number(previousCleanerId) !== Number(cleanerUser.id);
    const beforeState = buildSafeBookingSnapshot(booking);

    const updatedBooking = bookingRepository.updateBooking(
      booking.id,
      {
        cleaner_id: cleanerUser.id,
        status: 'assigned',
        cleaner_acknowledged: 0
      },
      {
        expectedVersion: booking.version,
        expectedStatus: booking.status
      }
    );

    assignmentRepository.recordAssignment({
      bookingId: booking.id,
      cleanerId: cleanerUser.id,
      assignedByUserId: actorUser?.id ?? null,
      overrideForced: Boolean(force),
      overrideReason: cleanOverrideReason
    });

    if (
      isReassignment &&
      ['on_the_way', 'in_progress'].includes(fromStatus)
    ) {
      reconcileCleanerAvailabilityAfterLeavingActiveJob(
        previousCleanerId,
        booking.id
      );
    }

    bookingRepository.addBookingEvent({
      bookingId: booking.id,
      actorUserId: actorUser?.id ?? null,
      actorRole: actorUser?.role ?? 'manager',
      eventType: isReassignment ? 'cleaner_reassigned' : 'cleaner_assigned',
      fromStatus,
      toStatus: 'assigned',
      metadata: {
        cleaner_id: cleanerUser.id,
        cleaner_name: cleanerUser.full_name,
        previous_cleaner_id: previousCleanerId,
        force: Boolean(force),
        override_reason: cleanOverrideReason
      }
    });

    auditRepository.recordAuditLog({
      actorUserId: actorUser?.id ?? null,
      actorRole: actorUser?.role ?? 'manager',
      action: force
        ? 'booking.assign_cleaner_forced'
        : isReassignment
          ? 'booking.reassign_cleaner'
          : 'booking.assign_cleaner',
      targetType: 'booking',
      targetId: booking.id,
      beforeState,
      afterState: buildSafeBookingSnapshot(updatedBooking),
      reason: cleanOverrideReason,
      metadata: {
        reference_code: booking.reference_code,
        cleaner_id: cleanerUser.id,
        cleaner_name: cleanerUser.full_name,
        previous_cleaner_id: previousCleanerId,
        force: Boolean(force)
      }
    });

    return {
      booking: updatedBooking,
      cleanerUser,
      previousCleanerId,
      idempotentNoop: false
    };
  });

  if (!txResult.idempotentNoop) {
    notificationService.notifyCleanerAssigned(
      txResult.booking,
      txResult.cleanerUser,
      txResult.previousCleanerId
    );
    notificationService.notifyCustomerCleanerAssigned(
      txResult.booking,
      txResult.cleanerUser
    );
  }

  return {
    booking: txResult.booking,
    idempotentNoop: txResult.idempotentNoop
  };
}

export function acknowledgeJob({
  bookingId,
  cleanerUser,
  expectedVersion = undefined
}) {
  const parsedBookingId = Number(bookingId);
  const parsedExpectedVersion = parseOptionalExpectedVersion(expectedVersion);

  const updated = withTransaction(() => {
    const booking = bookingRepository.findBookingById(parsedBookingId);
    if (!booking) {
      throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    }

    if (!cleanerUser || Number(booking.cleaner_id) !== Number(cleanerUser.id)) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'You are not assigned to this booking.'
      );
    }

    if (
      parsedExpectedVersion !== undefined &&
      Number(booking.version) !== parsedExpectedVersion
    ) {
      throw new AppError(
        409,
        'CONCURRENT_MODIFICATION',
        'Booking was modified concurrently. Please refresh and retry.'
      );
    }

    if (!['assigned', 'rescheduled'].includes(booking.status)) {
      throw new AppError(
        400,
        'INVALID_STATUS_TRANSITION',
        `Cannot acknowledge a booking with status "${booking.status}".`
      );
    }

    const fromStatus = booking.status;
    const toStatus = fromStatus === 'rescheduled' ? 'assigned' : fromStatus;

    const savedBooking = bookingRepository.updateBooking(
      booking.id,
      {
        cleaner_acknowledged: 1,
        acknowledged_at: new Date().toISOString(),
        status: toStatus
      },
      {
        expectedVersion: booking.version,
        expectedStatus: booking.status
      }
    );

    bookingRepository.addBookingEvent({
      bookingId: booking.id,
      actorUserId: cleanerUser.id,
      actorRole: 'cleaner',
      eventType: 'job_acknowledged',
      fromStatus,
      toStatus,
      metadata: {
        cleaner_id: cleanerUser.id,
        cleaner_name: cleanerUser.full_name
      }
    });

    return savedBooking;
  });

  notificationService.notifyManagersCleanerAcknowledged(updated, cleanerUser);

  return updated;
}

export function advanceJobStatus({
  bookingId,
  cleanerUser = null,
  nextStatus,
  actorUser = null,
  managerOverride = false,
  overrideReason = null,
  expectedVersion = undefined,
  now = new Date()
}) {
  const parsedBookingId = Number(bookingId);
  const parsedExpectedVersion = parseOptionalExpectedVersion(expectedVersion);
  const isManagerOverride = Boolean(managerOverride);
  const cleanOverrideReason =
    overrideReason !== undefined && overrideReason !== null
      ? String(overrideReason).trim()
      : '';
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowIso = nowDate.toISOString();

  const txResult = withTransaction(() => {
    const booking = bookingRepository.findBookingById(parsedBookingId);
    if (!booking) {
      throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    }

    if (isManagerOverride) {
      if (!actorUser || actorUser.role !== 'manager') {
        throw new AppError(
          403,
          'FORBIDDEN',
          'Manager permissions are required to override job status.'
        );
      }
      if (cleanOverrideReason.length < 5) {
        throw new AppError(
          400,
          'OVERRIDE_REASON_REQUIRED',
          'A manager override reason of at least 5 characters is required.'
        );
      }
    } else if (
      !cleanerUser ||
      Number(booking.cleaner_id) !== Number(cleanerUser.id)
    ) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'You are not assigned to this booking.'
      );
    }

    if (
      parsedExpectedVersion !== undefined &&
      Number(booking.version) !== parsedExpectedVersion
    ) {
      throw new AppError(
        409,
        'CONCURRENT_MODIFICATION',
        'Booking was modified concurrently. Please refresh and retry.'
      );
    }

    const allowedNext = ALLOWED_STATUS_TRANSITIONS[booking.status] || [];
    if (!allowedNext.includes(nextStatus)) {
      throw new AppError(
        400,
        'INVALID_STATUS_TRANSITION',
        `Invalid status transition from "${booking.status}" to "${nextStatus}".`
      );
    }

    if (!isManagerOverride) {
      const windowCheck = policyService.evaluateJobStatusWindow(
        booking,
        nextStatus,
        nowDate
      );
      if (!windowCheck.allowed) {
        throw new AppError(
          400,
          windowCheck.code || 'SCHEDULE_WINDOW_BLOCKED',
          windowCheck.reason
        );
      }
    }

    const fromStatus = booking.status;
    const beforeState = buildSafeBookingSnapshot(booking);
    const updateFields = {
      status: nextStatus,
      cleaner_acknowledged: 1
    };
    if (!booking.acknowledged_at) {
      updateFields.acknowledged_at = nowIso;
    }
    if (nextStatus === 'on_the_way') {
      updateFields.on_the_way_at = nowIso;
    } else if (nextStatus === 'in_progress') {
      updateFields.started_at = nowIso;
    } else if (nextStatus === 'completed') {
      updateFields.completed_at = nowIso;
    }

    const savedBooking = bookingRepository.updateBooking(booking.id, updateFields, {
      expectedVersion: booking.version,
      expectedStatus: booking.status
    });

    if (nextStatus === 'completed') {
      assignmentRepository.deactivateActiveAssignment(booking.id, 'completed');
    }

    const targetCleanerId = booking.cleaner_id ?? cleanerUser?.id ?? null;
    const resolvedCleaner =
      cleanerUser ||
      (targetCleanerId ? userRepository.findById(targetCleanerId) : null);

    if (targetCleanerId) {
      const profile = staffRepository.findCleanerProfileByUserId(targetCleanerId);
      if (profile) {
        if (nextStatus === 'on_the_way' || nextStatus === 'in_progress') {
          if (profile.employment_status !== 'inactive') {
            staffRepository.updateCleanerProfile(targetCleanerId, {
              employment_status: 'on_job'
            });
          }
        } else if (nextStatus === 'completed') {
          const otherActiveCount = bookingRepository.countOtherActiveJobsForCleaner(
            targetCleanerId,
            booking.id
          );
          const hasOtherActive = otherActiveCount > 0;
          const nextEmploymentStatus = hasOtherActive
            ? 'on_job'
            : profile.employment_status === 'inactive' ||
                profile.employment_status === 'off_duty'
              ? profile.employment_status
              : 'available';

          staffRepository.updateCleanerProfile(targetCleanerId, {
            completed_jobs_count: Number(profile.completed_jobs_count || 0) + 1,
            employment_status: nextEmploymentStatus
          });
        }
      }
    }

    const eventMetadata = {
      cleaner_id: targetCleanerId
    };
    if (isManagerOverride) {
      eventMetadata.manager_override = true;
      eventMetadata.override_reason = cleanOverrideReason;
    }

    bookingRepository.addBookingEvent({
      bookingId: booking.id,
      actorUserId: isManagerOverride ? actorUser.id : cleanerUser.id,
      actorRole: isManagerOverride ? 'manager' : 'cleaner',
      eventType: 'status_changed',
      fromStatus,
      toStatus: nextStatus,
      metadata: eventMetadata
    });

    if (isManagerOverride) {
      auditRepository.recordAuditLog({
        actorUserId: actorUser.id,
        actorRole: 'manager',
        action: 'booking.status_override',
        targetType: 'booking',
        targetId: booking.id,
        beforeState,
        afterState: buildSafeBookingSnapshot(savedBooking),
        reason: cleanOverrideReason,
        metadata: {
          reference_code: booking.reference_code,
          from_status: fromStatus,
          to_status: nextStatus,
          cleaner_id: targetCleanerId,
          override_reason: cleanOverrideReason
        }
      });
    }

    return { savedBooking, resolvedCleaner };
  });

  if (nextStatus === 'completed') {
    notificationService.notifyJobCompleted(
      txResult.savedBooking,
      txResult.resolvedCleaner
    );
  } else {
    notificationService.notifyJobStatusUpdate(
      txResult.savedBooking,
      txResult.resolvedCleaner,
      nextStatus
    );
  }

  return txResult.savedBooking;
}
