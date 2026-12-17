import fs from 'node:fs';
import path from 'node:path';
import { fromDateColumn, withTransaction } from '../../db/pool';
import { safeFileName } from '../../middleware/upload';
import { pushService } from '../../services/push.service';
import { realtime } from '../../services/realtime.service';
import { storage } from '../../services/storage.service';
import { AppError } from '../../utils/AppError';
import type { Paginated } from '../../utils/apiResponse';
import { logger } from '../../utils/logger';
import {
  addDaysToWorkDate,
  combineWorkDateAndTime,
  nowUtc,
  toLocalTime,
  todayWorkDate,
} from '../../utils/time';
import { isAdminRole, type AuthUser } from '../auth/auth.types';
import { adminIdsForOffice, officeFilter, outsideScope, scopeOf } from '../offices/office-scope';
import { findUserById, listActiveUsers } from '../users/users.repository';
import { requireAssignableEmployees, teamMemberIds } from '../teams/teams.service';
import { toAttachmentDto, toTaskDetail, toTaskSummary, toTaskSummaryWithAssignee } from './tasks.mapper';
import * as repo from './tasks.repository';
import type { AdminListQuery, CreateTaskInput, ReviewTaskInput, UpdateTaskInput } from './tasks.schemas';
import type {
  AttachmentDto,
  TaskDetail,
  TaskStatus,
  TaskSummary,
  TaskSummaryWithAssignee,
} from './tasks.types';

/*
 * A task has one or more assignees. Each assignee moves their own part TODO → IN_PROGRESS → COMPLETED; the task
 * itself is COMPLETED once everyone has finished. Admins see the roll-up with per-person progress; employees see
 * their own part.
 */

/**
 * Allowed assignee status moves. CARRIED_OVER behaves like TODO on its new date. COMPLETED → IN_PROGRESS reopens
 * a part marked done by mistake (e.g. to add the right proof).
 */
const TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  TODO: ['IN_PROGRESS'],
  CARRIED_OVER: ['IN_PROGRESS'],
  IN_PROGRESS: ['COMPLETED'],
  COMPLETED: ['IN_PROGRESS'],
};

const notFound = () => AppError.notFound('Task not found');

async function loadTask(taskId: number): Promise<repo.TaskRow> {
  const task = await repo.findTaskById(taskId);
  if (!task) throw notFound();
  return task;
}

/** The roll-up view, with every assignee. */
async function adminDetail(taskId: number): Promise<TaskDetail> {
  const [task, assignees, attachments] = await Promise.all([
    loadTask(taskId),
    repo.listAssignees([taskId]),
    repo.listAttachments(taskId),
  ]);
  return toTaskDetail(task, assignees.get(taskId) ?? [], attachments);
}

/** The task as one assignee sees it (their own status and due date), with everyone's progress. */
async function assigneeDetail(taskId: number, userId: number): Promise<TaskDetail> {
  const [task, assignees, attachments] = await Promise.all([
    repo.findAssignment(taskId, userId),
    repo.listAssignees([taskId]),
    repo.listAttachments(taskId),
  ]);
  if (!task) throw notFound();
  return toTaskDetail(task, assignees.get(taskId) ?? [], attachments);
}

/** Emits `task:updated` with the roll-up of each task. */
async function emitTasksChanged(taskIds: number[]): Promise<void> {
  const [rows, assignees] = await Promise.all([
    Promise.all(taskIds.map((id) => repo.findTaskById(id))),
    repo.listAssignees(taskIds),
  ]);
  realtime.tasksChanged(
    rows.filter((r) => r !== null).map((r) => toTaskSummaryWithAssignee(r, assignees.get(r.TaskId) ?? [])),
  );
}

// ---------- Employee ----------

export async function listForDate(
  userId: number,
  date: string = todayWorkDate(),
): Promise<{ date: string; completed: number; total: number; items: TaskSummary[] }> {
  const rows = await repo.listTasksForAssigneeOnDate(userId, date);
  return {
    date,
    completed: rows.filter((r) => r.Status === 'COMPLETED').length,
    total: rows.length,
    items: rows.map(toTaskSummary),
  };
}

/**
 * An assignee (employee, or an admin given a task by the super admin) sees their own part; otherwise admins may
 * view tasks in their scope.
 */
export async function getTask(user: AuthUser, taskId: number): Promise<TaskDetail> {
  if (isAdminRole(user.role)) {
    if (await repo.findAssignment(taskId, user.id)) return assigneeDetail(taskId, user.id);
    await loadTask(taskId);
    await assertTaskInScope(user, taskId);
    return adminDetail(taskId);
  }
  await assertOwnTask(user, taskId);
  return assigneeDetail(taskId, user.id);
}

/** Throws NOT_FOUND / FORBIDDEN unless the employee is one of the task's assignees. */
export async function assertOwnTask(user: AuthUser, taskId: number): Promise<repo.TaskRow> {
  const own = await repo.findAssignment(taskId, user.id);
  if (own) return own;
  await loadTask(taskId);
  throw AppError.forbidden('You can only modify your own tasks');
}

export async function updateStatus(user: AuthUser, taskId: number, status: TaskStatus): Promise<TaskDetail> {
  const own = await assertOwnTask(user, taskId);
  if (own.Status === 'COMPLETED' && own.ReviewStatus === 'APPROVED') {
    throw new AppError(409, 'ALREADY_APPROVED', 'This task was approved, so it can no longer be reopened');
  }
  if (!TRANSITIONS[own.Status].includes(status)) {
    throw AppError.validation(`A ${own.Status} task cannot be moved to ${status}`, {
      fields: [
        {
          field: 'status',
          message: `allowed from ${own.Status}: ${TRANSITIONS[own.Status].join(', ') || 'none'}`,
        },
      ],
      currentStatus: own.Status,
    });
  }
  const completedUtc = status === 'COMPLETED' ? nowUtc() : null;
  const changed = await withTransaction(async (tx) => {
    const ok = await repo.transitionAssignment(taskId, user.id, own.Status, status, completedUtc, tx);
    if (ok) await repo.refreshRollup(taskId, tx);
    return ok;
  });
  if (!changed) {
    throw AppError.validation('The task was changed by someone else; reload and try again', {
      fields: [{ field: 'status', message: 'stale status' }],
    });
  }
  await emitTasksChanged([taskId]);
  if (status === 'COMPLETED') void askForApproval(user, taskId, own.Title);
  return assigneeDetail(taskId, user.id);
}

/**
 * Who approves a person's finished part: an employee's office admins (and the super admin); for an admin given a
 * task, the super admin.
 */
async function reviewersOf(userId: number): Promise<number[]> {
  const person = await findUserById(userId);
  if (!person) return [];
  if (person.Role === 'EMPLOYEE') return adminIdsForOffice(person.OfficeId);
  return (await listActiveUsers('SUPER_ADMIN')).map((u) => u.UserId);
}

async function askForApproval(user: AuthUser, taskId: number, title: string): Promise<void> {
  try {
    const [reviewers, person] = await Promise.all([reviewersOf(user.id), findUserById(user.id)]);
    const to = reviewers.filter((id) => id !== user.id);
    if (to.length === 0) return;
    await pushService.notifyUsers(to, {
      title: 'Task awaiting approval',
      body: `${person?.Name ?? 'Someone'} finished "${title}"`,
      data: { type: 'TASK_REVIEW', taskId: String(taskId) },
    });
  } catch (err) {
    logger.error({ err, taskId }, 'Could not ask for task approval');
  }
}

/**
 * An admin's decision on one person's finished part: APPROVE it; SEND_BACK to IN_PROGRESS with a note of what to
 * fix; or REASSIGN the part to someone else (at any time before it is approved), who starts at TODO.
 */
export async function reviewTask(
  actor: AuthUser,
  taskId: number,
  input: ReviewTaskInput,
): Promise<TaskDetail> {
  const task = await loadTask(taskId);
  await assertTaskInScope(actor, taskId);
  const part = await repo.findAssignment(taskId, input.userId);
  if (!part) {
    throw AppError.validation('That person is not on this task', {
      fields: [{ field: 'userId', message: 'not an assignee of this task' }],
    });
  }
  const notWaiting = () =>
    new AppError(
      409,
      'NOT_AWAITING_APPROVAL',
      'This part is not waiting for approval (it may have changed)',
      {
        status: part.Status,
        reviewStatus: part.ReviewStatus,
      },
    );

  if (input.decision === 'APPROVE') {
    if (!(await withTransaction((tx) => repo.approveAssignment(taskId, input.userId, actor.id, tx)))) {
      throw notWaiting();
    }
    notifyAssignees([input.userId], taskId, task.Title, 'Task approved');
  } else if (input.decision === 'SEND_BACK') {
    const sent = await withTransaction((tx) =>
      repo.sendBackAssignment(taskId, input.userId, actor.id, input.note, tx),
    );
    if (!sent) throw notWaiting();
    void pushService.notifyUsers([input.userId], {
      title: 'Task sent back',
      body: `${task.Title}: ${input.note}`,
      data: { type: 'TASK', taskId: String(taskId) },
    });
  } else {
    if (part.Status === 'COMPLETED' && part.ReviewStatus !== 'PENDING') {
      throw AppError.validation('An approved part cannot be reassigned', {
        fields: [{ field: 'userId', message: 'already approved' }],
      });
    }
    if (input.toUserId === input.userId || (await repo.findAssignment(taskId, input.toUserId))) {
      throw AppError.validation('That person is already on this task', {
        fields: [{ field: 'toUserId', message: 'already an assignee' }],
      });
    }
    await requireAssignableEmployees([input.toUserId], await scopeOf(actor), 'toUserId', {
      allowAdmins: actor.role === 'SUPER_ADMIN',
    });
    // Same time of day; today if the original day has passed.
    const today = todayWorkDate();
    const partDate = fromDateColumn(part.DueWorkDate);
    const due =
      partDate >= today
        ? { dueUtc: part.DueUtc, dueWorkDate: partDate }
        : { dueUtc: combineWorkDateAndTime(today, toLocalTime(part.DueUtc)), dueWorkDate: today };
    await withTransaction((tx) => repo.reassignAssignment(taskId, input.userId, input.toUserId, due, tx));
    await notifyRemoved([input.userId], taskId, task.Title, actor, input.note);
    await notifyAssigned([input.toUserId], taskId, task.Title, actor, due, 'Task reassigned to you');
  }
  await emitTasksChanged([taskId]);
  return adminDetail(taskId);
}

export async function addAttachment(
  user: AuthUser,
  taskId: number,
  file: Express.Multer.File,
): Promise<AttachmentDto> {
  try {
    await assertOwnTask(user, taskId);
    const key = await storage.saveFromTemp(file.path, path.extname(file.originalname));
    try {
      const row = await repo.insertAttachment({
        TaskId: taskId,
        FileName: safeFileName(file.originalname),
        StoredPath: key,
        MimeType: file.mimetype.toLowerCase() === 'image/jpg' ? 'image/jpeg' : file.mimetype.toLowerCase(),
        SizeBytes: file.size,
        UploadedBy: user.id,
        UploadedUtc: nowUtc(),
      });
      await emitTasksChanged([taskId]);
      return toAttachmentDto(row);
    } catch (err) {
      await storage.remove(key).catch(() => undefined);
      throw err;
    }
  } finally {
    // No-op once the temp file has been moved into storage.
    await fs.promises.rm(file.path, { force: true }).catch(() => undefined);
  }
}

export async function openAttachment(user: AuthUser, attachmentId: number) {
  const attachment = await repo.findAttachmentFor(attachmentId, user.id);
  if (!attachment) throw AppError.notFound('File not found');
  const allowed = isAdminRole(user.role) || attachment.IsAssignee || attachment.UploadedBy === user.id;
  if (!allowed) throw AppError.forbidden('You do not have access to this file');
  try {
    const { stream, size } = await storage.open(attachment.StoredPath);
    return { stream, size, fileName: attachment.FileName, mimeType: attachment.MimeType };
  } catch (err) {
    logger.error({ err, attachmentId }, 'Attachment missing from storage');
    throw AppError.notFound('File not found');
  }
}

// ---------- Admin ----------

/**
 * The tasks an admin manages: those with an assignee in their offices (narrowed to `officeId` when given). Tasks
 * given to admins are managed by the super admin only.
 */
async function taskScope(actor: AuthUser, officeId?: number): Promise<repo.TaskScope> {
  return {
    officeIds: officeFilter(await scopeOf(actor), officeId),
    employeeTasksOnly: actor.role !== 'SUPER_ADMIN',
  };
}

/** Forbidden unless the task is one the admin manages. */
async function assertTaskInScope(actor: AuthUser, taskId: number): Promise<void> {
  if (!(await repo.taskInScope(taskId, await taskScope(actor)))) throw outsideScope();
}

/** Everyone the task should go to: the listed people plus the team's members, checked against the admin's offices. */
async function resolveAssignees(
  actor: AuthUser,
  input: { assigneeId?: number; assigneeIds?: number[]; teamId?: number | null },
): Promise<number[]> {
  const ids = [...(input.assigneeIds ?? []), ...(input.assigneeId !== undefined ? [input.assigneeId] : [])];
  const team = input.teamId ? await teamMemberIds(actor, input.teamId) : [];
  const all = [...new Set([...ids, ...team])];
  if (all.length === 0) {
    throw AppError.validation('Choose at least one assignee', {
      fields: [
        { field: 'assigneeIds', message: input.teamId ? 'the team has no active members' : 'is empty' },
      ],
    });
  }
  // Only the super admin gives tasks to admins.
  return requireAssignableEmployees(all, await scopeOf(actor), input.teamId ? 'teamId' : 'assigneeIds', {
    allowAdmins: actor.role === 'SUPER_ADMIN',
  });
}

function notifyAssignees(userIds: number[], taskId: number, title: string, heading: string): void {
  if (userIds.length === 0) return;
  void pushService.notifyUsers(userIds, {
    title: heading,
    body: title,
    data: { type: 'TASK', taskId: String(taskId) },
  });
}

/** "today at 17:00", "tomorrow at 09:30", "on 2026-12-24 at 17:00". */
function dueText(dueUtc: Date, dueWorkDate: string): string {
  const today = todayWorkDate();
  const day =
    dueWorkDate === today
      ? 'today'
      : dueWorkDate === addDaysToWorkDate(today, 1)
        ? 'tomorrow'
        : `on ${dueWorkDate}`;
  return `${day} at ${toLocalTime(dueUtc)}`;
}

async function actorName(actor: AuthUser): Promise<string | null> {
  return (await findUserById(actor.id).catch(() => null))?.Name ?? null;
}

/**
 * Tells people a task is now theirs: "Inspect hub" · due today at 17:00 · from Sarah Lim. The push is not awaited;
 * the assigner's name is looked up first so the message is complete.
 */
async function notifyAssigned(
  userIds: number[],
  taskId: number,
  title: string,
  actor: AuthUser,
  due: { dueUtc: Date; dueWorkDate: string },
  heading = 'New task assigned',
): Promise<void> {
  if (userIds.length === 0) return;
  const from = await actorName(actor);
  void pushService.notifyUsers(userIds, {
    title: heading,
    body: `"${title}" · due ${dueText(due.dueUtc, due.dueWorkDate)}${from ? ` · from ${from}` : ''}`,
    data: { type: 'TASK', taskId: String(taskId) },
  });
}

/** Tells people a task was taken off them. */
async function notifyRemoved(
  userIds: number[],
  taskId: number,
  title: string,
  actor: AuthUser,
  note?: string | null,
) {
  if (userIds.length === 0) return;
  const by = await actorName(actor);
  void pushService.notifyUsers(userIds, {
    title: 'Task reassigned',
    body: note
      ? `"${title}": ${note}`
      : `"${title}" was given to someone else${by ? ` by ${by}` : ''}. You don't need to do it.`,
    data: { type: 'TASK_REASSIGNED', taskId: String(taskId) },
  });
}

export async function createTask(actor: AuthUser, input: CreateTaskInput): Promise<TaskDetail> {
  const assignees = await resolveAssignees(actor, input);
  const taskId = await withTransaction((tx) =>
    repo.insertTask(
      {
        title: input.title,
        description: input.description,
        createdBy: actor.id,
        priority: input.priority,
        dueUtc: combineWorkDateAndTime(input.dueDate, input.dueTime),
        dueWorkDate: input.dueDate,
        teamId: input.teamId ?? null,
      },
      assignees,
      tx,
    ),
  );
  // Assignees always hear about a new task; `notify` is accepted for older clients but ignored.
  await notifyAssigned(assignees, taskId, input.title, actor, {
    dueUtc: combineWorkDateAndTime(input.dueDate, input.dueTime),
    dueWorkDate: input.dueDate,
  });
  await emitTasksChanged([taskId]);
  return adminDetail(taskId);
}

export async function listForAdmin(
  actor: AuthUser,
  query: AdminListQuery,
): Promise<Paginated<TaskSummaryWithAssignee>> {
  const { page, pageSize, officeId, review, ...filter } = query;
  const scope = await taskScope(actor, officeId);
  const { rows, total } = await repo.listTasksForAdmin(
    { ...filter, awaitingApproval: review === 'PENDING', scope },
    page,
    pageSize,
  );
  const assignees = await repo.listAssignees(rows.map((r) => r.TaskId));
  return {
    items: rows.map((r) => toTaskSummaryWithAssignee(r, assignees.get(r.TaskId) ?? [])),
    page,
    pageSize,
    total,
  };
}

export async function stats(
  actor: AuthUser,
  officeId?: number,
): Promise<{ pending: number; completed: number; awaitingApproval: number }> {
  return repo.taskStats(await taskScope(actor, officeId));
}

export async function updateTask(
  actor: AuthUser,
  taskId: number,
  input: UpdateTaskInput,
): Promise<TaskDetail> {
  const task = await loadTask(taskId);
  await assertTaskInScope(actor, taskId);

  // `teamId: null` on its own only unlinks the team; the people stay.
  const reassigning =
    input.assigneeId !== undefined ||
    input.assigneeIds !== undefined ||
    (input.teamId !== undefined && input.teamId !== null);
  const assignees = reassigning
    ? await resolveAssignees(actor, {
        assigneeId: input.assigneeId,
        assigneeIds: input.assigneeIds,
        teamId: input.teamId,
      })
    : undefined;

  const changes: repo.TaskUpdate = {
    title: input.title,
    description: input.description,
    priority: input.priority,
  };
  // A new set of people without a team unlinks the team; a team links it.
  if (input.teamId !== undefined) changes.teamId = input.teamId;
  else if (reassigning) changes.teamId = null;
  if (input.dueDate !== undefined || input.dueTime !== undefined) {
    // A partial change keeps the other half of the existing due date/time.
    const dueDate = input.dueDate ?? fromDateColumn(task.DueWorkDate);
    const dueTime = input.dueTime ?? toLocalTime(task.DueUtc);
    changes.dueUtc = combineWorkDateAndTime(dueDate, dueTime);
    changes.dueWorkDate = dueDate;
  }

  const before = assignees
    ? ((await repo.listAssignees([taskId])).get(taskId) ?? []).map((a) => a.UserId)
    : [];
  const added = await withTransaction(async (tx): Promise<number[]> => {
    await repo.updateTask(taskId, changes, tx);
    return assignees ? repo.setAssignees(taskId, assignees, tx) : [];
  });

  const updated = await adminDetail(taskId);
  // New assignees are always told; everyone else hears about edits only with `notify: true`.
  await notifyAssigned(added, taskId, updated.title, actor, {
    dueUtc: changes.dueUtc ?? task.DueUtc,
    dueWorkDate: changes.dueWorkDate ?? fromDateColumn(task.DueWorkDate),
  });
  const current = new Set(updated.assignees.map((a) => a.id));
  await notifyRemoved(
    before.filter((id) => !current.has(id)),
    taskId,
    updated.title,
    actor,
  );
  if (input.notify) {
    const others = updated.assignees.map((a) => a.id).filter((id) => !added.includes(id));
    notifyAssignees(others, taskId, updated.title, 'Task updated');
  }
  await emitTasksChanged([taskId]);
  return updated;
}

export async function deleteTask(actor: AuthUser, taskId: number): Promise<void> {
  const task = await loadTask(taskId);
  await assertTaskInScope(actor, taskId);
  const assignees = (await repo.listAssignees([taskId])).get(taskId) ?? [];
  const keys = await withTransaction((tx) => repo.deleteTask(taskId, tx));
  await Promise.all(
    keys.map((key) =>
      storage
        .remove(key)
        .catch((err: unknown) => logger.warn({ err, key }, 'Failed to delete attachment file')),
    ),
  );
  realtime.tasksChanged([{ ...toTaskSummaryWithAssignee(task, assignees), deleted: true }]);
}
