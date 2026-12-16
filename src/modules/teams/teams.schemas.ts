import { z } from 'zod';

const id = z.number().int().positive();
const name = z.string().trim().min(1).max(100);
const memberIds = z.array(id).max(500);

export const createTeamBody = z.object({
  name,
  officeId: id,
  memberIds: memberIds.default([]),
});

export const updateTeamBody = z
  .object({ name: name.optional(), officeId: id.optional(), memberIds: memberIds.optional() })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'provide at least one field' });

export const listTeamsQuery = z.object({
  officeId: z.coerce.number().int().positive().optional(),
});

export type CreateTeamInput = z.infer<typeof createTeamBody>;
export type UpdateTeamInput = z.infer<typeof updateTeamBody>;
