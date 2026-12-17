import { bindIntList, createRequest, dateParam, sql, type Queryable } from '../../db/pool';
import type { Role } from '../auth/auth.types';
import { officeClause } from '../offices/office-scope';
import type { Priority, TaskStatus } from './tasks.types';

/**
 * A task as one row. From `findTaskById` / admin lists, Status, DueUtc and CompletedUtc are the task's roll-up;
 * from the per-assignee queries (`listTasksForAssigneeOnDate`, `findAssignment`) they are that person's part.
 */
export interface TaskRow {
  TaskId: number;
  Title: string;
  Description: string;
  CreatedBy: number;
  CreatedByName: string;
  Priority: Priority;
  Status: TaskStatus;
  DueUtc: Date;
  DueWorkDate: Date;
  CompletedUtc: Date | null;
  AttachmentCount: number;
  TeamId: number | null;
  TeamName: string | null;
  /** Per-assignee rows only (null on the roll-up): PENDING once marked done until an admin approves it. */
  ReviewStatus: ReviewStatus | null;
  /** Why an admin sent the part back (until it is marked done again). */
  ReviewNote: string | null;
}

/** A finished part waits for approval (PENDING) until an admin approves it (APPROVED). */
export type ReviewStatus = 'PENDING' | 'APPROVED';

export interface AssigneeRow {
  TaskId: number;
  UserId: number;
  Name: string;
  Role: Role;
  Status: TaskStatus;
  DueUtc: Date;
  DueWorkDate: Date;
  CompletedUtc: Date | null;
  ReviewStatus: ReviewStatus | null;
  ReviewNote: string | null;
  ReviewedBy: number | null;
  ReviewedByName: string | null;
  ReviewedUtc: Date | null;
}

export interface AttachmentRow {
  AttachmentId: number;
  TaskId: number;
  FileName: string;
  StoredPath: string;
  MimeType: string;
  SizeBytes: number;
  UploadedBy: number;
  UploadedUtc: Date;
}

const COMMON_COLUMNS = `t.TaskId, t.Title, t.Description, t.CreatedBy, c.Name AS CreatedByName, t.Priority,
         t.TeamId, tm.Name AS TeamName,
         (SELECT COUNT(*) FROM dbo.TaskAttachments x WHERE x.TaskId = t.TaskId) AS AttachmentCount`;

/** The task with its roll-up status and original due date. */
const TASK_SELECT = `
  SELECT ${COMMON_COLUMNS}, t.Status, t.DueUtc, t.DueWorkDate, t.CompletedUtc,
         CAST(NULL AS NVARCHAR(10)) AS ReviewStatus, CAST(NULL AS NVARCHAR(500)) AS ReviewNote
    FROM dbo.Tasks t
    JOIN dbo.Users c ON c.UserId = t.CreatedBy
    LEFT JOIN dbo.Teams tm ON tm.TeamId = t.TeamId`;

/** The task as one assignee sees it: their own status and due date. */
const ASSIGNMENT_SELECT = `
  SELECT ${COMMON_COLUMNS}, ta.Status, ta.DueUtc, ta.DueWorkDate, ta.CompletedUtc, ta.ReviewStatus, ta.ReviewNote
    FROM dbo.TaskAssignees ta
    JOIN dbo.Tasks t ON t.TaskId = ta.TaskId
    JOIN dbo.Users c ON c.UserId = t.CreatedBy
    LEFT JOIN dbo.Teams tm ON tm.TeamId = t.TeamId`;

/** IN_PROGRESS first, then TODO / CARRIED_OVER by due time, then COMPLETED. */
const DAY_ORDER = `
  ORDER BY CASE ta.Status WHEN N'IN_PROGRESS' THEN 0 WHEN N'COMPLETED' THEN 2 ELSE 1 END, ta.DueUtc, t.TaskId`;

/**
 * Which tasks an admin may see and manage. The super admin sees every task; an admin sees tasks with an assignee
 * based in their offices, except tasks given to admins (`employeeTasksOnly`), which only the super admin manages.
 */
export interface TaskScope {
  /** Null: every office. */
  officeIds: number[] | null;
  /** Leave out tasks that have an admin among their assignees. */
  employeeTasksOnly: boolean;
}

/** SQL for "task t is in the scope". */
function taskScopeClause(request: sql.Request, scope: TaskScope): string {
  const parts: string[] = [];
  if (scope.officeIds !== null) {
    parts.push(`EXISTS (SELECT 1 FROM dbo.TaskAssignees sa JOIN dbo.Users su ON su.UserId = sa.UserId
                   WHERE sa.TaskId = t.TaskId AND ${officeClause(request, 'su.OfficeId', scope.officeIds)})`);
  }
  if (scope.employeeTasksOnly) {
    parts.push(`NOT EXISTS (SELECT 1 FROM dbo.TaskAssignees xa JOIN dbo.Users xu ON xu.UserId = xa.UserId
                   WHERE xa.TaskId = t.TaskId AND xu.Role <> N'EMPLOYEE')`);
  }
  return parts.length > 0 ? parts.join(' AND ') : '1 = 1';
}

export async function listTasksForAssigneeOnDate(
  userId: number,
  workDate: string,
  db?: Queryable,
): Promise<TaskRow[]> {
  const request = await createRequest(db);
  const result = await request
    .input('userId', sql.Int, userId)
    .input('date', sql.Date, dateParam(workDate))
    .query<TaskRow>(`${ASSIGNMENT_SELECT} WHERE ta.UserId = @userId AND ta.DueWorkDate = @date ${DAY_ORDER}`);
  return result.recordset;
}

export async function findTaskById(taskId: number, db?: Queryable): Promise<TaskRow | null> {
  const request = await createRequest(db);
  const result = await request
    .input('taskId', sql.Int, taskId)
    .query<TaskRow>(`${TASK_SELECT} WHERE t.TaskId = @taskId`);
  return result.recordset[0] ?? null;
}

/** The task as `userId` sees it, or null when they are not an assignee. */
export async function findAssignment(
  taskId: number,
  userId: number,
  db?: Queryable,
): Promise<TaskRow | null> {
  const request = await createRequest(db);
  const result = await request
    .input('taskId', sql.Int, taskId)
    .input('userId', sql.Int, userId)
    .query<TaskRow>(`${ASSIGNMENT_SELECT} WHERE ta.TaskId = @taskId AND ta.UserId = @userId`);
  return result.recordset[0] ?? null;
}

/** Assignees per task, alphabetically. */
export async function listAssignees(taskIds: number[], db?: Queryable): Promise<Map<number, AssigneeRow[]>> {
  const map = new Map<number, AssigneeRow[]>();
  if (taskIds.length === 0) return map;
  const request = await createRequest(db);
  const list = bindIntList(request, 'task', [...new Set(taskIds)]);
  const result = await request.query<AssigneeRow>(
    `SELECT ta.TaskId, ta.UserId, u.Name, u.Role, ta.Status, ta.DueUtc, ta.DueWorkDate, ta.CompletedUtc,
            ta.ReviewStatus, ta.ReviewNote, ta.ReviewedBy, r.Name AS ReviewedByName, ta.ReviewedUtc
       FROM dbo.TaskAssignees ta JOIN dbo.Users u ON u.UserId = ta.UserId
       LEFT JOIN dbo.Users r ON r.UserId = ta.ReviewedBy
      WHERE ta.TaskId IN (${list})
      ORDER BY u.Name, u.UserId`,
  );
  for (const row of result.recordset) {
    const rows = map.get(row.TaskId) ?? [];
    rows.push(row);
    map.set(row.TaskId, rows);
  }
  return map;
}

/** Locks every assignment of the given tasks (UPDLOCK) for the rest of the transaction. */
export async function lockAssignmentsByIds(
  taskIds: number[],
  db: Queryable,
): Promise<Pick<AssigneeRow, 'TaskId' | 'UserId' | 'Status' | 'DueUtc' | 'DueWorkDate'>[]> {
  if (taskIds.length === 0) return [];
  const request = await createRequest(db);
  const list = bindIntList(request, 'id', taskIds);
  const result = await request.query<
    Pick<AssigneeRow, 'TaskId' | 'UserId' | 'Status' | 'DueUtc' | 'DueWorkDate'>
  >(
    `SELECT TaskId, UserId, Status, DueUtc, DueWorkDate
       FROM dbo.TaskAssignees WITH (UPDLOCK, ROWLOCK)
      WHERE TaskId IN (${list})`,
  );
  return result.recordset;
}

/**
 * Recomputes the task's roll-up from its assignees: COMPLETED when all have finished (at the last finish),
 * IN_PROGRESS once anyone has started or finished, CARRIED_OVER when someone's part moved, otherwise TODO.
 * The task's due date becomes the latest of its assignees' due dates.
 */
export async function refreshRollup(taskId: number, db?: Queryable): Promise<void> {
  const request = await createRequest(db);
  await request.input('taskId', sql.Int, taskId).query(
    `WITH s AS (
       SELECT COUNT(*) AS Total,
              -- Done means approved (NULL: finished before approvals existed); waiting for approval counts as started.
              SUM(CASE WHEN Status = N'COMPLETED' AND ISNULL(ReviewStatus, N'APPROVED') = N'APPROVED'
                       THEN 1 ELSE 0 END) AS Done,
              SUM(CASE WHEN Status = N'IN_PROGRESS' OR (Status = N'COMPLETED' AND ReviewStatus = N'PENDING')
                       THEN 1 ELSE 0 END) AS Started,
              SUM(CASE WHEN Status = N'CARRIED_OVER' THEN 1 ELSE 0 END) AS Carried,
              MAX(CASE WHEN Status = N'COMPLETED' THEN CompletedUtc END) AS LastDone,
              MAX(DueUtc) AS LastDueUtc,
              MAX(DueWorkDate) AS LastDueWorkDate
         FROM dbo.TaskAssignees WHERE TaskId = @taskId)
     UPDATE t
        SET Status = CASE WHEN s.Total > 0 AND s.Done = s.Total THEN N'COMPLETED'
                          WHEN s.Started > 0 OR s.Done > 0 THEN N'IN_PROGRESS'
                          WHEN s.Carried > 0 THEN N'CARRIED_OVER'
                          ELSE N'TODO' END,
            CompletedUtc = CASE WHEN s.Total > 0 AND s.Done = s.Total THEN s.LastDone ELSE NULL END,
            -- The task is due when its last part is (a carry-over moves it on).
            DueUtc = COALESCE(s.LastDueUtc, t.DueUtc),
            DueWorkDate = COALESCE(s.LastDueWorkDate, t.DueWorkDate),
            UpdatedUtc = SYSUTCDATETIME()
       FROM dbo.Tasks t CROSS JOIN s
      WHERE t.TaskId = @taskId`,
  );
}

/** Conditional change of one assignee's status; false if it was no longer `fromStatus` (concurrent update). */
export async function transitionAssignment(
  taskId: number,
  userId: number,
  fromStatus: TaskStatus,
  toStatus: TaskStatus,
  completedUtc: Date | null,
  db?: Queryable,
): Promise<boolean> {
  const request = await createRequest(db);
  const result = await request
    .input('taskId', sql.Int, taskId)
    .input('userId', sql.Int, userId)
    .input('from', sql.NVarChar(20), fromStatus)
    .input('to', sql.NVarChar(20), toStatus)
    .input('completedUtc', sql.DateTime2(0), completedUtc)
    .query(
      // Marking it done asks for approval (and clears an earlier send-back note); reopening drops the request.
      `UPDATE dbo.TaskAssignees
          SET Status = @to, CompletedUtc = @completedUtc, UpdatedUtc = SYSUTCDATETIME(),
              ReviewStatus = CASE WHEN @to = N'COMPLETED' THEN N'PENDING' ELSE NULL END,
              ReviewNote = CASE WHEN @to = N'COMPLETED' THEN NULL ELSE ReviewNote END,
              ReviewedBy = CASE WHEN @to = N'COMPLETED' THEN NULL ELSE ReviewedBy END,
              ReviewedUtc = CASE WHEN @to = N'COMPLETED' THEN NULL ELSE ReviewedUtc END
       WHERE TaskId = @taskId AND UserId = @userId AND Status = @from`,
    );
  return result.rowsAffected[0] === 1;
}

/** Approves a part waiting for approval; false if it was not waiting (anymore). */
export async function approveAssignment(
  taskId: number,
  userId: number,
  reviewerId: number,
  db: Queryable,
): Promise<boolean> {
  const request = await createRequest(db);
  const result = await request
    .input('taskId', sql.Int, taskId)
    .input('userId', sql.Int, userId)
    .input('reviewer', sql.Int, reviewerId)
    .query(
      `UPDATE dbo.TaskAssignees
          SET ReviewStatus = N'APPROVED', ReviewedBy = @reviewer, ReviewedUtc = SYSUTCDATETIME(),
              UpdatedUtc = SYSUTCDATETIME()
        WHERE TaskId = @taskId AND UserId = @userId AND Status = N'COMPLETED' AND ReviewStatus = N'PENDING'`,
    );
  if (result.rowsAffected[0] !== 1) return false;
  await refreshRollup(taskId, db);
  return true;
}

/** Sends a part waiting for approval back to IN_PROGRESS with the reviewer's note; false if it was not waiting. */
export async function sendBackAssignment(
  taskId: number,
  userId: number,
  reviewerId: number,
  note: string,
  db: Queryable,
): Promise<boolean> {
  const request = await createRequest(db);
  const result = await request
    .input('taskId', sql.Int, taskId)
    .input('userId', sql.Int, userId)
    .input('reviewer', sql.Int, reviewerId)
    .input('note', sql.NVarChar(500), note)
    .query(
      `UPDATE dbo.TaskAssignees
          SET Status = N'IN_PROGRESS', CompletedUtc = NULL, ReviewStatus = NULL, ReviewNote = @note,
              ReviewedBy = @reviewer, ReviewedUtc = SYSUTCDATETIME(), UpdatedUtc = SYSUTCDATETIME()
        WHERE TaskId = @taskId AND UserId = @userId AND Status = N'COMPLETED' AND ReviewStatus = N'PENDING'`,
    );
  if (result.rowsAffected[0] !== 1) return false;
  await refreshRollup(taskId, db);
  return true;
}

/**
 * Hands one person's part to someone else: the new person starts at TODO with the same due time (moved to
 * `notBefore` if that day has passed), and the old part is removed.
 */
export async function reassignAssignment(
  taskId: number,
  fromUserId: number,
  toUserId: number,
  due: { dueUtc: Date; dueWorkDate: string },
  db: Queryable,
): Promise<void> {
  const request = await createRequest(db);
  await request
    .input('taskId', sql.Int, taskId)
    .input('from', sql.Int, fromUserId)
    .input('to', sql.Int, toUserId)
    .input('dueUtc', sql.DateTime2(0), due.dueUtc)
    .input('dueWorkDate', sql.Date, dateParam(due.dueWorkDate))
    .query(
      `DELETE FROM dbo.TaskAssignees WHERE TaskId = @taskId AND UserId = @from;
       INSERT INTO dbo.TaskAssignees (TaskId, UserId, DueUtc, DueWorkDate) VALUES (@taskId, @to, @dueUtc, @dueWorkDate);`,
    );
  await refreshRollup(taskId, db);
}

/** Unfinished parts due before `beforeDate` (TODO, IN_PROGRESS or CARRIED_OVER), with the person's home office. */
export async function listOverdueAssignments(
  beforeDate: string,
): Promise<
  { TaskId: number; UserId: number; OfficeId: number; Status: TaskStatus; DueUtc: Date; Title: string }[]
> {
  const request = await createRequest();
  const result = await request.input('before', sql.Date, dateParam(beforeDate)).query(
    `SELECT ta.TaskId, ta.UserId, u.OfficeId, ta.Status, ta.DueUtc, t.Title
       FROM dbo.TaskAssignees ta
       JOIN dbo.Users u ON u.UserId = ta.UserId
       JOIN dbo.Tasks t ON t.TaskId = ta.TaskId
      WHERE ta.DueWorkDate < @before AND ta.Status IN (N'TODO', N'IN_PROGRESS', N'CARRIED_OVER')
        AND u.IsActive = 1
      ORDER BY ta.UserId, ta.DueUtc`,
  );
  return result.recordset;
}

/**
 * Rolls an unfinished part on to a later day. Work already started stays IN_PROGRESS; anything else becomes
 * CARRIED_OVER. Only parts still unfinished and still due before `dueWorkDate` are moved.
 */
export async function rollOverAssignment(
  taskId: number,
  userId: number,
  dueUtc: Date,
  dueWorkDate: string,
  db: Queryable,
): Promise<boolean> {
  const request = await createRequest(db);
  const result = await request
    .input('taskId', sql.Int, taskId)
    .input('userId', sql.Int, userId)
    .input('dueUtc', sql.DateTime2(0), dueUtc)
    .input('dueWorkDate', sql.Date, dateParam(dueWorkDate))
    .query(
      `UPDATE dbo.TaskAssignees
          SET Status = CASE WHEN Status = N'IN_PROGRESS' THEN N'IN_PROGRESS' ELSE N'CARRIED_OVER' END,
              DueUtc = @dueUtc, DueWorkDate = @dueWorkDate, UpdatedUtc = SYSUTCDATETIME()
        WHERE TaskId = @taskId AND UserId = @userId AND DueWorkDate < @dueWorkDate
          AND Status IN (N'TODO', N'IN_PROGRESS', N'CARRIED_OVER')`,
    );
  if (result.rowsAffected[0] !== 1) return false;
  await refreshRollup(taskId, db);
  return true;
}

/** Moves one assignee's part to a later date. */
export async function carryOverTask(
  taskId: number,
  userId: number,
  dueUtc: Date,
  dueWorkDate: string,
  db: Queryable,
): Promise<void> {
  const request = await createRequest(db);
  await request
    .input('taskId', sql.Int, taskId)
    .input('userId', sql.Int, userId)
    .input('dueUtc', sql.DateTime2(0), dueUtc)
    .input('dueWorkDate', sql.Date, dateParam(dueWorkDate))
    .query(
      `UPDATE dbo.TaskAssignees
          SET Status = N'CARRIED_OVER', DueUtc = @dueUtc, DueWorkDate = @dueWorkDate, UpdatedUtc = SYSUTCDATETIME()
        WHERE TaskId = @taskId AND UserId = @userId`,
    );
  await refreshRollup(taskId, db);
}

export interface NewTask {
  title: string;
  description: string;
  createdBy: number;
  priority: Priority;
  dueUtc: Date;
  dueWorkDate: string;
  teamId: number | null;
}

export async function insertTask(task: NewTask, assigneeIds: number[], db: Queryable): Promise<number> {
  const request = await createRequest(db);
  const result = await request
    .input('title', sql.NVarChar(200), task.title)
    .input('description', sql.NVarChar(4000), task.description)
    .input('createdBy', sql.Int, task.createdBy)
    .input('priority', sql.NVarChar(10), task.priority)
    .input('dueUtc', sql.DateTime2(0), task.dueUtc)
    .input('dueWorkDate', sql.Date, dateParam(task.dueWorkDate))
    .input('teamId', sql.Int, task.teamId)
    .query<{ TaskId: number }>(
      `INSERT INTO dbo.Tasks (Title, Description, CreatedBy, Priority, DueUtc, DueWorkDate, TeamId)
       OUTPUT INSERTED.TaskId
       VALUES (@title, @description, @createdBy, @priority, @dueUtc, @dueWorkDate, @teamId)`,
    );
  const taskId = result.recordset[0]!.TaskId;
  await addAssignees(taskId, assigneeIds, task.dueUtc, task.dueWorkDate, db);
  return taskId;
}

async function addAssignees(
  taskId: number,
  userIds: number[],
  dueUtc: Date,
  dueWorkDate: string,
  db: Queryable,
): Promise<void> {
  for (const userId of userIds) {
    const request = await createRequest(db);
    await request
      .input('taskId', sql.Int, taskId)
      .input('userId', sql.Int, userId)
      .input('dueUtc', sql.DateTime2(0), dueUtc)
      .input('dueWorkDate', sql.Date, dateParam(dueWorkDate))
      .query(
        `INSERT INTO dbo.TaskAssignees (TaskId, UserId, DueUtc, DueWorkDate)
         VALUES (@taskId, @userId, @dueUtc, @dueWorkDate)`,
      );
  }
}

/**
 * Makes the task's assignees exactly `userIds`: removed people lose their part, new people start at TODO on the
 * task's due date. Returns who was added.
 */
export async function setAssignees(taskId: number, userIds: number[], db: Queryable): Promise<number[]> {
  const current = (await lockAssignmentsByIds([taskId], db)).map((a) => a.UserId);
  const removed = current.filter((id) => !userIds.includes(id));
  const added = userIds.filter((id) => !current.includes(id));
  if (removed.length > 0) {
    const request = await createRequest(db);
    const list = bindIntList(request, 'user', removed);
    await request
      .input('taskId', sql.Int, taskId)
      .query(`DELETE FROM dbo.TaskAssignees WHERE TaskId = @taskId AND UserId IN (${list})`);
  }
  if (added.length > 0) {
    const task = await findTaskById(taskId, db);
    const dueWorkDate = task!.DueWorkDate.toISOString().slice(0, 10);
    await addAssignees(taskId, added, task!.DueUtc, dueWorkDate, db);
  }
  await refreshRollup(taskId, db);
  return added;
}

export type TaskUpdate = Partial<Omit<NewTask, 'createdBy'>>;

export async function updateTask(taskId: number, changes: TaskUpdate, db: Queryable): Promise<void> {
  const request = await createRequest(db);
  const sets: string[] = [];
  const set = (column: string, param: string, type: sql.ISqlType | (() => sql.ISqlType), value: unknown) => {
    request.input(param, type, value);
    sets.push(`${column} = @${param}`);
  };
  if (changes.title !== undefined) set('Title', 'title', sql.NVarChar(200), changes.title);
  if (changes.description !== undefined)
    set('Description', 'description', sql.NVarChar(4000), changes.description);
  if (changes.priority !== undefined) set('Priority', 'priority', sql.NVarChar(10), changes.priority);
  if (changes.dueUtc !== undefined) set('DueUtc', 'dueUtc', sql.DateTime2(0), changes.dueUtc);
  if (changes.dueWorkDate !== undefined)
    set('DueWorkDate', 'dueWorkDate', sql.Date, dateParam(changes.dueWorkDate));
  if (changes.teamId !== undefined) set('TeamId', 'teamId', sql.Int, changes.teamId);
  if (sets.length === 0) return;
  request.input('taskId', sql.Int, taskId);
  await request.query(
    `UPDATE dbo.Tasks SET ${sets.join(', ')}, UpdatedUtc = SYSUTCDATETIME() WHERE TaskId = @taskId`,
  );
  // A new due date applies to everyone who has not finished yet.
  if (changes.dueUtc !== undefined && changes.dueWorkDate !== undefined) {
    const due = await createRequest(db);
    await due
      .input('taskId', sql.Int, taskId)
      .input('dueUtc', sql.DateTime2(0), changes.dueUtc)
      .input('dueWorkDate', sql.Date, dateParam(changes.dueWorkDate))
      .query(
        `UPDATE dbo.TaskAssignees SET DueUtc = @dueUtc, DueWorkDate = @dueWorkDate, UpdatedUtc = SYSUTCDATETIME()
         WHERE TaskId = @taskId AND Status <> N'COMPLETED'`,
      );
  }
}

/** Deletes a task, its assignments and attachment rows; returns the stored paths of the removed files. */
export async function deleteTask(taskId: number, db: Queryable): Promise<string[]> {
  const request = await createRequest(db);
  const result = await request.input('taskId', sql.Int, taskId).query<{ StoredPath: string }>(
    `DELETE FROM dbo.TaskAttachments OUTPUT DELETED.StoredPath WHERE TaskId = @taskId;
     DELETE FROM dbo.TaskAssignees WHERE TaskId = @taskId;
     DELETE FROM dbo.Tasks WHERE TaskId = @taskId;`,
  );
  return result.recordset.map((r) => r.StoredPath);
}

/** True when the task is in the admin's scope (see TaskScope). */
export async function taskInScope(taskId: number, scope: TaskScope): Promise<boolean> {
  const request = await createRequest();
  const clause = taskScopeClause(request, scope);
  const result = await request
    .input('taskId', sql.Int, taskId)
    .query<{ n: number }>(`SELECT COUNT(*) AS n FROM dbo.Tasks t WHERE t.TaskId = @taskId AND ${clause}`);
  return result.recordset[0]!.n > 0;
}

export interface AdminTaskFilter {
  status?: TaskStatus;
  /** Only tasks with a part waiting for approval. */
  awaitingApproval?: boolean;
  assigneeId?: number;
  teamId?: number;
  date?: string;
  scope: TaskScope;
}

export async function listTasksForAdmin(
  filter: AdminTaskFilter,
  page: number,
  pageSize: number,
): Promise<{ rows: TaskRow[]; total: number }> {
  const request = await createRequest();
  const offices = taskScopeClause(request, filter.scope);
  request
    .input('status', sql.NVarChar(20), filter.status ?? null)
    .input('assigneeId', sql.Int, filter.assigneeId ?? null)
    .input('teamId', sql.Int, filter.teamId ?? null)
    .input('awaiting', sql.Bit, filter.awaitingApproval === true)
    .input('date', sql.Date, filter.date ? dateParam(filter.date) : null)
    .input('offset', sql.Int, (page - 1) * pageSize)
    .input('pageSize', sql.Int, pageSize);
  const where = `WHERE (@status IS NULL OR t.Status = @status)
                   AND (@assigneeId IS NULL OR EXISTS (
                         SELECT 1 FROM dbo.TaskAssignees fa WHERE fa.TaskId = t.TaskId AND fa.UserId = @assigneeId))
                   AND (@teamId IS NULL OR t.TeamId = @teamId)
                   AND (@awaiting = 0 OR EXISTS (
                         SELECT 1 FROM dbo.TaskAssignees pa WHERE pa.TaskId = t.TaskId AND pa.ReviewStatus = N'PENDING'))
                   AND (@date IS NULL OR t.DueWorkDate = @date)
                   AND ${offices}`;
  const result = await request.query(
    `SELECT COUNT(*) AS Total FROM dbo.Tasks t ${where};
     ${TASK_SELECT} ${where}
     ORDER BY t.DueUtc DESC, t.TaskId DESC
     OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY;`,
  );
  const recordsets = result.recordsets as unknown as [[{ Total: number }], TaskRow[]];
  return { total: recordsets[0][0].Total, rows: recordsets[1] };
}

export async function taskStats(
  scope: TaskScope,
): Promise<{ pending: number; completed: number; awaitingApproval: number }> {
  const request = await createRequest();
  const offices = taskScopeClause(request, scope);
  const result = await request.query<{ pending: number; completed: number; awaitingApproval: number }>(
    `SELECT ISNULL(SUM(CASE WHEN t.Status <> N'COMPLETED' THEN 1 ELSE 0 END), 0) AS pending,
            ISNULL(SUM(CASE WHEN t.Status = N'COMPLETED' THEN 1 ELSE 0 END), 0) AS completed,
            ISNULL(SUM(CASE WHEN pend.Waiting IS NOT NULL THEN 1 ELSE 0 END), 0) AS awaitingApproval
       FROM dbo.Tasks t
       OUTER APPLY (SELECT TOP (1) 1 AS Waiting FROM dbo.TaskAssignees pa
                     WHERE pa.TaskId = t.TaskId AND pa.ReviewStatus = N'PENDING') pend
      WHERE ${offices}`,
  );
  return result.recordset[0]!;
}

/** Completed / total assignments due on a work date: for one person, or for people based in the given offices. */
export async function taskCountsOnDate(
  workDate: string,
  opts: { userId?: number; officeIds?: number[] | null } = {},
): Promise<{ total: number; completed: number }> {
  const request = await createRequest();
  const offices = officeClause(request, 'u.OfficeId', opts.officeIds ?? null);
  const result = await request
    .input('date', sql.Date, dateParam(workDate))
    .input('userId', sql.Int, opts.userId ?? null)
    .query<{ total: number; completed: number }>(
      `SELECT COUNT(*) AS total, ISNULL(SUM(CASE WHEN ta.Status = N'COMPLETED' THEN 1 ELSE 0 END), 0) AS completed
         FROM dbo.TaskAssignees ta JOIN dbo.Users u ON u.UserId = ta.UserId
        WHERE ta.DueWorkDate = @date AND (@userId IS NULL OR ta.UserId = @userId) AND ${offices}`,
    );
  return result.recordset[0]!;
}

/** Completed / total assignments due in a date range for one person. */
export async function taskCountsInRange(
  userId: number,
  from: string,
  to: string,
): Promise<{ total: number; completed: number }> {
  const request = await createRequest();
  const result = await request
    .input('userId', sql.Int, userId)
    .input('from', sql.Date, dateParam(from))
    .input('to', sql.Date, dateParam(to))
    .query<{ total: number; completed: number }>(
      `SELECT COUNT(*) AS total, ISNULL(SUM(CASE WHEN Status = N'COMPLETED' THEN 1 ELSE 0 END), 0) AS completed
         FROM dbo.TaskAssignees
        WHERE UserId = @userId AND DueWorkDate BETWEEN @from AND @to`,
    );
  return result.recordset[0]!;
}

export async function listAttachments(taskId: number): Promise<AttachmentRow[]> {
  const request = await createRequest();
  const result = await request.input('taskId', sql.Int, taskId).query<AttachmentRow>(
    `SELECT AttachmentId, TaskId, FileName, StoredPath, MimeType, SizeBytes, UploadedBy, UploadedUtc
       FROM dbo.TaskAttachments WHERE TaskId = @taskId ORDER BY UploadedUtc, AttachmentId`,
  );
  return result.recordset;
}

export async function insertAttachment(a: Omit<AttachmentRow, 'AttachmentId'>): Promise<AttachmentRow> {
  const request = await createRequest();
  const result = await request
    .input('taskId', sql.Int, a.TaskId)
    .input('fileName', sql.NVarChar(255), a.FileName)
    .input('storedPath', sql.NVarChar(500), a.StoredPath)
    .input('mimeType', sql.NVarChar(150), a.MimeType)
    .input('sizeBytes', sql.BigInt, a.SizeBytes)
    .input('uploadedBy', sql.Int, a.UploadedBy)
    .input('uploadedUtc', sql.DateTime2(0), a.UploadedUtc)
    .query<AttachmentRow>(
      `INSERT INTO dbo.TaskAttachments (TaskId, FileName, StoredPath, MimeType, SizeBytes, UploadedBy, UploadedUtc)
       OUTPUT INSERTED.AttachmentId, INSERTED.TaskId, INSERTED.FileName, INSERTED.StoredPath, INSERTED.MimeType,
              INSERTED.SizeBytes, INSERTED.UploadedBy, INSERTED.UploadedUtc
       VALUES (@taskId, @fileName, @storedPath, @mimeType, @sizeBytes, @uploadedBy, @uploadedUtc)`,
    );
  return result.recordset[0]!;
}

/** The attachment, and whether `userId` is one of its task's assignees. */
export async function findAttachmentFor(
  attachmentId: number,
  userId: number,
): Promise<(AttachmentRow & { IsAssignee: boolean }) | null> {
  const request = await createRequest();
  const result = await request
    .input('id', sql.Int, attachmentId)
    .input('userId', sql.Int, userId)
    .query<AttachmentRow & { IsAssignee: boolean }>(
      `SELECT ta.AttachmentId, ta.TaskId, ta.FileName, ta.StoredPath, ta.MimeType, ta.SizeBytes, ta.UploadedBy,
              ta.UploadedUtc,
              CAST(CASE WHEN EXISTS (SELECT 1 FROM dbo.TaskAssignees a
                                      WHERE a.TaskId = ta.TaskId AND a.UserId = @userId) THEN 1 ELSE 0 END AS BIT)
                AS IsAssignee
         FROM dbo.TaskAttachments ta
        WHERE ta.AttachmentId = @id`,
    );
  return result.recordset[0] ?? null;
}
