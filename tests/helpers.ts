import bcrypt from 'bcrypt';
import { createApp } from '../src/app';
import { dateParam, getPool, sql } from '../src/db/pool';
import { signAccessToken } from '../src/modules/auth/token.service';
import type { Role } from '../src/modules/auth/auth.types';
import { combineWorkDateAndTime, isWeekend, todayWorkDate } from '../src/utils/time';

export const PASSWORD = 'Passw0rd!';
// Low bcrypt cost keeps fixtures fast; verification works the same for any cost.
const passwordHash = bcrypt.hashSync(PASSWORD, 4);

export const OFFICE = { lat: 1.417, lng: 103.868, radius: 150 };

export const app = createApp();

const TABLES = [
  'Notifications',
  'DailyReports',
  'TaskAttachments',
  'TaskAssignees',
  'Tasks',
  'TeamMembers',
  'Teams',
  'Attendance',
  'Leaves',
  'WorkingWeekends',
  'Holidays',
  'Announcements',
  'DeviceTokens',
  'PasswordResets',
  'RefreshTokens',
  'UserOffices',
  'Users',
  'Offices',
];

/** Deletes all rows from every application table. */
export async function resetDb(): Promise<void> {
  const pool = await getPool();
  // One transaction, with Notifications locked first: a fire-and-forget push from the previous test cannot slip a
  // row in between deleting the notifications and deleting the users (its insert waits, then finds no user).
  const deletes = TABLES.map((t) =>
    t === 'Notifications' ? 'DELETE FROM dbo.Notifications WITH (TABLOCKX);' : `DELETE FROM dbo.${t};`,
  );
  await pool.request().batch(`SET XACT_ABORT ON; BEGIN TRAN; ${deletes.join(' ')} COMMIT;`);
  await pool.request().batch(`UPDATE dbo.CompanySettings SET Timezone = N'Asia/Singapore';`);
  // Leave types are reference data: put the four the migration creates back as they were.
  await pool.request().batch(
    `DELETE FROM dbo.LeaveTypes WHERE Code NOT IN (N'CL', N'SL', N'EL', N'LOP');
     UPDATE dbo.LeaveTypes SET IsActive = 1, IsPaid = CASE WHEN Code = N'LOP' THEN 0 ELSE 1 END,
       AnnualDays = CASE Code WHEN N'CL' THEN 12 WHEN N'SL' THEN 12 WHEN N'EL' THEN 15 END,
       Name = CASE Code WHEN N'CL' THEN N'Casual Leave' WHEN N'SL' THEN N'Sick Leave'
                        WHEN N'EL' THEN N'Earned Leave' ELSE N'Loss of Pay' END,
       SortOrder = CASE Code WHEN N'CL' THEN 1 WHEN N'SL' THEN 2 WHEN N'EL' THEN 3 ELSE 4 END;`,
  );
  // Most tests clock in, remind and count absences "today". When the suite runs on a Saturday or Sunday, make
  // today a working day for every office so they behave as on a weekday (weekend tests use other dates).
  const today = todayWorkDate();
  if (isWeekend(today)) {
    await pool
      .request()
      .input('d', sql.Date, dateParam(today))
      .query('INSERT INTO dbo.WorkingWeekends (WorkDate, OfficeId, CreatedBy) VALUES (@d, NULL, NULL)');
  }
}

export async function createOffice(
  opts: {
    name?: string;
    lat?: number;
    lng?: number;
    radius?: number;
    maxAccuracy?: number;
    isActive?: boolean;
  } = {},
): Promise<number> {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('name', sql.NVarChar(150), opts.name ?? 'LEADS Office Geofence')
    .input('lat', sql.Decimal(9, 6), opts.lat ?? OFFICE.lat)
    .input('lng', sql.Decimal(9, 6), opts.lng ?? OFFICE.lng)
    .input('radius', sql.Int, opts.radius ?? OFFICE.radius)
    .input('isActive', sql.Bit, opts.isActive ?? true)
    .input('maxAccuracy', sql.Int, opts.maxAccuracy ?? 50)
    .query<{ id: number }>(
      `INSERT INTO dbo.Offices (Name, Address, Latitude, Longitude, RadiusMeters, MaxAccuracyMeters, IsActive)
       OUTPUT INSERTED.OfficeId AS id
       VALUES (@name, N'123 Aerospace Tech Park, Singapore', @lat, @lng, @radius, @maxAccuracy, @isActive)`,
    );
  return result.recordset[0]!.id;
}

/** Links a user to extra offices (an employee may clock in there; an admin manages them). */
export async function linkOffices(userId: number, officeIds: number[]): Promise<void> {
  const pool = await getPool();
  for (const officeId of officeIds) {
    await pool
      .request()
      .input('userId', sql.Int, userId)
      .input('officeId', sql.Int, officeId)
      .query('INSERT INTO dbo.UserOffices (UserId, OfficeId) VALUES (@userId, @officeId)');
  }
}

export interface TestUser {
  id: number;
  name: string;
  email: string;
  role: Role;
  token: string;
}

let userCounter = 0;

export async function createUser(
  officeId: number,
  opts: { role?: Role; name?: string; email?: string; isActive?: boolean; shiftStart?: string } = {},
): Promise<TestUser> {
  userCounter++;
  const role = opts.role ?? 'EMPLOYEE';
  const name = opts.name ?? `Test User${userCounter}`;
  const email = opts.email ?? `user${userCounter}.${Date.now()}@leads-ndt.com`;
  const pool = await getPool();
  const result = await pool
    .request()
    .input('name', sql.NVarChar, name)
    .input('email', sql.NVarChar, email)
    .input('hash', sql.NVarChar, passwordHash)
    .input('role', sql.NVarChar, role)
    .input('officeId', sql.Int, officeId)
    .input('shiftStart', sql.NVarChar, opts.shiftStart ?? '09:00')
    .input('isActive', sql.Bit, opts.isActive ?? true)
    .query<{ id: number }>(
      `INSERT INTO dbo.Users (Name, Email, PasswordHash, Role, OfficeId, ShiftStart, IsActive, Status)
       OUTPUT INSERTED.UserId AS id
       VALUES (@name, @email, @hash, @role, @officeId, CAST(@shiftStart AS TIME(0)), @isActive,
               CASE WHEN @isActive = 1 THEN N'ACTIVE' ELSE N'INACTIVE' END)`,
    );
  const id = result.recordset[0]!.id;
  return { id, name, email, role, token: signAccessToken({ id, role }) };
}

export const auth = (user: TestUser) => ({ Authorization: `Bearer ${user.token}` });

export async function createTask(opts: {
  /** One assignee, or several with `assigneeIds`. */
  assigneeId?: number;
  assigneeIds?: number[];
  createdBy: number;
  dueDate: string;
  dueTime?: string;
  status?: 'TODO' | 'IN_PROGRESS' | 'COMPLETED' | 'CARRIED_OVER';
  priority?: 'LOW' | 'MEDIUM' | 'HIGH';
  title?: string;
}): Promise<number> {
  const status = opts.status ?? 'TODO';
  const assignees = opts.assigneeIds ?? (opts.assigneeId !== undefined ? [opts.assigneeId] : []);
  const pool = await getPool();
  const dueUtc = combineWorkDateAndTime(opts.dueDate, opts.dueTime ?? '17:00');
  const completedUtc = status === 'COMPLETED' ? new Date() : null;
  const result = await pool
    .request()
    .input('title', sql.NVarChar, opts.title ?? 'Inspect landing gear')
    .input('createdBy', sql.Int, opts.createdBy)
    .input('priority', sql.NVarChar, opts.priority ?? 'MEDIUM')
    .input('status', sql.NVarChar, status)
    .input('dueUtc', sql.DateTime2(0), dueUtc)
    .input('dueWorkDate', sql.Date, dateParam(opts.dueDate))
    .input('completedUtc', sql.DateTime2(0), completedUtc)
    .query<{ id: number }>(
      `INSERT INTO dbo.Tasks (Title, Description, CreatedBy, Priority, Status, DueUtc, DueWorkDate, CompletedUtc)
       OUTPUT INSERTED.TaskId AS id
       VALUES (@title, N'Test task', @createdBy, @priority, @status, @dueUtc, @dueWorkDate, @completedUtc)`,
    );
  const id = result.recordset[0]!.id;
  for (const userId of assignees) {
    await pool
      .request()
      .input('taskId', sql.Int, id)
      .input('userId', sql.Int, userId)
      .input('status', sql.NVarChar, status)
      .input('dueUtc', sql.DateTime2(0), dueUtc)
      .input('dueWorkDate', sql.Date, dateParam(opts.dueDate))
      .input('completedUtc', sql.DateTime2(0), completedUtc)
      .query(
        `INSERT INTO dbo.TaskAssignees (TaskId, UserId, Status, DueUtc, DueWorkDate, CompletedUtc)
         VALUES (@taskId, @userId, @status, @dueUtc, @dueWorkDate, @completedUtc)`,
      );
  }
  return id;
}

export async function createAttendance(opts: {
  userId: number;
  workDate: string;
  clockInUtc: Date;
  clockOutUtc?: Date | null;
  isLate?: boolean;
  officeId?: number;
}): Promise<number> {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('userId', sql.Int, opts.userId)
    .input('workDate', sql.Date, dateParam(opts.workDate))
    .input('clockIn', sql.DateTime2(0), opts.clockInUtc)
    .input('clockOut', sql.DateTime2(0), opts.clockOutUtc ?? null)
    .input('isLate', sql.Bit, opts.isLate ?? false)
    .input('officeId', sql.Int, opts.officeId ?? null)
    .query<{ id: number }>(
      `INSERT INTO dbo.Attendance (UserId, WorkDate, ClockInUtc, ClockOutUtc, InLat, InLng, InAccuracy, InDistanceMeters,
                                   Method, IsLate, OfficeId)
       OUTPUT INSERTED.AttendanceId AS id
       VALUES (@userId, @workDate, @clockIn, @clockOut, 1.417, 103.868, 10, 0, N'GEOFENCE', @isLate,
               COALESCE(@officeId, (SELECT OfficeId FROM dbo.Users WHERE UserId = @userId)))`,
    );
  return result.recordset[0]!.id;
}

export async function scalar<T>(query: string, bind: (r: sql.Request) => void = () => undefined): Promise<T> {
  const pool = await getPool();
  const request = pool.request();
  bind(request);
  const result = await request.query(query);
  return Object.values(result.recordset[0] as Record<string, unknown>)[0] as T;
}

/** A point `meters` north of the office. */
export function pointNorth(meters: number) {
  return { latitude: OFFICE.lat + meters / 111_195, longitude: OFFICE.lng };
}
