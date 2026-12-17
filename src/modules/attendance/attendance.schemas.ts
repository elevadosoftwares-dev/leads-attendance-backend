import { z } from 'zod';

export const locationFields = {
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracy: z.number().min(0).max(100_000),
  isMocked: z.boolean(),
};

/**
 * The phone the request is made on. `id` is the app's stable device id (Android ID on Android, a Keychain-kept
 * id on iOS); the server stores only its hash. Optional so older app versions keep working (their clock-ins are
 * flagged as having no device info).
 */
export const deviceField = z
  .object({
    id: z.string().trim().min(8).max(200),
    name: z
      .string()
      .trim()
      .max(100)
      .nullish()
      .transform((v) => (v ? v : null)),
    platform: z
      .enum(['android', 'ios'])
      .nullish()
      .transform((v) => v ?? null),
  })
  .optional();

export type DeviceInput = NonNullable<z.infer<typeof deviceField>>;

export const clockInBody = z.object({ ...locationFields, device: deviceField });

const optionalText = z
  .string()
  .trim()
  .max(2000)
  .nullish()
  .transform((v) => (v ? v : null));

export const clockOutBody = z.object({
  ...locationFields,
  summary: z.string().trim().min(1, 'is required').max(2000),
  blockers: optionalText,
  notes: optionalText,
  carryOverTaskIds: z.array(z.number().int().positive()).max(100).default([]),
  device: deviceField,
});

export const stepOutBody = z.object({
  reason: z.enum(['PERMISSION', 'LUNCH', 'PERSONAL', 'OFFICIAL']),
  note: z
    .string()
    .trim()
    .max(500)
    .nullish()
    .transform((v) => (v ? v : null)),
});

/** Coming back in: a fix inside the office geofence, like a clock-in. */
export const backInBody = z.object({ ...locationFields, device: deviceField });

/** Asking for the real clock-out time of a shift that was closed for the person (missed clock-out). */
export const clockOutRequestBody = z.object({
  clockOutUtc: z.string().datetime({ offset: true, message: 'must be an ISO-8601 timestamp' }),
  reason: z.string().trim().min(3, 'say briefly why').max(500),
});

export const clockOutRequestsQuery = z.object({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).default('PENDING'),
  officeId: z.coerce.number().int().positive().optional(),
});

export const clockOutReviewBody = z.object({
  decision: z.enum(['APPROVE', 'REJECT']),
  note: z.string().trim().max(500).nullish(),
});

export const historyQuery = z.object({
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'must be YYYY-MM')
    .optional(),
});

export type ClockInInput = z.infer<typeof clockInBody>;
export type StepOutInput = z.infer<typeof stepOutBody>;
export type BackInInput = z.infer<typeof backInBody>;
export type ClockOutInput = z.infer<typeof clockOutBody>;
