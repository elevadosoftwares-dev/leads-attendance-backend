import { z } from 'zod';
import { timeString } from '../../middleware/validate';
import { isValidTimeZone } from '../../utils/time';

const timezone = z
  .string()
  .trim()
  .max(64)
  .refine(isValidTimeZone, { message: 'unknown time zone (use an IANA name such as Asia/Kolkata)' });

const officeFields = {
  name: z.string().trim().min(1).max(150),
  address: z.string().trim().min(1).max(300),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  radiusMeters: z.number().int().min(10).max(5000),
  /** Worst GPS accuracy accepted for a clock-in. 50 m suits most offices; up to 200 m for deep indoor sites. */
  maxAccuracyMeters: z.number().int().min(10).max(200),
  defaultShiftStart: timeString,
  defaultShiftEnd: timeString,
  lateGraceMinutes: z.number().int().min(0).max(240),
};

export const createOfficeBody = z.object({
  ...officeFields,
  defaultShiftStart: officeFields.defaultShiftStart.default('09:00'),
  defaultShiftEnd: officeFields.defaultShiftEnd.default('18:00'),
  lateGraceMinutes: officeFields.lateGraceMinutes.default(10),
  maxAccuracyMeters: officeFields.maxAccuracyMeters.default(50),
});

export const updateOfficeBody = z
  .object({
    name: officeFields.name.optional(),
    address: officeFields.address.optional(),
    latitude: officeFields.latitude.optional(),
    longitude: officeFields.longitude.optional(),
    radiusMeters: officeFields.radiusMeters.optional(),
    maxAccuracyMeters: officeFields.maxAccuracyMeters.optional(),
    defaultShiftStart: officeFields.defaultShiftStart.optional(),
    defaultShiftEnd: officeFields.defaultShiftEnd.optional(),
    lateGraceMinutes: officeFields.lateGraceMinutes.optional(),
    /** The company timezone. Accepted here for older apps; the company settings endpoint is the home for it. */
    timezone: timezone.optional(),
    /** Also give every user of this office its default shift (start and end, after this update). */
    applyShiftToAllUsers: z.boolean().default(false),
  })
  .refine((v) => Object.entries(v).some(([k, x]) => k !== 'applyShiftToAllUsers' && x !== undefined), {
    message: 'provide at least one field',
  })
  .refine(
    (v) => !v.applyShiftToAllUsers || v.defaultShiftStart !== undefined || v.defaultShiftEnd !== undefined,
    { message: 'requires defaultShiftStart or defaultShiftEnd', path: ['applyShiftToAllUsers'] },
  );

export const listOfficesQuery = z.object({
  includeInactive: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});

export const updateCompanyBody = z.object({ timezone });

export type CreateOfficeInput = z.infer<typeof createOfficeBody>;
export type UpdateOfficeInput = z.infer<typeof updateOfficeBody>;
export type UpdateCompanyInput = z.infer<typeof updateCompanyBody>;
