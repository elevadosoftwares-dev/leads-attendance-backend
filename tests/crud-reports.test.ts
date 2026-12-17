import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closePool } from '../src/db/pool';
import { runPurgeNotifications } from '../src/jobs/purgeNotifications.job';
import { runShiftReminder } from '../src/jobs/shiftReminder.job';
import { csvField, datesBetween } from '../src/modules/reports/reports.service';
import { pushService } from '../src/services/push.service';
import { percent } from '../src/utils/format';
import { addDaysToWorkDate, combineWorkDateAndTime, dayOfWeek, todayWorkDate } from '../src/utils/time';
import {
  app,
  auth,
  createAttendance,
  createOffice,
  createTask,
  createUser,
  resetDb,
  scalar,
  type TestUser,
} from './helpers';

/*
 * Attendance corrections, leave edits, the notification inbox and the summary reports.
 * HQ: Mark, John and HQ Admin. Changi: Lisa and Changi Admin. The super admin sees both.
 */

let hq: number;
let changi: number;
let superAdmin: TestUser;
let hqAdmin: TestUser;
let changiAdmin: TestUser;
let mark: TestUser;
let john: TestUser;
let lisa: TestUser;

const today = todayWorkDate();
/** Monday of last week, so the whole Monday-to-Friday is in the past. */
let monday = addDaysToWorkDate(today, -7);
while (dayOfWeek(monday) !== 1) monday = addDaysToWorkDate(monday, -1);
const day = (i: number) => addDaysToWorkDate(monday, i);
const friday = day(4);
const at = (date: string, time: string) => combineWorkDateAndTime(date, time);

beforeEach(async () => {
  await resetDb();
  hq = await createOffice({ name: 'HQ' });
  changi = await createOffice({ name: 'Changi', lat: 1.3644, lng: 103.9915 });
  superAdmin = await createUser(hq, { role: 'SUPER_ADMIN', name: 'Super Admin' });
  hqAdmin = await createUser(hq, { role: 'ADMIN', name: 'HQ Admin' });
  changiAdmin = await createUser(changi, { role: 'ADMIN', name: 'Changi Admin' });
  mark = await createUser(hq, { name: 'Mark Tan' });
  john = await createUser(hq, { name: 'John Lim' });
  lisa = await createUser(changi, { name: 'Lisa Wong' });
});

afterAll(async () => {
  await closePool();
});

const get = (user: TestUser, path: string) => request(app).get(`/api/v1${path}`).set(auth(user));
const post = (user: TestUser, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(auth(user)).send(body);
const patch = (user: TestUser, path: string, body: object) =>
  request(app).patch(`/api/v1${path}`).set(auth(user)).send(body);
const del = (user: TestUser, path: string, body: object = {}) =>
  request(app).delete(`/api/v1${path}`).set(auth(user)).send(body);

/** Waits for fire-and-forget pushes to land in the user's inbox. */
async function inbox(user: TestUser, minimum = 1) {
  let body: { items: { title: string; type: string; data: Record<string, string> }[]; unread: number } = {
    items: [],
    unread: 0,
  };
  await vi.waitFor(async () => {
    body = (await get(user, '/me/notifications')).body.data;
    expect(body.items.length).toBeGreaterThanOrEqual(minimum);
  });
  return body;
}

async function insertLeave(userId: number, from: string, to: string, status: string) {
  await scalar(
    `INSERT INTO dbo.Leaves (UserId, FromDate, ToDate, Reason, CreatedBy, Status, LeaveTypeId)
     OUTPUT INSERTED.LeaveId
     VALUES (@u, @f, @t, N'Test', @u, @s, (SELECT LeaveTypeId FROM dbo.LeaveTypes WHERE Code = N'CL'))`,
    (r) => r.input('u', userId).input('f', from).input('t', to).input('s', status),
  );
}

// ---------------------------------------------------------------------------------------------------------------

describe('attendance corrections', () => {
  async function lateRecord() {
    return createAttendance({
      userId: mark.id,
      workDate: day(0),
      clockInUtc: at(day(0), '09:30'),
      clockOutUtc: at(day(0), '17:30'),
      isLate: true,
    });
  }

  it('shows one record with its person', async () => {
    const id = await lateRecord();
    const res = await get(hqAdmin, `/admin/attendance/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      id,
      workDate: day(0),
      isLate: true,
      user: { id: mark.id, name: 'Mark Tan' },
      manualReason: null,
      correction: null,
    });
  });

  it('corrects the times, works out lateness again and tells the employee', async () => {
    const id = await lateRecord();
    const res = await patch(hqAdmin, `/admin/attendance/${id}`, {
      clockInUtc: at(day(0), '08:55').toISOString(),
      reason: 'Badge reader was down',
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      isLate: false,
      durationMinutes: 515,
      correction: { by: { id: hqAdmin.id, name: 'HQ Admin' }, reason: 'Badge reader was down' },
    });
    expect(res.body.data.clockOutUtc).toBe(at(day(0), '17:30').toISOString().replace('.000', ''));

    const messages = await inbox(mark);
    expect(messages.items[0]).toMatchObject({ title: 'Attendance corrected', type: 'ATTENDANCE' });
    expect(messages.items[0]!.data.attendanceId).toBe(String(id));

    // The employee's own history shows the correction.
    const history = (await get(mark, `/attendance/history?month=${day(0).slice(0, 7)}`)).body.data;
    expect(history.days.find((d: { workDate: string }) => d.workDate === day(0))).toMatchObject({
      id,
      correction: { reason: 'Badge reader was down' },
    });
  });

  it('can make an on-time record late', async () => {
    const id = await createAttendance({
      userId: mark.id,
      workDate: day(1),
      clockInUtc: at(day(1), '08:50'),
      clockOutUtc: at(day(1), '17:00'),
    });
    const res = await patch(hqAdmin, `/admin/attendance/${id}`, {
      clockInUtc: at(day(1), '09:45').toISOString(),
      reason: 'Arrived later than recorded',
    });
    expect(res.body.data.isLate).toBe(true);
  });

  it('validates corrections', async () => {
    const id = await lateRecord();
    const fix = (body: object) => patch(hqAdmin, `/admin/attendance/${id}`, body);
    expect((await fix({ reason: 'x' })).status).toBe(400); // no time given
    expect((await fix({ clockInUtc: at(day(0), '08:00').toISOString() })).status).toBe(400); // no reason
    expect(
      (await fix({ clockInUtc: at(day(1), '08:00').toISOString(), reason: 'Wrong day' })).body.error.code,
    ).toBe('VALIDATION_ERROR');
    expect((await fix({ clockOutUtc: at(day(0), '09:00').toISOString(), reason: 'Before in' })).status).toBe(
      400,
    );
    expect(
      (
        await fix({
          clockInUtc: at(day(0), '10:00').toISOString(),
          clockOutUtc: at(day(0), '09:00').toISOString(),
          reason: 'Backwards',
        })
      ).status,
    ).toBe(400);
  });

  it('refuses the future', async () => {
    const id = await createAttendance({
      userId: mark.id,
      workDate: today,
      clockInUtc: new Date(Date.now() - 3600_000),
    });
    const res = await patch(hqAdmin, `/admin/attendance/${id}`, {
      clockOutUtc: new Date(Date.now() + 3600_000).toISOString(),
      reason: 'Too early',
    });
    expect(res.status).toBe(400);
  });

  it('stays within the admin’s offices', async () => {
    const id = await lateRecord();
    expect((await get(changiAdmin, `/admin/attendance/${id}`)).status).toBe(403);
    expect(
      (await patch(changiAdmin, `/admin/attendance/${id}`, { clockInUtc: at(day(0), '09:00'), reason: 'x' }))
        .status,
    ).toBe(403);
    expect((await del(changiAdmin, `/admin/attendance/${id}`)).status).toBe(403);
    expect((await get(superAdmin, `/admin/attendance/${id}`)).status).toBe(200);
    expect((await get(hqAdmin, '/admin/attendance/999999')).status).toBe(404);
    expect((await get(mark, `/admin/attendance/${id}`)).status).toBe(403);
  });

  it('cannot reopen a shift while another one is open', async () => {
    const id = await lateRecord();
    await createAttendance({ userId: mark.id, workDate: today, clockInUtc: new Date(Date.now() - 60_000) });
    const res = await patch(hqAdmin, `/admin/attendance/${id}`, { clockOutUtc: null, reason: 'Reopen' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ALREADY_CLOCKED_IN');
  });

  it('reopens a shift when nothing else is open', async () => {
    const id = await createAttendance({
      userId: mark.id,
      workDate: today,
      clockInUtc: new Date(Date.now() - 2 * 3600_000),
      clockOutUtc: new Date(Date.now() - 3600_000),
    });
    const res = await patch(hqAdmin, `/admin/attendance/${id}`, {
      clockOutUtc: null,
      reason: 'Clocked out by mistake',
    });
    expect(res.status).toBe(200);
    expect(res.body.data.clockOutUtc).toBeNull();
    expect((await get(mark, '/attendance/current')).status).toBe(200);
  });

  it('deletes a record with its daily report and tells the employee', async () => {
    const id = await lateRecord();
    await scalar(
      `INSERT INTO dbo.DailyReports (AttendanceId, UserId, Summary, SubmittedUtc)
       OUTPUT INSERTED.ReportId VALUES (@a, @u, N'Work', SYSUTCDATETIME())`,
      (r) => r.input('a', id).input('u', mark.id),
    );
    const res = await del(hqAdmin, `/admin/attendance/${id}`, { reason: 'Recorded twice' });
    expect(res.status).toBe(200);
    expect(await scalar<number>(`SELECT COUNT(*) FROM dbo.Attendance WHERE AttendanceId = ${id}`)).toBe(0);
    expect(await scalar<number>(`SELECT COUNT(*) FROM dbo.DailyReports WHERE AttendanceId = ${id}`)).toBe(0);
    expect((await get(hqAdmin, `/admin/attendance/${id}`)).status).toBe(404);
    expect((await del(hqAdmin, `/admin/attendance/${id}`)).status).toBe(404);

    const messages = await inbox(mark);
    expect(messages.items[0]).toMatchObject({ title: 'Attendance record removed', type: 'ATTENDANCE' });
  });

  it('tells the employee about a record added by hand', async () => {
    const res = await post(hqAdmin, '/admin/attendance/manual', {
      userId: mark.id,
      workDate: day(2),
      clockInUtc: at(day(2), '09:00').toISOString(),
      clockOutUtc: at(day(2), '18:00').toISOString(),
      reason: 'Phone battery died',
    });
    expect(res.status).toBe(201);
    expect(res.body.data.manualReason).toBe('Phone battery died');
    expect((await inbox(mark)).items[0]).toMatchObject({ title: 'Attendance recorded', type: 'ATTENDANCE' });
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('leave edits', () => {
  const later = (n: number) => addDaysToWorkDate(today, n);
  const record = (user: TestUser, from: string, to: string) =>
    post(hqAdmin, '/admin/leaves', { userId: user.id, fromDate: from, toDate: to, reason: 'Annual leave' });

  it('lets an admin move approved leave and tells the employee', async () => {
    const id = (await record(mark, later(10), later(11))).body.data.id as number;
    const res = await patch(hqAdmin, `/admin/leaves/${id}`, { toDate: later(13), reason: 'Extended trip' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      fromDate: later(10),
      toDate: later(13),
      days: 4,
      reason: 'Extended trip',
      status: 'APPROVED',
    });
    await vi.waitFor(async () => {
      const titles = (await get(mark, '/me/notifications')).body.data.items.map(
        (n: { title: string }) => n.title,
      );
      expect(titles).toContain('Leave updated');
    });
  });

  it('refuses overlaps, ended leave, closed leave and other offices', async () => {
    const a = (await record(mark, later(10), later(11))).body.data.id as number;
    await record(mark, later(20), later(21));
    expect((await patch(hqAdmin, `/admin/leaves/${a}`, { toDate: later(20) })).status).toBe(400);
    // Its own dates do not count as an overlap.
    expect((await patch(hqAdmin, `/admin/leaves/${a}`, { fromDate: later(9) })).status).toBe(200);
    expect((await patch(hqAdmin, `/admin/leaves/${a}`, { fromDate: later(15) })).status).toBe(400); // after toDate
    expect((await patch(changiAdmin, `/admin/leaves/${a}`, { reason: 'x' })).status).toBe(403);
    expect((await patch(hqAdmin, '/admin/leaves/999999', { reason: 'x' })).status).toBe(404);
    expect((await patch(hqAdmin, `/admin/leaves/${a}`, {})).status).toBe(400);

    const past = (await record(john, day(0), day(1))).body.data.id as number;
    expect((await patch(hqAdmin, `/admin/leaves/${past}`, { reason: 'x' })).body.error.message).toMatch(
      /ended/,
    );

    await post(hqAdmin, `/admin/leaves/${a}/cancel`);
    expect((await patch(hqAdmin, `/admin/leaves/${a}`, { reason: 'x' })).status).toBe(400);
  });

  it('lets employees change their own pending requests only', async () => {
    const ask = await post(mark, '/me/leaves', { fromDate: later(5), toDate: later(5), reason: 'Errands' });
    const id = ask.body.data.id as number;
    const notify = vi.spyOn(pushService, 'notifyUsers');

    const res = await patch(mark, `/me/leaves/${id}`, { toDate: later(6), reason: 'Moving house' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'PENDING', days: 2, reason: 'Moving house' });
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.arrayContaining([hqAdmin.id, superAdmin.id]),
        expect.objectContaining({ title: 'Leave request changed' }),
      ),
    );

    expect((await patch(mark, `/me/leaves/${id}`, { fromDate: day(0) })).status).toBe(400); // past
    expect((await patch(john, `/me/leaves/${id}`, { reason: 'Mine now' })).status).toBe(404);
    expect((await patch(hqAdmin, `/me/leaves/${id}`, { reason: 'x' })).status).toBe(403);

    await post(hqAdmin, `/admin/leaves/${id}/approve`);
    expect((await patch(mark, `/me/leaves/${id}`, { reason: 'Again' })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('notification inbox', () => {
  it('keeps every push, newest first, with unread counts', async () => {
    await post(hqAdmin, '/admin/leaves', {
      userId: mark.id,
      fromDate: addDaysToWorkDate(today, 3),
      toDate: addDaysToWorkDate(today, 3),
      reason: 'Dentist',
    });
    await createTask({ assigneeId: mark.id, createdBy: hqAdmin.id, dueDate: today });
    await post(hqAdmin, '/admin/tasks', {
      title: 'Calibrate probes',
      assigneeIds: [mark.id],
      priority: 'HIGH',
      dueDate: addDaysToWorkDate(today, 1),
      dueTime: '17:00',
    });
    const page = await inbox(mark, 2);
    expect(page.items.map((n) => n.title)).toEqual(['New task assigned', 'Leave recorded']);
    expect(page.items[0]).toMatchObject({ type: 'TASK', data: { type: 'TASK' } });
    expect(page.unread).toBe(2);
    expect((await get(mark, '/me/notifications/unread-count')).body.data).toEqual({ unread: 2 });
    // Nothing went to John.
    expect((await get(john, '/me/notifications')).body.data.items).toEqual([]);
  });

  it('marks some or all read, filters unread and deletes', async () => {
    for (let i = 0; i < 3; i++) {
      void pushService.notifyUsers([mark.id], { title: `Note ${i}`, body: 'Body', data: { type: 'TEST' } });
    }
    const page = await inbox(mark, 3);
    const [newest, middle] = page.items as unknown as { id: number }[];

    let res = await post(mark, '/me/notifications/read', { ids: [newest!.id] });
    expect(res.body.data).toEqual({ unread: 2 });
    const unreadOnly = (await get(mark, '/me/notifications?unreadOnly=true')).body.data;
    expect(unreadOnly.items).toHaveLength(2);
    expect(unreadOnly.total).toBe(2);

    // Someone else cannot touch Mark's notifications.
    expect((await post(john, '/me/notifications/read', { ids: [middle!.id] })).body.data).toEqual({
      unread: 0,
    });
    expect((await del(john, `/me/notifications/${middle!.id}`)).status).toBe(404);

    res = await del(mark, `/me/notifications/${middle!.id}`);
    expect(res.body.data).toEqual({ unread: 1 });
    res = await post(mark, '/me/notifications/read', {});
    expect(res.body.data).toEqual({ unread: 0 });
    const all = (await get(mark, '/me/notifications?pageSize=1')).body.data;
    expect(all).toMatchObject({ total: 2, pageSize: 1, unread: 0 });
    expect(all.items).toHaveLength(1);
    expect(all.items[0].readUtc).toMatch(/Z$/);
  });

  it('stores announcements for everyone but not shift reminders', async () => {
    await post(hqAdmin, '/admin/announcements', {
      title: 'Hangar closed Friday',
      body: 'Maintenance',
      category: 'GENERAL',
      notify: true,
    });
    await inbox(lisa);
    await inbox(john);
    expect((await inbox(hqAdmin)).items[0]!.type).toBe('ANNOUNCEMENT');

    await runShiftReminder();
    const titles = (await get(mark, '/me/notifications')).body.data.items.map(
      (n: { title: string }) => n.title,
    );
    expect(titles).not.toContain('Your shift starts soon');
  });

  it('purges old notifications', async () => {
    void pushService.notifyUsers([mark.id], { title: 'Old', body: 'x' });
    await inbox(mark);
    await scalar(`UPDATE dbo.Notifications SET CreatedUtc = DATEADD(DAY, -100, SYSUTCDATETIME()); SELECT 1`);
    void pushService.notifyUsers([mark.id], { title: 'New', body: 'x' });
    await vi.waitFor(async () =>
      expect(await scalar<number>('SELECT COUNT(*) FROM dbo.Notifications')).toBe(2),
    );
    expect(await runPurgeNotifications()).toBe(1);
    expect(
      (await get(mark, '/me/notifications')).body.data.items.map((n: { title: string }) => n.title),
    ).toEqual(['New']);
  });

  it('needs a signed-in user', async () => {
    expect((await request(app).get('/api/v1/me/notifications')).status).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('reports', () => {
  const range = `from=${monday}&to=${friday}`;

  async function lastWeek() {
    // Mark: Monday on time (8h), Tuesday late (8h), approved leave Wednesday, absent Thursday and Friday.
    await createAttendance({
      userId: mark.id,
      workDate: day(0),
      clockInUtc: at(day(0), '09:00'),
      clockOutUtc: at(day(0), '17:00'),
    });
    await createAttendance({
      userId: mark.id,
      workDate: day(1),
      clockInUtc: at(day(1), '09:30'),
      clockOutUtc: at(day(1), '17:30'),
      isLate: true,
    });
    await post(hqAdmin, '/admin/leaves', {
      userId: mark.id,
      fromDate: day(2),
      toDate: day(2),
      reason: 'Sick',
    });
    // Lisa (Changi) worked every day.
    for (let i = 0; i < 5; i++) {
      await createAttendance({
        userId: lisa.id,
        workDate: day(i),
        clockInUtc: at(day(i), '08:30'),
        clockOutUtc: at(day(i), '16:30'),
      });
    }
  }

  it('summarises attendance per person for the admin’s offices', async () => {
    await lastWeek();
    const res = await get(hqAdmin, `/admin/reports/attendance?${range}`);
    expect(res.status).toBe(200);
    const report = res.body.data;
    expect(report).toMatchObject({ from: monday, to: friday, workingDays: 5 });
    expect(report.rows.map((r: { user: { name: string } }) => r.user.name)).toEqual(['John Lim', 'Mark Tan']);
    expect(report.rows[1]).toMatchObject({
      office: { id: hq, name: 'HQ' },
      present: 2,
      late: 1,
      manual: 0,
      leave: 1,
      absent: 2,
      totalMinutes: 960,
      avgMinutes: 480,
      attendanceRate: 50,
    });
    expect(report.rows[0]).toMatchObject({ present: 0, absent: 5, attendanceRate: 0 });
    expect(report.totals).toMatchObject({
      employees: 2,
      present: 2,
      absent: 7,
      leave: 1,
      attendanceRate: percent(2, 9),
    });
  });

  it('lets the super admin see every office or narrow to one', async () => {
    await lastWeek();
    const all = (await get(superAdmin, `/admin/reports/attendance?${range}`)).body.data;
    expect(all.rows).toHaveLength(3);
    const one = (await get(superAdmin, `/admin/reports/attendance?${range}&officeId=${changi}`)).body.data;
    expect(one.rows).toHaveLength(1);
    expect(one.rows[0]).toMatchObject({ present: 5, absent: 0, attendanceRate: 100, totalMinutes: 2400 });
    expect((await get(hqAdmin, `/admin/reports/attendance?${range}&officeId=${changi}`)).status).toBe(403);
  });

  it('summarises tasks per person', async () => {
    await createTask({ assigneeId: mark.id, createdBy: hqAdmin.id, dueDate: day(1), status: 'COMPLETED' });
    await createTask({ assigneeId: mark.id, createdBy: hqAdmin.id, dueDate: day(2) });
    await createTask({
      assigneeIds: [mark.id, john.id],
      createdBy: hqAdmin.id,
      dueDate: day(3),
      status: 'IN_PROGRESS',
    });
    await createTask({ assigneeId: mark.id, createdBy: hqAdmin.id, dueDate: addDaysToWorkDate(friday, 7) }); // outside
    const report = (await get(hqAdmin, `/admin/reports/tasks?${range}`)).body.data;
    const markRow = report.rows.find((r: { user: { id: number } }) => r.user.id === mark.id);
    expect(markRow).toMatchObject({
      assigned: 3,
      completed: 1,
      inProgress: 1,
      todo: 1,
      overdue: 2,
      completionRate: 33,
    });
    expect(report.totals).toMatchObject({ employees: 2, assigned: 4, completed: 1, inProgress: 2 });
  });

  it('summarises leave per person', async () => {
    await insertLeave(mark.id, day(0), day(1), 'APPROVED');
    await insertLeave(mark.id, addDaysToWorkDate(friday, 1), addDaysToWorkDate(friday, 3), 'APPROVED'); // Sat–Mon
    await insertLeave(john.id, day(3), day(3), 'REJECTED');
    await insertLeave(john.id, day(4), day(4), 'PENDING');
    const report = (
      await get(hqAdmin, `/admin/reports/leaves?from=${monday}&to=${addDaysToWorkDate(friday, 3)}`)
    ).body.data;
    const [johnRow, markRow] = report.rows;
    expect(markRow).toMatchObject({ approvedDays: 5, approvedWorkingDays: 3, approved: 2 });
    expect(johnRow).toMatchObject({ approvedDays: 0, pending: 1, rejected: 1 });
    expect(report.totals).toMatchObject({ approvedDays: 5, pending: 1, rejected: 1 });
  });

  it('downloads CSV', async () => {
    await lastWeek();
    const res = await get(hqAdmin, `/admin/reports/attendance?${range}&format=csv`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toContain(`attendance-${monday}-to-${friday}.csv`);
    const lines = res.text
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    expect(lines[0]).toBe(
      'Employee,Office,Present days,Late days,Missed clock-outs,Manual records,Leave days,Absent days,Holidays,Total hours,Time away (hours),Average hours,Attendance %',
    );
    expect(lines[2]).toBe('Mark Tan,HQ,2,1,0,0,1,2,0,16.00,0.00,8.00,50');

    for (const kind of ['tasks', 'leaves']) {
      const csv = await get(hqAdmin, `/admin/reports/${kind}?${range}&format=csv`);
      expect(csv.headers['content-type']).toMatch(/^text\/csv/);
      expect(csv.text).toContain('Mark Tan');
    }
  });

  it('lists everyone’s attendance date by date', async () => {
    await lastWeek();
    const saturday = addDaysToWorkDate(friday, 1);
    const res = await get(hqAdmin, `/admin/reports/attendance?from=${monday}&to=${saturday}&view=daily`);
    expect(res.status).toBe(200);
    const report = res.body.data;
    expect(report).toMatchObject({ from: monday, to: saturday, view: 'daily' });
    expect(report.days.map((d: { date: string }) => d.date)).toEqual([0, 1, 2, 3, 4, 5].map(day));
    type Row = { user: { name: string }; status: string };
    const markOn = (i: number) =>
      report.days[i].rows.find((r: Row) => r.user.name === 'Mark Tan') as Record<string, unknown>;
    expect(markOn(0)).toMatchObject({
      status: 'PRESENT',
      clockIn: '09:00',
      clockOut: '17:00',
      minutes: 480,
      method: 'GEOFENCE',
      office: { id: hq, name: 'HQ' },
    });
    expect(markOn(1)).toMatchObject({ status: 'LATE', clockIn: '09:30' });
    expect(markOn(2)).toMatchObject({ status: 'ON_LEAVE', clockIn: null, clockOut: null, minutes: null });
    expect(markOn(3)).toMatchObject({ status: 'ABSENT' });
    expect(markOn(5)).toMatchObject({ status: 'WEEKEND' });
    expect(report.days[1].rows.map((r: Row) => r.user.name)).toEqual(['John Lim', 'Mark Tan']); // HQ only
    expect(report.days[1]).toMatchObject({
      weekend: false,
      totals: { employees: 2, present: 1, late: 1, onLeave: 0, absent: 1 },
    });
    expect(report.days[5]).toMatchObject({ weekend: true, totals: { present: 0, absent: 0 } });
  });

  it('builds an attendance register with a status for every date', async () => {
    await lastWeek();
    const report = (await get(hqAdmin, `/admin/reports/attendance?${range}&view=register`)).body.data;
    expect(report).toMatchObject({ view: 'register', dates: [0, 1, 2, 3, 4].map(day) });
    expect(report.rows[1]).toMatchObject({
      user: { name: 'Mark Tan' },
      days: ['PRESENT', 'LATE', 'ON_LEAVE', 'ABSENT', 'ABSENT'],
      totals: { present: 2, late: 1, onLeave: 1, absent: 2 },
    });
  });

  it('lists the tasks due on each date', async () => {
    await createTask({ assigneeId: mark.id, createdBy: hqAdmin.id, dueDate: day(1), status: 'COMPLETED' });
    await createTask({
      assigneeIds: [mark.id, john.id],
      createdBy: hqAdmin.id,
      dueDate: day(3),
      dueTime: '15:30',
      title: 'Calibrate UT-04',
    });
    const report = (await get(hqAdmin, `/admin/reports/tasks?${range}&view=daily`)).body.data;
    expect(report.days).toHaveLength(5);
    expect(report.days[0]).toMatchObject({ rows: [], totals: { assigned: 0 } });
    expect(report.days[1].rows).toEqual([
      expect.objectContaining({ user: expect.objectContaining({ name: 'Mark Tan' }), status: 'COMPLETED' }),
    ]);
    expect(report.days[3].totals).toEqual({
      assigned: 2,
      completed: 0,
      awaitingApproval: 0,
      open: 2,
      overdue: 2,
    });
    expect(report.days[3].rows[0]).toMatchObject({
      task: { title: 'Calibrate UT-04', priority: expect.any(String) },
      status: 'TODO',
      due: '15:30',
      completedAt: null,
      onTime: null,
      overdue: true,
    });
  });

  it('lists who is off on each date', async () => {
    await insertLeave(mark.id, day(1), day(2), 'APPROVED');
    await insertLeave(john.id, day(2), day(2), 'PENDING');
    await insertLeave(john.id, day(4), day(4), 'REJECTED');
    const report = (await get(hqAdmin, `/admin/reports/leaves?${range}&view=daily`)).body.data;
    expect(report.days[0].rows).toEqual([]);
    expect(
      report.days[2].rows.map(
        (r: { user: { name: string }; status: string }) => `${r.user.name}/${r.status}`,
      ),
    ).toEqual(['John Lim/PENDING', 'Mark Tan/APPROVED']);
    expect(report.days[2].rows[1]).toMatchObject({ from: day(1), to: day(2), reason: 'Test' });
    expect(report.days[2].totals).toEqual({ approved: 1, pending: 1 });
    expect(report.days[4].rows).toEqual([]); // rejected leave is not listed
  });

  it('downloads day-by-day sheets and the attendance register', async () => {
    await lastWeek();
    const lines = (text: string) =>
      text
        .replace(/^\uFEFF/, '')
        .trim()
        .split('\r\n');

    const daily = await get(hqAdmin, `/admin/reports/attendance?${range}&view=daily&format=csv`);
    expect(daily.headers['content-disposition']).toContain(`attendance-daily-${monday}-to-${friday}.csv`);
    const rows = lines(daily.text);
    expect(rows[0]).toBe(
      'Date,Day,Employee,Office,Status,Clock in,Clock out,Missed clock-out,Hours,Time away (hours),Method,Clocked in at,Leave,Holiday,Note',
    );
    expect(rows).toHaveLength(1 + 5 * 2); // two HQ people, five weekdays
    expect(rows.find((r) => r.startsWith(`${day(0)},Mon,Mark Tan,`))).toMatch(
      /^[^,]+,Mon,Mark Tan,HQ,Present,09:00,17:00,,8.00,,App,(HQ)?,,,$/,
    );
    expect(rows).toContain(`${day(2)},Wed,Mark Tan,HQ,On leave,,,,,,,,CL,,`);

    const register = await get(hqAdmin, `/admin/reports/attendance?${range}&view=register&format=csv`);
    expect(register.headers['content-disposition']).toContain(
      `attendance-register-${monday}-to-${friday}.csv`,
    );
    const grid = lines(register.text);
    expect(grid[0]).toMatch(/^Employee,Office,Mon \d{2} \w{3},Tue/);
    expect(grid[0]).toMatch(/,Present,Late,On leave,Holidays,Absent$/);
    expect(grid[2]).toBe('Mark Tan,HQ,P,L,LV,A,A,2,1,1,0,2');
    expect(grid.at(-1)).toContain('Key: P = Present');

    for (const kind of ['tasks', 'leaves']) {
      const csv = await get(hqAdmin, `/admin/reports/${kind}?${range}&view=daily&format=csv`);
      expect(csv.status).toBe(200);
      expect(lines(csv.text)[0]).toMatch(/^(Due date|Date),Day,Employee,Office/);
    }
  });

  it('offers the register for attendance only', async () => {
    const res = await get(hqAdmin, '/admin/reports/tasks?view=register');
    expect(res.status).toBe(400);
    expect(res.body.error.details.fields[0].field).toBe('view');
    expect((await get(hqAdmin, '/admin/reports/leaves?view=weekly')).status).toBe(400);
  });

  it('defaults to this month and validates the range', async () => {
    const res = await get(hqAdmin, '/admin/reports/attendance');
    expect(res.status).toBe(200);
    expect(res.body.data.from).toBe(`${today.slice(0, 7)}-01`);
    expect(res.body.data.to).toBe(today);
    expect((await get(hqAdmin, `/admin/reports/tasks?from=${friday}&to=${monday}`)).status).toBe(400);
    expect((await get(hqAdmin, `/admin/reports/leaves?from=2025-01-01&to=2026-06-01`)).status).toBe(400);
    expect((await get(hqAdmin, '/admin/reports/attendance?format=pdf')).status).toBe(400);
    expect((await get(mark, '/admin/reports/attendance')).status).toBe(403);
  });

  it('still lists daily reports at /admin/reports', async () => {
    expect((await get(hqAdmin, `/admin/reports?date=${today}`)).status).toBe(200);
  });
});

describe('report helpers', () => {
  it('lists every date in a range', () => {
    expect(datesBetween('2026-02-27', '2026-03-02')).toEqual([
      '2026-02-27',
      '2026-02-28',
      '2026-03-01',
      '2026-03-02',
    ]);
    expect(datesBetween('2026-03-02', '2026-03-01')).toEqual([]);
  });

  it('quotes CSV fields and defuses formulas', () => {
    expect(csvField('Plain')).toBe('Plain');
    expect(csvField('Tan, Mark')).toBe('"Tan, Mark"');
    expect(csvField('Say "hi"')).toBe('"Say ""hi"""');
    expect(csvField('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvField(-5)).toBe('-5');
  });
});
