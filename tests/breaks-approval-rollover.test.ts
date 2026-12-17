import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closePool } from '../src/db/pool';
import { runAutoClockOut } from '../src/jobs/autoClockOut.job';
import { runReminders } from '../src/jobs/reminders.job';
import { runRollOverTasks } from '../src/jobs/rollOverTasks.job';
import { pushService } from '../src/services/push.service';
import { addDaysToWorkDate, combineWorkDateAndTime, todayWorkDate } from '../src/utils/time';
import {
  app,
  auth,
  createAttendance,
  createOffice,
  createTask,
  createUser,
  pointNorth,
  resetDb,
  scalar,
  type TestUser,
} from './helpers';

let officeId: number;
let otherOffice: number;
let admin: TestUser;
let otherAdmin: TestUser;
let mark: TestUser;
let john: TestUser;
const today = todayWorkDate();

beforeEach(async () => {
  await resetDb();
  officeId = await createOffice();
  otherOffice = await createOffice({ name: 'Changi', lat: 1.3644, lng: 103.9915, radius: 200 });
  admin = await createUser(officeId, { role: 'ADMIN', name: 'Admin' });
  otherAdmin = await createUser(otherOffice, { role: 'ADMIN', name: 'Changi Admin' });
  mark = await createUser(officeId, { name: 'Mark Tan' });
  john = await createUser(officeId, { name: 'John Lim' });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closePool();
});

const fix = (meters: number) => ({ ...pointNorth(meters), accuracy: 10, isMocked: false });
const get = (user: TestUser, path: string) => request(app).get(`/api/v1${path}`).set(auth(user));
const post = (user: TestUser, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(auth(user)).send(body);
const patch = (user: TestUser, path: string, body: object) =>
  request(app).patch(`/api/v1${path}`).set(auth(user)).send(body);

/** Moves the user's open shift (and any open break) back in time, so durations are measurable. */
async function shiftStartedMinutesAgo(userId: number, minutes: number) {
  await scalar(
    `UPDATE dbo.Attendance SET ClockInUtc = DATEADD(MINUTE, -@m, SYSUTCDATETIME())
      OUTPUT INSERTED.AttendanceId WHERE UserId = @u AND ClockOutUtc IS NULL`,
    (r) => r.input('m', minutes).input('u', userId),
  );
}
async function breakStartedMinutesAgo(userId: number, minutes: number) {
  await scalar(
    `UPDATE dbo.AttendanceBreaks SET StartUtc = DATEADD(MINUTE, -@m, SYSUTCDATETIME())
      OUTPUT INSERTED.BreakId WHERE UserId = @u AND EndUtc IS NULL`,
    (r) => r.input('m', minutes).input('u', userId),
  );
}

describe('step out / back in', () => {
  it('needs an open shift', async () => {
    const res = await post(mark, '/attendance/step-out', { reason: 'LUNCH', note: null });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NO_OPEN_SHIFT');
  });

  it('steps out, refuses a second step-out, and comes back inside the geofence', async () => {
    expect((await post(mark, '/attendance/clock-in', fix(20))).status).toBe(201);
    const out = await post(mark, '/attendance/step-out', { reason: 'PERMISSION', note: 'Bank' });
    expect(out.status).toBe(201);
    expect(out.body.data).toMatchObject({
      clockOutUtc: null,
      breakMinutes: 0,
      onBreak: { reason: 'PERMISSION', note: 'Bank', startUtc: expect.stringMatching(/Z$/) },
    });

    const again = await post(mark, '/attendance/step-out', { reason: 'LUNCH', note: null });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_ON_BREAK');

    // Still a "clock-in" for the day: a second clock-in is refused while stepped out.
    expect((await post(mark, '/attendance/clock-in', fix(20))).status).toBe(409);

    // Back in is checked like a clock-in.
    const outside = await post(mark, '/attendance/back-in', fix(400));
    expect(outside.status).toBe(422);
    expect(outside.body.error.code).toBe('OUTSIDE_GEOFENCE');

    await shiftStartedMinutesAgo(mark.id, 120);
    await breakStartedMinutesAgo(mark.id, 30);
    const back = await post(mark, '/attendance/back-in', fix(30));
    expect(back.status).toBe(200);
    expect(back.body.data).toMatchObject({ onBreak: null, breakMinutes: 30 });
    expect(
      await scalar<string>('SELECT EndedBy FROM dbo.AttendanceBreaks WHERE UserId = @u', (r) =>
        r.input('u', mark.id),
      ),
    ).toBe('BACK_IN');

    // Time away does not count as worked time.
    const current = (await get(mark, '/attendance/current')).body.data;
    expect(current.attendance.onBreak).toBeNull();
    expect(current.elapsedMinutes).toBeGreaterThanOrEqual(89);
    expect(current.elapsedMinutes).toBeLessThanOrEqual(91);

    // Back in twice is refused.
    const twice = await post(mark, '/attendance/back-in', fix(30));
    expect(twice.status).toBe(404);
    expect(twice.body.error.code).toBe('NOT_ON_BREAK');
  });

  it('clocking out ends the break, and the shift cannot be reopened the same day', async () => {
    await post(mark, '/attendance/clock-in', fix(20));
    await post(mark, '/attendance/step-out', { reason: 'OFFICIAL', note: 'Client visit' });
    await shiftStartedMinutesAgo(mark.id, 240);
    await breakStartedMinutesAgo(mark.id, 60);
    const out = await post(mark, '/attendance/clock-out', {
      ...fix(20),
      summary: 'Visited the client.',
      carryOverTaskIds: [],
    });
    expect(out.status).toBe(200);
    expect(out.body.data.attendance.breakMinutes).toBe(60);
    expect(out.body.data.attendance.durationMinutes).toBeGreaterThanOrEqual(179);
    expect(out.body.data.attendance.durationMinutes).toBeLessThanOrEqual(181);
    expect(
      await scalar<string>('SELECT EndedBy FROM dbo.AttendanceBreaks WHERE UserId = @u', (r) =>
        r.input('u', mark.id),
      ),
    ).toBe('CLOCK_OUT');

    const again = await post(mark, '/attendance/clock-in', fix(20));
    expect(again.status).toBe(409);
  });

  it('the auto clock-out ends a break that was never closed', async () => {
    await post(mark, '/attendance/clock-in', fix(20));
    await post(mark, '/attendance/step-out', { reason: 'PERSONAL', note: null });
    const closed = await runAutoClockOut(combineWorkDateAndTime(addDaysToWorkDate(today, 1), '00:30'));
    expect(closed).toHaveLength(1);
    expect(
      await scalar<string>('SELECT EndedBy FROM dbo.AttendanceBreaks WHERE UserId = @u', (r) =>
        r.input('u', mark.id),
      ),
    ).toBe('AUTO');
  });

  it('admins see who has stepped out on the live board, the overview and the record', async () => {
    await post(mark, '/attendance/clock-in', fix(20));
    await post(john, '/attendance/clock-in', fix(20));
    const out = await post(mark, '/attendance/step-out', { reason: 'LUNCH', note: null });

    const live = (await get(admin, '/admin/attendance/live')).body.data;
    const markRow = live.find((r: { user: { id: number } }) => r.user.id === mark.id);
    expect(markRow).toMatchObject({
      onBreak: { reason: 'LUNCH', startUtc: expect.stringMatching(/Z$/) },
    });
    const johnRow = live.find((r: { user: { id: number } }) => r.user.id === john.id);
    expect(johnRow.onBreak).toBeNull();

    const overview = (await get(admin, '/admin/overview')).body.data;
    expect(overview).toMatchObject({ inOffice: 2, onBreak: 1 });

    await breakStartedMinutesAgo(mark.id, 45);
    await post(mark, '/attendance/back-in', fix(20));
    const record = (await get(admin, `/admin/attendance/${out.body.data.id}`)).body.data;
    expect(record.breakMinutes).toBe(45);
    expect(record.breaks).toEqual([
      {
        id: expect.any(Number),
        reason: 'LUNCH',
        note: null,
        startUtc: expect.stringMatching(/Z$/),
        endUtc: expect.stringMatching(/Z$/),
        endedBy: 'BACK_IN',
      },
    ]);
  });
});

describe('task approval', () => {
  async function markDone(user: TestUser, id: number) {
    await patch(user, `/tasks/${id}/status`, { status: 'IN_PROGRESS' });
    return patch(user, `/tasks/${id}/status`, { status: 'COMPLETED' });
  }
  const review = (user: TestUser, id: number, body: object) => post(user, `/admin/tasks/${id}/review`, body);

  it('asks the office admin to approve, then approves', async () => {
    const id = await createTask({ assigneeId: mark.id, createdBy: admin.id, dueDate: today });
    const notify = vi.spyOn(pushService, 'notifyUsers').mockResolvedValue();
    const done = await markDone(mark, id);
    expect(done.body.data).toMatchObject({ status: 'COMPLETED', reviewStatus: 'PENDING' });
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        [admin.id],
        expect.objectContaining({
          title: 'Task awaiting approval',
          data: expect.objectContaining({ type: 'TASK_REVIEW' }),
        }),
      ),
    );

    // Listed under "awaiting approval" and counted.
    const waiting = (await get(admin, '/admin/tasks?review=PENDING')).body.data;
    expect(waiting.items.map((t: { id: number }) => t.id)).toEqual([id]);
    expect((await get(admin, '/admin/tasks/stats')).body.data.awaitingApproval).toBe(1);

    // Another office's admin can't review it.
    expect((await review(otherAdmin, id, { decision: 'APPROVE', userId: mark.id })).status).toBe(403);

    const approved = await review(admin, id, { decision: 'APPROVE', userId: mark.id });
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe('COMPLETED');
    expect(approved.body.data.assignees[0]).toMatchObject({
      reviewStatus: 'APPROVED',
      reviewedBy: expect.objectContaining({ id: admin.id }),
    });
    expect(notify).toHaveBeenCalledWith([mark.id], expect.objectContaining({ title: 'Task approved' }));
    expect((await get(admin, '/admin/tasks?review=PENDING')).body.data.total).toBe(0);

    // Approved work can't be reopened by the employee.
    const reopen = await patch(mark, `/tasks/${id}/status`, { status: 'IN_PROGRESS' });
    expect(reopen.status).toBe(409);
    expect(reopen.body.error.code).toBe('ALREADY_APPROVED');

    // Approving twice is refused.
    const twice = await review(admin, id, { decision: 'APPROVE', userId: mark.id });
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('NOT_AWAITING_APPROVAL');
  });

  it('sends it back with a note', async () => {
    const id = await createTask({ assigneeId: mark.id, createdBy: admin.id, dueDate: today });
    vi.spyOn(pushService, 'notifyUsers').mockResolvedValue();
    await markDone(mark, id);

    expect((await review(admin, id, { decision: 'SEND_BACK', userId: mark.id })).status).toBe(400);
    const back = await review(admin, id, {
      decision: 'SEND_BACK',
      userId: mark.id,
      note: 'Photos are missing',
    });
    expect(back.status).toBe(200);
    const mine = (await get(mark, `/tasks/${id}`)).body.data;
    expect(mine).toMatchObject({
      status: 'IN_PROGRESS',
      reviewStatus: null,
      reviewNote: 'Photos are missing',
    });

    // Done again: waiting once more, and the old note is cleared.
    const again = await markDone(mark, id);
    expect(again.body.data).toMatchObject({ reviewStatus: 'PENDING', reviewNote: null });
  });

  it('reassigns it to someone else', async () => {
    const id = await createTask({ assigneeId: mark.id, createdBy: admin.id, dueDate: today });
    const notify = vi.spyOn(pushService, 'notifyUsers').mockResolvedValue();
    await markDone(mark, id);

    const res = await review(admin, id, {
      decision: 'REASSIGN',
      userId: mark.id,
      toUserId: john.id,
      note: 'John knows this machine',
    });
    expect(res.status).toBe(200);
    expect(res.body.data.assignees.map((a: { id: number }) => a.id)).toEqual([john.id]);
    expect(res.body.data.status).toBe('TODO');
    expect(notify).toHaveBeenCalledWith(
      [john.id],
      expect.objectContaining({ title: 'Task reassigned to you' }),
    );
    expect(notify).toHaveBeenCalledWith(
      [mark.id],
      expect.objectContaining({ data: expect.objectContaining({ type: 'TASK_REASSIGNED' }) }),
    );
    expect((await get(mark, `/tasks/${id}`)).status).toBe(403);
  });
});

describe('roll-over of unfinished tasks', () => {
  it('moves overdue unfinished parts to today and leaves finished ones', async () => {
    const yesterday = addDaysToWorkDate(today, -1);
    const todo = await createTask({
      assigneeId: mark.id,
      createdBy: admin.id,
      dueDate: yesterday,
      dueTime: '15:30',
    });
    const started = await createTask({
      assigneeId: mark.id,
      createdBy: admin.id,
      dueDate: yesterday,
      status: 'IN_PROGRESS',
    });
    const done = await createTask({
      assigneeId: mark.id,
      createdBy: admin.id,
      dueDate: yesterday,
      status: 'COMPLETED',
    });
    const notify = vi.spyOn(pushService, 'notifyUsers').mockResolvedValue();

    expect(await runRollOverTasks()).toBe(2);
    const part = (taskId: number) =>
      scalar<string>(
        `SELECT CONCAT(Status, '|', CONVERT(char(10), DueWorkDate, 23)) FROM dbo.TaskAssignees WHERE TaskId = @t`,
        (r) => r.input('t', taskId),
      );
    expect(await part(todo)).toBe(`CARRIED_OVER|${today}`);
    expect(await part(started)).toBe(`IN_PROGRESS|${today}`);
    expect(await part(done)).toBe(`COMPLETED|${yesterday}`);
    expect(notify).toHaveBeenCalledWith(
      [mark.id],
      expect.objectContaining({ data: { type: 'TASKS_CARRIED_OVER', date: today } }),
    );

    // Nothing left to move the second time.
    expect(await runRollOverTasks()).toBe(0);
  });

  it('skips a holiday and lands on the next working day', async () => {
    await scalar(
      `INSERT INTO dbo.Holidays (HolidayDate, Name, OfficeId, CreatedBy) OUTPUT INSERTED.HolidayId
       VALUES (@d, N'Office closed', NULL, @u)`,
      (r) => r.input('d', today).input('u', admin.id),
    );
    vi.spyOn(pushService, 'notifyUsers').mockResolvedValue();
    const id = await createTask({
      assigneeId: mark.id,
      createdBy: admin.id,
      dueDate: addDaysToWorkDate(today, -1),
    });
    expect(await runRollOverTasks()).toBe(1);
    const due = await scalar<string>(
      'SELECT CONVERT(char(10), DueWorkDate, 23) FROM dbo.TaskAssignees WHERE TaskId = @t',
      (r) => r.input('t', id),
    );
    expect(due > today).toBe(true);
  });
});

describe('reminders', () => {
  const at = (time: string) => combineWorkDateAndTime(today, time);

  it('reminds once before a task is due, once when it is overdue, and again after it moves', async () => {
    const id = await createTask({
      assigneeId: mark.id,
      createdBy: admin.id,
      dueDate: today,
      dueTime: '17:00',
    });
    await createTask({
      assigneeId: john.id,
      createdBy: admin.id,
      dueDate: today,
      dueTime: '17:00',
      status: 'COMPLETED',
    });
    const notify = vi.spyOn(pushService, 'notifyUsers').mockResolvedValue();

    expect((await runReminders(at('15:30'))).dueSoon).toBe(0);
    expect((await runReminders(at('16:10'))).dueSoon).toBe(1);
    expect(notify).toHaveBeenCalledWith(
      [mark.id],
      expect.objectContaining({ data: { type: 'TASK_DUE_SOON', taskId: String(id) } }),
    );
    expect((await runReminders(at('16:30'))).dueSoon).toBe(0);

    expect((await runReminders(at('17:05'))).overdue).toBe(1);
    expect(notify).toHaveBeenCalledWith(
      [mark.id],
      expect.objectContaining({ title: 'Task overdue', data: { type: 'TASK_OVERDUE', taskId: String(id) } }),
    );
    expect((await runReminders(at('17:10'))).overdue).toBe(0);

    // Due later now (e.g. edited): reminded again for the new time.
    await scalar(
      `UPDATE dbo.TaskAssignees SET DueUtc = DATEADD(HOUR, 2, DueUtc) OUTPUT INSERTED.TaskId WHERE TaskId = @t`,
      (r) => r.input('t', id),
    );
    expect((await runReminders(at('18:10'))).dueSoon).toBe(1);
  });

  it('reminds someone still clocked in after their shift to clock out, once', async () => {
    await createAttendance({ userId: mark.id, workDate: today, clockInUtc: at('09:00') });
    await createAttendance({
      userId: john.id,
      workDate: today,
      clockInUtc: at('09:00'),
      clockOutUtc: at('18:00'),
    });
    await createTask({ assigneeId: mark.id, createdBy: admin.id, dueDate: today, dueTime: '20:00' });
    const notify = vi.spyOn(pushService, 'notifyUsers').mockResolvedValue();
    const shiftEnd = await scalar<Date>('SELECT ShiftEnd FROM dbo.Users WHERE UserId = @u', (r) =>
      r.input('u', mark.id),
    );
    const end = shiftEnd.toISOString().slice(11, 16);
    const after = new Date(combineWorkDateAndTime(today, end).getTime() + 20 * 60_000);

    expect((await runReminders(new Date(after.getTime() - 10 * 60_000))).clockOut).toEqual([]);
    expect((await runReminders(after)).clockOut).toEqual([mark.id]);
    expect(notify).toHaveBeenCalledWith(
      [mark.id],
      expect.objectContaining({
        title: 'Remember to clock out',
        body: expect.stringContaining('1 task is not done yet'),
        data: { type: 'CLOCK_OUT_REMINDER' },
      }),
      { inbox: false },
    );
    expect((await runReminders(new Date(after.getTime() + 30 * 60_000))).clockOut).toEqual([]);
  });
});

describe('reports', () => {
  it('count a task as completed only once approved, and show time away', async () => {
    const id = await createTask({ assigneeId: mark.id, createdBy: admin.id, dueDate: today });
    vi.spyOn(pushService, 'notifyUsers').mockResolvedValue();
    await patch(mark, `/tasks/${id}/status`, { status: 'IN_PROGRESS' });
    await patch(mark, `/tasks/${id}/status`, { status: 'COMPLETED' });
    const range = `from=${today}&to=${today}`;
    const markRow = (r: { rows: { user: { id: number } }[] }) => r.rows.find((x) => x.user.id === mark.id);

    let report = (await get(admin, `/admin/reports/tasks?${range}`)).body.data;
    expect(markRow(report)).toMatchObject({ assigned: 1, completed: 0, awaitingApproval: 1 });
    const daily = (await get(admin, `/admin/reports/tasks?${range}&view=daily`)).body.data;
    expect(daily.days[0].rows[0]).toMatchObject({ status: 'COMPLETED', review: 'PENDING' });
    expect(daily.days[0].totals).toMatchObject({ completed: 0, awaitingApproval: 1, open: 0 });

    await post(admin, `/admin/tasks/${id}/review`, { decision: 'APPROVE', userId: mark.id });
    report = (await get(admin, `/admin/reports/tasks?${range}`)).body.data;
    expect(markRow(report)).toMatchObject({ completed: 1, awaitingApproval: 0, completionRate: 100 });

    await post(mark, '/attendance/clock-in', fix(20));
    await post(mark, '/attendance/step-out', { reason: 'LUNCH', note: null });
    await breakStartedMinutesAgo(mark.id, 40);
    await post(mark, '/attendance/back-in', fix(20));
    const attendance = (await get(admin, `/admin/reports/attendance?${range}`)).body.data;
    expect(markRow(attendance)).toMatchObject({ present: 1, awayMinutes: 40 });
    const csv = (await get(admin, `/admin/reports/attendance?${range}&view=daily&format=csv`)).text;
    expect(csv.split('\r\n')[0]).toContain('Time away (hours)');
  });
});
