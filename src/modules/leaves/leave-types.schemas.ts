import { z } from 'zod';

const name = z.string().trim().min(1, 'is required').max(60);
const code = z
  .string()
  .trim()
  .min(1, 'is required')
  .max(10)
  .regex(/^[A-Za-z0-9]+$/, 'letters and digits only')
  .transform((v) => v.toUpperCase());
/** Days per calendar year in steps of half a day; null means no limit. */
const annualDays = z
  .number()
  .min(0)
  .max(365)
  .refine((v) => Number.isInteger(v * 2), 'must be a whole or half number of days')
  .nullable();

export const listLeaveTypesQuery = z.object({
  includeInactive: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

export const createLeaveTypeBody = z.object({
  name,
  code,
  annualDays,
  isPaid: z.boolean().default(true),
});

export const updateLeaveTypeBody = z
  .object({
    name: name.optional(),
    code: code.optional(),
    annualDays: annualDays.optional(),
    isPaid: z.boolean().optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(1000).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'At least one field must be provided',
  });

export const balanceQuery = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() });

export type CreateLeaveTypeInput = z.infer<typeof createLeaveTypeBody>;
export type UpdateLeaveTypeInput = z.infer<typeof updateLeaveTypeBody>;
