import { z } from 'zod';
import { workDateString } from '../../middleware/validate';
import { historyQuery } from '../attendance/attendance.schemas';

const isoDateTime = z.string().datetime({ offset: true, message: 'must be an ISO-8601 timestamp' });

/** Narrows an admin list to one office (which must be one the admin manages). */
const officeId = z.coerce.number().int().positive().optional();

export const officeQuery = z.object({ officeId });

export const dateQuery = z.object({ date: workDateString.optional(), officeId });

/** Attendance on a work date (today when omitted), optionally for one office. */
export const liveQuery = dateQuery;

export const monthQuery = historyQuery;

export const manualAttendanceBody = z
  .object({
    userId: z.number().int().positive(),
    workDate: workDateString,
    clockInUtc: isoDateTime,
    clockOutUtc: isoDateTime.nullish(),
    reason: z.string().trim().min(1, 'is required').max(500),
  })
  .refine((v) => !v.clockOutUtc || Date.parse(v.clockOutUtc) > Date.parse(v.clockInUtc), {
    message: 'must be after clockInUtc',
    path: ['clockOutUtc'],
  });

export type ManualAttendanceInput = z.infer<typeof manualAttendanceBody>;

/** Corrects a record's times. `clockOutUtc: null` reopens the shift. A reason is always required. */
export const correctAttendanceBody = z
  .object({
    clockInUtc: isoDateTime.optional(),
    clockOutUtc: isoDateTime.nullable().optional(),
    reason: z.string().trim().min(1, 'is required').max(500),
  })
  .refine((v) => v.clockInUtc !== undefined || v.clockOutUtc !== undefined, {
    message: 'Give clockInUtc and/or clockOutUtc',
    path: ['clockInUtc'],
  })
  .refine((v) => !v.clockInUtc || !v.clockOutUtc || Date.parse(v.clockOutUtc) > Date.parse(v.clockInUtc), {
    message: 'must be after clockInUtc',
    path: ['clockOutUtc'],
  });

export const deleteAttendanceBody = z.object({
  reason: z.string().trim().max(500).optional(),
});

export type CorrectAttendanceInput = z.infer<typeof correctAttendanceBody>;
