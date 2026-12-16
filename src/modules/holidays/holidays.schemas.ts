import { z } from 'zod';
import { workDateString } from '../../middleware/validate';

const name = z.string().trim().min(1, 'is required').max(100);

export const listHolidaysQuery = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  officeId: z.coerce.number().int().positive().optional(),
});

/** `officeId` null or left out: every office (super admin only). */
export const createHolidayBody = z.object({
  date: workDateString,
  name,
  officeId: z.number().int().positive().nullable().optional(),
});

export const updateHolidayBody = z
  .object({ date: workDateString.optional(), name: name.optional() })
  .refine((v) => v.date !== undefined || v.name !== undefined, {
    message: 'At least one field must be provided',
  });

export type ListHolidaysQuery = z.infer<typeof listHolidaysQuery>;
export type CreateHolidayInput = z.infer<typeof createHolidayBody>;
export type UpdateHolidayInput = z.infer<typeof updateHolidayBody>;
