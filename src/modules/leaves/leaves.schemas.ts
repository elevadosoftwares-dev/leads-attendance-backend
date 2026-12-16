import { z } from 'zod';
import { workDateString } from '../../middleware/validate';
import { LEAVE_STATUSES } from './leaves.repository';

const reason = z.string().trim().min(1, 'is required').max(500);
const note = z.string().trim().max(500).optional();

/** Left out: the first leave type in use (for older apps). */
const leaveTypeId = z.number().int().positive();
/** Morning (AM) or afternoon (PM) of a one-day leave; null or left out for whole days. */
const halfDay = z.enum(['AM', 'PM']).nullable();

const range = {
  fromDate: workDateString,
  toDate: workDateString,
  reason,
  leaveTypeId: leaveTypeId.optional(),
  halfDay: halfDay.optional(),
};
const ordered = (v: { fromDate: string; toDate: string }) => v.fromDate <= v.toDate;
const orderedError = { message: 'must be on or after fromDate', path: ['toDate'] };
const oneDayHalf = (v: { fromDate?: string; toDate?: string; halfDay?: string | null }) =>
  !v.halfDay || !v.fromDate || !v.toDate || v.fromDate === v.toDate;
const oneDayHalfError = { message: 'A half day must be a single date', path: ['halfDay'] };

/** An admin records leave for an employee; it is approved at once. */
export const createLeaveBody = z
  .object({ ...range, userId: z.number().int().positive() })
  .refine(ordered, orderedError)
  .refine(oneDayHalf, oneDayHalfError);

/** An employee asks for leave; it waits for an admin. */
export const requestLeaveBody = z
  .object(range)
  .refine(ordered, orderedError)
  .refine(oneDayHalf, oneDayHalfError);

/** `date`: approved leave covering that day. Otherwise leave in `status` (default APPROVED). */
export const listLeavesQuery = z.object({
  date: workDateString.optional(),
  status: z.enum(LEAVE_STATUSES).optional(),
  officeId: z.coerce.number().int().positive().optional(),
});

export const reviewLeaveBody = z.object({ note });

/** Changes a leave's dates, reason, type or half day (any field may be left out). */
export const updateLeaveBody = z
  .object({
    fromDate: workDateString.optional(),
    toDate: workDateString.optional(),
    reason: reason.optional(),
    leaveTypeId: leaveTypeId.optional(),
    halfDay: halfDay.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'At least one field must be provided',
  })
  .refine((v) => !v.fromDate || !v.toDate || v.fromDate <= v.toDate, orderedError)
  .refine(oneDayHalf, oneDayHalfError);

export type CreateLeaveInput = z.infer<typeof createLeaveBody>;
export type RequestLeaveInput = z.infer<typeof requestLeaveBody>;
export type ListLeavesQuery = z.infer<typeof listLeavesQuery>;
export type UpdateLeaveInput = z.infer<typeof updateLeaveBody>;
