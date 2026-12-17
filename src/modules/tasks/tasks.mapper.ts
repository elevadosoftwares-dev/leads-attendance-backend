import { env } from '../../config/env';
import { initialsOf } from '../../utils/format';
import { isoUtc } from '../../utils/time';
import type { AssigneeRow, AttachmentRow, TaskRow } from './tasks.repository';
import type {
  AttachmentDto,
  PersonRef,
  TaskAssigneeDto,
  TaskDetail,
  TaskSummary,
  TaskSummaryWithAssignee,
} from './tasks.types';

export function toTaskSummary(row: TaskRow): TaskSummary {
  return {
    id: row.TaskId,
    title: row.Title,
    priority: row.Priority,
    status: row.Status,
    dueUtc: isoUtc(row.DueUtc),
    attachmentCount: row.AttachmentCount,
    reviewStatus: row.ReviewStatus ?? null,
    reviewNote: row.ReviewNote ?? null,
  };
}

const person = (id: number, name: string): PersonRef => ({ id, name, initials: initialsOf(name) });

export function toAssigneeDto(row: AssigneeRow): TaskAssigneeDto {
  return {
    ...person(row.UserId, row.Name),
    role: row.Role,
    status: row.Status,
    dueUtc: isoUtc(row.DueUtc),
    completedUtc: isoUtc(row.CompletedUtc),
    reviewStatus: row.ReviewStatus ?? null,
    reviewNote: row.ReviewNote ?? null,
    reviewedBy:
      row.ReviewedBy !== null && row.ReviewedBy !== undefined
        ? { id: row.ReviewedBy, name: row.ReviewedByName ?? '' }
        : null,
    reviewedUtc: isoUtc(row.ReviewedUtc ?? null),
  };
}

/** Finished and approved (or finished before approvals existed). */
export const isApproved = (a: { status: string; reviewStatus: string | null }) =>
  a.status === 'COMPLETED' && a.reviewStatus !== 'PENDING';

export function toTaskSummaryWithAssignee(row: TaskRow, assignees: AssigneeRow[]): TaskSummaryWithAssignee {
  const list = assignees.map(toAssigneeDto);
  const first = list[0];
  return {
    ...toTaskSummary(row),
    assignee: first ? person(first.id, first.name) : person(0, 'Unassigned'),
    assignees: list,
    team: row.TeamId !== null && row.TeamName !== null ? { id: row.TeamId, name: row.TeamName } : null,
    progress: { completed: list.filter(isApproved).length, total: list.length },
    awaitingApproval: list.filter((a) => a.reviewStatus === 'PENDING').length,
  };
}

export function attachmentUrl(attachmentId: number): string {
  return `${env.PUBLIC_BASE_URL}/api/v1/files/${attachmentId}`;
}

export function toAttachmentDto(row: AttachmentRow): AttachmentDto {
  return {
    id: row.AttachmentId,
    fileName: row.FileName,
    url: attachmentUrl(row.AttachmentId),
    mimeType: row.MimeType,
    sizeBytes: Number(row.SizeBytes),
    uploadedUtc: isoUtc(row.UploadedUtc),
  };
}

export function toTaskDetail(
  row: TaskRow,
  assignees: AssigneeRow[],
  attachments: AttachmentRow[],
): TaskDetail {
  return {
    ...toTaskSummaryWithAssignee(row, assignees),
    description: row.Description,
    createdBy: { id: row.CreatedBy, name: row.CreatedByName },
    completedUtc: isoUtc(row.CompletedUtc),
    attachments: attachments.map(toAttachmentDto),
  };
}
