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
  /**
   * The assignee's own part only (null on admin roll-ups): PENDING after they mark it done, until their admin
   * approves it (APPROVED). Null otherwise, including parts finished before approvals existed.
   */
  reviewStatus: 'PENDING' | 'APPROVED' | null;
  /** Why the admin sent the part back, until it is marked done again. */
  reviewNote: string | null;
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
  /** PENDING: marked done, waiting for an admin to approve; APPROVED; null otherwise. */
  reviewStatus: 'PENDING' | 'APPROVED' | null;
  /** The note of the last send-back, until the part is marked done again. */
  reviewNote: string | null;
  /** Who last approved or sent back the part, and when. */
  reviewedBy: { id: number; name: string } | null;
  reviewedUtc: string | null;
}

export interface TaskSummaryWithAssignee extends TaskSummary {
  /** The first assignee (alphabetically). Kept for older apps; use `assignees`. */
  assignee: PersonRef;
  assignees: TaskAssigneeDto[];
  /** The team the task was assigned through, if any. */
  team: { id: number; name: string } | null;
  /** `completed` counts approved parts only. */
  progress: { completed: number; total: number };
  /** Parts marked done and waiting for an admin's approval. */
  awaitingApproval: number;
}

export interface TaskDetail extends TaskSummaryWithAssignee {
  description: string;
  createdBy: { id: number; name: string };
  completedUtc: string | null;
  attachments: AttachmentDto[];
}
