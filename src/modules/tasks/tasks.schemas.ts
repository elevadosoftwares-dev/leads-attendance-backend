import { z } from 'zod';
import { paginationQuery, timeString, workDateString } from '../../middleware/validate';
import { PRIORITIES, TASK_STATUSES } from './tasks.types';

export const listTasksQuery = z.object({
  date: workDateString.optional(),
});

export const updateStatusBody = z.object({
  status: z.enum(['IN_PROGRESS', 'COMPLETED']),
});

const id = z.number().int().positive();
const assigneeIds = z.array(id).min(1).max(200);

const taskFields = {
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(4000),
  /** One person (older apps). Use `assigneeIds` and/or `teamId`. */
  assigneeId: id,
  /** Everyone who should do the task. */
  assigneeIds,
  /** Assign to a team: its current members join `assigneeIds`. */
  teamId: id,
  priority: z.enum(PRIORITIES),
  dueDate: workDateString,
  dueTime: timeString,
  notify: z.boolean(),
};

const hasAssignees = (v: { assigneeId?: number; assigneeIds?: number[]; teamId?: number }) =>
  v.assigneeId !== undefined || (v.assigneeIds?.length ?? 0) > 0 || v.teamId !== undefined;

export const createTaskBody = z
  .object({
    title: taskFields.title,
    description: taskFields.description.default(''),
    assigneeId: taskFields.assigneeId.optional(),
    assigneeIds: taskFields.assigneeIds.optional(),
    teamId: taskFields.teamId.optional(),
    priority: taskFields.priority,
    dueDate: taskFields.dueDate,
    dueTime: taskFields.dueTime,
    notify: taskFields.notify.default(false),
  })
  .refine(hasAssignees, { message: 'choose at least one assignee or a team', path: ['assigneeIds'] });

export const updateTaskBody = z
  .object({
    title: taskFields.title.optional(),
    description: taskFields.description.optional(),
    assigneeId: taskFields.assigneeId.optional(),
    assigneeIds: taskFields.assigneeIds.optional(),
    /** A team replaces the assignees with its members (plus any `assigneeIds`); null unlinks the team. */
    teamId: taskFields.teamId.nullable().optional(),
    priority: taskFields.priority.optional(),
    dueDate: taskFields.dueDate.optional(),
    dueTime: taskFields.dueTime.optional(),
    notify: taskFields.notify.optional(),
  })
  .refine((v) => Object.entries(v).some(([k, x]) => k !== 'notify' && x !== undefined), {
    message: 'At least one field must be provided',
  });

export const adminListQuery = z.object({
  status: z.enum(TASK_STATUSES).optional(),
  assigneeId: z.coerce.number().int().positive().optional(),
  teamId: z.coerce.number().int().positive().optional(),
  officeId: z.coerce.number().int().positive().optional(),
  date: workDateString.optional(),
  /** `PENDING`: only tasks with a part waiting for approval. */
  review: z.enum(['PENDING']).optional(),
  ...paginationQuery,
});

/**
 * An admin's decision on one person's part: approve it, send it back (with a note saying what to fix), or hand it
 * to someone else.
 */
export const reviewTaskBody = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('APPROVE'), userId: z.number().int().positive() }),
  z.object({
    decision: z.literal('SEND_BACK'),
    userId: z.number().int().positive(),
    note: z.string().trim().min(1, 'Say what needs to change').max(500),
  }),
  z.object({
    decision: z.literal('REASSIGN'),
    userId: z.number().int().positive(),
    toUserId: z.number().int().positive(),
    note: z
      .string()
      .trim()
      .max(500)
      .nullish()
      .transform((v) => (v ? v : null)),
  }),
]);

export type ReviewTaskInput = z.infer<typeof reviewTaskBody>;

export const statsQuery = z.object({
  officeId: z.coerce.number().int().positive().optional(),
});

export type CreateTaskInput = z.infer<typeof createTaskBody>;
export type UpdateTaskInput = z.infer<typeof updateTaskBody>;
export type AdminListQuery = z.infer<typeof adminListQuery>;
