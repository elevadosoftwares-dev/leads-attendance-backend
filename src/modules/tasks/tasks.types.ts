import type { Role } from '../auth/auth.types';

export const TASK_STATUSES = ['TODO', 'IN_PROGRESS', 'COMPLETED', 'CARRIED_OVER'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const PRIORITIES = ['LOW', 'MEDIUM', 'HIGH'] as const;
export type Priority = (typeof PRIORITIES)[number];

/**
 * For an employee, `status` and `dueUtc` are their own part of the task. For admins they are the roll-up:
 * COMPLETED once every assignee has finished, IN_PROGRESS once anyone has started.
 */
export interface TaskSummary {
  id: number;
  title: string;
  priority: Priority;
  status: TaskStatus;
  dueUtc: string;
  attachmentCount: number;
}

export interface AttachmentDto {
  id: number;
  fileName: string;
  url: string;
  mimeType: string;
  sizeBytes: number;
  uploadedUtc: string;
}

export interface PersonRef {
  id: number;
  name: string;
  initials: string;
}

/** One assignee's progress on a task. */
export interface TaskAssigneeDto extends PersonRef {
  /** EMPLOYEE, or ADMIN for a task the super admin gave to an admin. */
  role: Role;
  status: TaskStatus;
  dueUtc: string;
  completedUtc: string | null;
}

export interface TaskSummaryWithAssignee extends TaskSummary {
  /** The first assignee (alphabetically). Kept for older apps; use `assignees`. */
  assignee: PersonRef;
  assignees: TaskAssigneeDto[];
  /** The team the task was assigned through, if any. */
  team: { id: number; name: string } | null;
  progress: { completed: number; total: number };
}

export interface TaskDetail extends TaskSummaryWithAssignee {
  description: string;
  createdBy: { id: number; name: string };
  completedUtc: string | null;
  attachments: AttachmentDto[];
}
