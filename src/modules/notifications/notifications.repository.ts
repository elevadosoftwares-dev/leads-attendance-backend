import { bindIntList, createRequest, sql } from '../../db/pool';
import type { Role } from '../auth/auth.types';

export interface NotificationRow {
  NotificationId: number;
  UserId: number;
  Title: string;
  Body: string;
  Type: string | null;
  Data: string | null;
  CreatedUtc: Date;
  ReadUtc: Date | null;
}

export interface NewNotification {
  title: string;
  body: string;
  type: string | null;
  data: string | null;
}

function bindMessage(request: sql.Request, message: NewNotification): sql.Request {
  return request
    .input('title', sql.NVarChar(200), message.title.slice(0, 200))
    .input('body', sql.NVarChar(1000), message.body.slice(0, 1000))
    .input('type', sql.NVarChar(40), message.type?.slice(0, 40) ?? null)
    .input('data', sql.NVarChar(2000), message.data && message.data.length <= 2000 ? message.data : null);
}

/** One inbox row per active user among `userIds`. Returns how many were stored. */
export async function insertForUsers(userIds: number[], message: NewNotification): Promise<number> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return 0;
  const request = bindMessage(await createRequest(), message);
  const list = bindIntList(request, 'user', ids);
  const result = await request.query(
    `INSERT INTO dbo.Notifications (UserId, Title, Body, Type, Data)
     SELECT UserId, @title, @body, @type, @data FROM dbo.Users WHERE UserId IN (${list}) AND IsActive = 1`,
  );
  return result.rowsAffected[0] ?? 0;
}

/** One inbox row per active user, or per active user with one of `roles`. */
export async function insertForActiveUsers(
  message: NewNotification,
  roles?: readonly Role[],
): Promise<number> {
  const request = bindMessage(await createRequest(), message);
  const roleParams = (roles ?? []).map((role, i) => {
    request.input(`r${i}`, sql.NVarChar(20), role);
    return `@r${i}`;
  });
  const roleFilter = roleParams.length > 0 ? `AND Role IN (${roleParams.join(', ')})` : '';
  const result = await request.query(
    `INSERT INTO dbo.Notifications (UserId, Title, Body, Type, Data)
     SELECT UserId, @title, @body, @type, @data FROM dbo.Users WHERE IsActive = 1 ${roleFilter}`,
  );
  return result.rowsAffected[0] ?? 0;
}

export async function listForUser(
  userId: number,
  opts: { unreadOnly: boolean; page: number; pageSize: number },
): Promise<{ rows: NotificationRow[]; total: number; unread: number }> {
  const request = await createRequest();
  const result = await request
    .input('userId', sql.Int, userId)
    .input('unreadOnly', sql.Bit, opts.unreadOnly)
    .input('offset', sql.Int, (opts.page - 1) * opts.pageSize)
    .input('size', sql.Int, opts.pageSize)
    .query(
      `SELECT NotificationId, UserId, Title, Body, Type, Data, CreatedUtc, ReadUtc
         FROM dbo.Notifications
        WHERE UserId = @userId AND (@unreadOnly = 0 OR ReadUtc IS NULL)
        ORDER BY NotificationId DESC
        OFFSET @offset ROWS FETCH NEXT @size ROWS ONLY;
       SELECT COUNT(*) AS total, SUM(CASE WHEN ReadUtc IS NULL THEN 1 ELSE 0 END) AS unread
         FROM dbo.Notifications WHERE UserId = @userId;`,
    );
  const sets = result.recordsets as unknown as [
    NotificationRow[],
    { total: number; unread: number | null }[],
  ];
  const counts = sets[1][0]!;
  const unread = counts.unread ?? 0;
  return { rows: sets[0], total: opts.unreadOnly ? unread : counts.total, unread };
}

export async function unreadCount(userId: number): Promise<number> {
  const request = await createRequest();
  const result = await request
    .input('userId', sql.Int, userId)
    .query<{ n: number }>(
      'SELECT COUNT(*) AS n FROM dbo.Notifications WHERE UserId = @userId AND ReadUtc IS NULL',
    );
  return result.recordset[0]!.n;
}

/** Marks the user's notifications read: those in `ids`, or all of them when `ids` is undefined. */
export async function markRead(userId: number, ids?: number[]): Promise<void> {
  if (ids !== undefined && ids.length === 0) return;
  const request = await createRequest();
  request.input('userId', sql.Int, userId);
  const filter = ids === undefined ? '' : `AND NotificationId IN (${bindIntList(request, 'n', ids)})`;
  await request.query(
    `UPDATE dbo.Notifications SET ReadUtc = SYSUTCDATETIME()
      WHERE UserId = @userId AND ReadUtc IS NULL ${filter}`,
  );
}

/** Deletes one of the user's notifications; false when there is no such notification of theirs. */
export async function deleteForUser(userId: number, id: number): Promise<boolean> {
  const request = await createRequest();
  const result = await request
    .input('userId', sql.Int, userId)
    .input('id', sql.BigInt, id)
    .query('DELETE FROM dbo.Notifications WHERE UserId = @userId AND NotificationId = @id');
  return (result.rowsAffected[0] ?? 0) > 0;
}

/** Removes notifications older than `days` days (read or not). */
export async function purgeOlderThan(days: number): Promise<number> {
  const request = await createRequest();
  const result = await request
    .input('days', sql.Int, days)
    .query('DELETE FROM dbo.Notifications WHERE CreatedUtc < DATEADD(DAY, -@days, SYSUTCDATETIME())');
  return result.rowsAffected[0] ?? 0;
}
