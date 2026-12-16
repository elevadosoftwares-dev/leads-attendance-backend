import { z } from 'zod';
import { workDateString } from '../../middleware/validate';

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'must be YYYY-MM');

/** `officeId` left out: the company-wide calendar (every office). */
export const calendarQuery = z.object({
  month: month.optional(),
  officeId: z.coerce.number().int().positive().optional(),
});

/**
 * The Saturdays and Sundays of `month` that are working days for the scope (`officeId` null: every office). Dates
 * left out become days off again.
 */
export const saveWorkingWeekendsBody = z.object({
  month,
  officeId: z.number().int().positive().nullable(),
  workingDates: z.array(workDateString).max(12),
});

export const myWorkingWeekendsQuery = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
});

export type CalendarQuery = z.infer<typeof calendarQuery>;
export type SaveWorkingWeekendsInput = z.infer<typeof saveWorkingWeekendsBody>;
