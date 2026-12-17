import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closePool, getPool, sql } from '../src/db/pool';
import { runAutoClockOut } from '../src/jobs/autoClockOut.job';
import {
  addDaysToWorkDate,
  combineWorkDateAndTime,
  setCompanyTimezone,
  toLocalTime,
  todayWorkDate,
} from '../src/utils/time';
import { app, auth, createOffice, createUser, pointNorth, resetDb, scalar, type TestUser } from './helpers';

/*
 * The super admin gives tasks to admins ("My tasks" for admins), admins-only announcements, promoting an employee
 * to admin, undoing "Completed", and shifts keeping their timezone when the company timezone changes.
 */
let hq: number;
let superAdmin: TestUser;
let hqAdmin: TestUser;
let otherAdmin: TestUser;
let mark: TestUser;
let john: TestUser;
const today = todayWorkDate();

beforeEach(async () => {
  await resetDb();
  hq = await createOffice({ name: 'HQ' });
  superAdmin = await createUser(hq, { role: 'SUPER_ADMIN', name: 'Super Admin' });
  hqAdmin = await createUser(hq, { role: 'ADMIN', name: 'HQ Admin' });
  otherAdmin = await createUser(hq, { role: 'ADMIN', name: 'Other Admin' });
  mark = await createUser(hq, { name: 'Mark Tan' });
  john = await createUser(hq, { name: 'John Lim' });
});

afterEach(() => setCompanyTimezone('Asia/Singapore'));

afterAll(async () => {
  await closePool();
});

const get = (user: TestUser, path: string) => request(app).get(`/api/v1${path}`).set(auth(user));
const post = (user: TestUser, path: string, body: object) =>
  request(app).post(`/api/v1${path}`).set(auth(user)).send(body);
const patch = (user: TestUser, path: string, body: object) =>
  request(app).patch(`/api/v1${path}`).set(auth(user)).send(body);
const del = (user: TestUser, path: string) => request(app).delete(`/api/v1${path}`).set(auth(user));

const newTask = (user: TestUser, extra: object) =>
  post(user, '/admin/tasks', {
    title: 'Prepare the audit pack',
    priority: 'HIGH',
    dueDate: today,
    dueTime: '17:00',
    ...extra,
  });

describe('tasks for admins', () => {
  it('lets the super admin give a task to an admin, who works on it in "My tasks"', async () => {
    const created = await newTask(superAdmin, { assigneeIds: [hqAdmin.id] });
    expect(created.status).toBe(201);
    expect(created.body.data.assignees).toEqual([
      expect.objectContaining({ id: hqAdmin.id, role: 'ADMIN', status: 'TODO' }),
    ]);
    const id = created.body.data.id;

    const mine = await get(hqAdmin, `/tasks?date=${today}`);
    expect(mine.status).toBe(200);
    expect(mine.body.data.items.map((t: { id: number }) => t.id)).toEqual([id]);

    const detail = await get(hqAdmin, `/tasks/${id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.status).toBe('TODO');

    expect((await patch(hqAdmin, `/tasks/${id}/status`, { status: 'IN_PROGRESS' })).status).toBe(200);
    const upload = await request(app)
      .post(`/api/v1/tasks/${id}/attachments`)
      .set(auth(hqAdmin))
      .attach('file', Buffer.from('%PDF-1.4 audit'), {
        filename: 'audit.pdf',
        contentType: 'application/pdf',
      });
    expect(upload.status).toBe(201);
    const done = await patch(hqAdmin, `/tasks/${id}/status`, { status: 'COMPLETED' });
    expect(done.body.data.status).toBe('COMPLETED');
    expect(done.body.data.reviewStatus).toBe('PENDING');

    // The super admin approves it (other admins cannot), then sees the roll-up.
    expect(
      (await post(otherAdmin, `/admin/tasks/${id}/review`, { decision: 'APPROVE', userId: hqAdmin.id }))
        .status,
    ).toBe(403);
    expect(
      (await post(superAdmin, `/admin/tasks/${id}/review`, { decision: 'APPROVE', userId: hqAdmin.id }))
        .status,
    ).toBe(200);
    const list = await get(superAdmin, '/admin/tasks');
    expect(list.body.data.items).toEqual([expect.objectContaining({ id, status: 'COMPLETED' })]);
  });

  it('can mix admins and employees in one task', async () => {
    const created = await newTask(superAdmin, { assigneeIds: [hqAdmin.id, mark.id] });
    expect(created.status).toBe(201);
    expect(created.body.data.progress).toEqual({ completed: 0, total: 2 });
  });

  it('is only for the super admin: admins assign employees only', async () => {
    const res = await newTask(hqAdmin, { assigneeIds: [otherAdmin.id] });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    // The super admin is never an assignee.
    expect((await newTask(superAdmin, { assigneeIds: [superAdmin.id] })).status).toBe(400);
  });

  it('keeps admin tasks away from other admins', async () => {
    const id = (await newTask(superAdmin, { assigneeIds: [hqAdmin.id, mark.id] })).body.data.id;
    const employeeTask = (await newTask(otherAdmin, { assigneeIds: [john.id] })).body.data.id;

    // Neither the other admin nor the assigned admin manage it from the admin task list.
    for (const admin of [otherAdmin, hqAdmin]) {
      const list = await get(admin, '/admin/tasks');
      expect(list.body.data.items.map((t: { id: number }) => t.id)).toEqual([employeeTask]);
      expect((await get(admin, '/admin/tasks/stats')).body.data).toEqual({
        pending: 1,
        completed: 0,
        awaitingApproval: 0,
      });
      expect((await patch(admin, `/admin/tasks/${id}`, { title: 'Changed' })).status).toBe(403);
      expect((await del(admin, `/admin/tasks/${id}`)).status).toBe(403);
    }
    expect((await get(otherAdmin, `/tasks/${id}`)).status).toBe(403);
    // The assigned admin sees their own part.
    expect((await get(hqAdmin, `/tasks/${id}`)).status).toBe(200);
    // Their employee co-assignee still works on it as usual.
    expect((await patch(mark, `/tasks/${id}/status`, { status: 'IN_PROGRESS' })).status).toBe(200);
  });

  it('can be reassigned by the super admin', async () => {
    const id = (await newTask(superAdmin, { assigneeIds: [hqAdmin.id] })).body.data.id;
    const moved = await patch(superAdmin, `/admin/tasks/${id}`, { assigneeIds: [otherAdmin.id] });
    expect(moved.status).toBe(200);
    expect(moved.body.data.assignees.map((a: { id: number }) => a.id)).toEqual([otherAdmin.id]);
    expect((await get(hqAdmin, `/tasks/${id}`)).status).toBe(403);
    expect((await get(otherAdmin, `/tasks/${id}`)).status).toBe(200);

    // Handed to an employee, it becomes an ordinary task the office admins manage.
    await patch(superAdmin, `/admin/tasks/${id}`, { assigneeIds: [mark.id] });
    const list = await get(hqAdmin, '/admin/tasks');
    expect(list.body.data.items.map((t: { id: number }) => t.id)).toEqual([id]);
    expect((await patch(hqAdmin, `/admin/tasks/${id}`, { assigneeIds: [john.id] })).status).toBe(200);
  });
});

describe('promoting an employee to admin', () => {
  it('takes them out of their teams and keeps their tasks', async () => {
    const team = await post(superAdmin, '/admin/teams', {
      name: 'Inspection crew',
      officeId: hq,
      memberIds: [mark.id, john.id],
    });
    expect(team.status).toBe(201);
    const teamId = team.body.data.id;
    const taskId = (await newTask(hqAdmin, { assigneeIds: [mark.id] })).body.data.id;

    const promoted = await patch(superAdmin, `/admin/users/${mark.id}`, { role: 'ADMIN' });
    expect(promoted.status).toBe(200);
    expect(promoted.body.data.role).toBe('ADMIN');
    expect(
      await scalar<number>('SELECT COUNT(*) AS n FROM dbo.TeamMembers WHERE UserId = @u', (r) =>
        r.input('u', sql.Int, mark.id),
      ),
    ).toBe(0);

    // The team still works for task assignment (only John is left in it).
    const teamTask = await newTask(hqAdmin, { teamId });
    expect(teamTask.status).toBe(201);
    expect(teamTask.body.data.assignees.map((a: { id: number }) => a.id)).toEqual([john.id]);

    // Their old task is still theirs: they see it in "My tasks" (same token: the role is read per request).
    const mine = await get(mark, `/tasks?date=${today}`);
    expect(mine.status).toBe(200);
    expect(mine.body.data.items.map((t: { id: number }) => t.id)).toEqual([taskId]);
    // It now has an admin assignee, so the super admin manages it.
    expect((await get(hqAdmin, `/tasks/${taskId}`)).status).toBe(403);
    expect((await patch(superAdmin, `/admin/tasks/${taskId}`, { assigneeIds: [john.id] })).status).toBe(200);
  });
});

describe('admins-only announcements', () => {
  const announce = (user: TestUser, extra: object = {}) =>
    post(user, '/admin/announcements', {
      title: 'Budget review',
      body: 'Admins: send your office numbers by Friday.',
      category: 'GENERAL',
      ...extra,
    });

  it('are posted by the super admin and hidden from employees', async () => {
    const forAdmins = await announce(superAdmin, { audience: 'ADMINS' });
    expect(forAdmins.status).toBe(201);
    expect(forAdmins.body.data.audience).toBe('ADMINS');
    const forAll = await announce(hqAdmin, { title: 'Fire drill' });
    expect(forAll.body.data.audience).toBe('ALL');

    const titles = (body: { data: { items: { title: string }[]; pinned: { title: string }[] } }) =>
      [...body.data.pinned, ...body.data.items].map((a) => a.title).sort();
    expect(titles((await get(mark, '/announcements')).body)).toEqual(['Fire drill']);
    expect(titles((await get(hqAdmin, '/announcements')).body)).toEqual(['Budget review', 'Fire drill']);
    expect((await get(mark, `/announcements/${forAdmins.body.data.id}`)).status).toBe(404);
    expect((await get(hqAdmin, `/announcements/${forAdmins.body.data.id}`)).status).toBe(200);
  });

  it('are managed by the super admin only', async () => {
    expect((await announce(hqAdmin, { audience: 'ADMINS' })).status).toBe(403);
    const id = (await announce(superAdmin, { audience: 'ADMINS' })).body.data.id;
    expect((await patch(hqAdmin, `/admin/announcements/${id}`, { title: 'Changed' })).status).toBe(403);
    expect((await del(hqAdmin, `/admin/announcements/${id}`)).status).toBe(403);

    const allId = (await announce(hqAdmin)).body.data.id;
    expect((await patch(hqAdmin, `/admin/announcements/${allId}`, { audience: 'ADMINS' })).status).toBe(403);
    // The super admin can move one between audiences.
    const moved = await patch(superAdmin, `/admin/announcements/${allId}`, { audience: 'ADMINS' });
    expect(moved.body.data.audience).toBe('ADMINS');
    expect((await del(superAdmin, `/admin/announcements/${id}`)).status).toBe(200);
  });

  it('validates the audience', async () => {
    expect((await announce(superAdmin, { audience: 'EMPLOYEES' })).status).toBe(400);
  });
});

describe('changing the company timezone', () => {
  const patchOffice = (body: object) => patch(superAdmin, '/admin/office', body);

  it('keeps a shift clocked in before the change in its own timezone', async () => {
    const res = await post(mark, '/attendance/clock-in', {
      ...pointNorth(10),
      accuracy: 10,
      isMocked: false,
    });
    expect(res.status).toBe(201);
    expect(res.body.data.timezone).toBe('Asia/Singapore');
    const { workDate, clockInUtc } = res.body.data;

    expect((await patchOffice({ timezone: 'Asia/Kolkata' })).status).toBe(200);

    // The open shift keeps its date and timezone, and can still be clocked out.
    const day = await get(mark, '/me/today');
    expect(day.body.data.attendance.record).toMatchObject({ workDate, timezone: 'Asia/Singapore' });
    const out = await post(mark, '/attendance/clock-out', {
      ...pointNorth(10),
      accuracy: 10,
      isMocked: false,
      summary: 'Done',
      carryOverTaskIds: [],
    });
    expect(out.status).toBe(200);
    expect(out.body.data.attendance).toMatchObject({ workDate, timezone: 'Asia/Singapore' });

    // Reports show its times as they were recorded (Singapore time).
    const daily = await get(hqAdmin, `/admin/reports/attendance?from=${workDate}&to=${workDate}&view=daily`);
    const row = daily.body.data.days[0].rows.find((r: { user: { id: number } }) => r.user.id === mark.id);
    expect(row.clockIn).toBe(toLocalTime(new Date(clockInUtc), 'Asia/Singapore'));

    // Shifts clocked in after the change use the new timezone.
    const later = await post(john, '/attendance/clock-in', {
      ...pointNorth(10),
      accuracy: 10,
      isMocked: false,
    });
    expect(later.body.data.timezone).toBe('Asia/Kolkata');
  });

  it('closes a forgotten shift after 23:59, at the shift end, in the timezone it was clocked in under', async () => {
    const yesterday = addDaysToWorkDate(today, -1);
    const pool = await getPool();
    const clockIn = combineWorkDateAndTime(yesterday, '09:00', 'Asia/Singapore');
    const result = await pool
      .request()
      .input('userId', sql.Int, mark.id)
      .input('officeId', sql.Int, hq)
      .input('workDate', sql.Date, new Date(`${yesterday}T00:00:00Z`))
      .input('clockIn', sql.DateTime2(0), clockIn)
      .query<{ id: number }>(
        `INSERT INTO dbo.Attendance (UserId, OfficeId, WorkDate, ClockInUtc, InLat, InLng, InAccuracy,
                                     InDistanceMeters, Method, IsLate, Timezone)
         OUTPUT INSERTED.AttendanceId AS id
         VALUES (@userId, @officeId, @workDate, @clockIn, 1.417, 103.868, 10, 0, N'GEOFENCE', 0,
                 N'Asia/Singapore')`,
      );
    const shiftId = result.recordset[0]!.id;

    // New York is 12-13 hours behind: by its clock the shift's day isn't over yet, by Singapore's it is.
    await patchOffice({ timezone: 'America/New_York' });
    const sgMidnight = combineWorkDateAndTime(yesterday, '23:59', 'Asia/Singapore');
    expect(await runAutoClockOut(new Date(sgMidnight.getTime() + 60_000))).toEqual([shiftId]);
    const closedAt = await scalar<Date>(
      'SELECT ClockOutUtc AS v FROM dbo.Attendance WHERE AttendanceId = @id',
      (r) => r.input('id', sql.Int, shiftId),
    );
    expect(closedAt.toISOString()).toBe(
      combineWorkDateAndTime(yesterday, '18:00', 'Asia/Singapore').toISOString(),
    );
  });
});
