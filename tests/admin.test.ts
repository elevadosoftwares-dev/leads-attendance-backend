import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool } from '../src/db/pool';
import { detachAdminNamespace } from '../src/services/realtime.service';
import { createSocketServer } from '../src/socket';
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
let admin: TestUser;
let mark: TestUser;
let john: TestUser;
let sarah: TestUser;
let david: TestUser;
let emma: TestUser;
const today = todayWorkDate();
const yesterday = addDaysToWorkDate(today, -1);
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

beforeEach(async () => {
  await resetDb();
  officeId = await createOffice();
  admin = await createUser(officeId, { role: 'ADMIN', name: 'Admin' });
  mark = await createUser(officeId, { name: 'Mark Tan' });
  john = await createUser(officeId, { name: 'John Lim' });
  sarah = await createUser(officeId, { name: 'Sarah Lee' });
  david = await createUser(officeId, { name: 'David Ng' });
  emma = await createUser(officeId, { name: 'Emma Koh' });
  await createUser(officeId, { name: 'Inactive Person', isActive: false });
});

afterAll(async () => {
  await closePool();
});

const addLeave = (user: TestUser, fromDate: string, toDate: string) =>
  request(app)
    .post('/api/v1/admin/leaves')
    .set(auth(admin))
    .send({ userId: user.id, fromDate, toDate, reason: 'Annual leave' });

/** john: on time & open, sarah: late & open, david: late & clocked out, emma: on leave, mark: absent. */
async function scenario() {
  await createAttendance({ userId: john.id, workDate: today, clockInUtc: minutesAgo(60) });
  await createAttendance({ userId: sarah.id, workDate: today, clockInUtc: minutesAgo(30), isLate: true });
  await createAttendance({
    userId: david.id,
    workDate: today,
    clockInUtc: minutesAgo(300),
    clockOutUtc: minutesAgo(10),
    isLate: true,
  });
  await addLeave(emma, yesterday, addDaysToWorkDate(today, 1));
}

describe('GET /admin/attendance/live', () => {
  it('derives a live status per active employee', async () => {
    await scenario();
    const res = await request(app).get('/api/v1/admin/attendance/live').set(auth(admin));
    expect(res.status).toBe(200);
    const byName = Object.fromEntries(
      res.body.data.map((r: { user: { name: string }; status: string }) => [r.user.name, r.status]),
    );
    expect(byName).toEqual({
      'David Ng': 'CLOCKED_OUT',
      'Emma Koh': 'ON_LEAVE',
      'John Lim': 'IN_OFFICE',
      'Mark Tan': 'ABSENT',
      'Sarah Lee': 'LATE',
    });
    const johnRow = res.body.data.find((r: { user: { id: number } }) => r.user.id === john.id);
    expect(johnRow).toEqual({
      user: { id: john.id, name: 'John Lim', initials: 'JL' },
      status: 'IN_OFFICE',
      clockInUtc: expect.stringMatching(/Z$/),
      clockOutUtc: null,
      isLate: false,
      office: { id: officeId, name: 'LEADS Office Geofence' },
      shiftOffice: { id: officeId, name: 'LEADS Office Geofence' },
      leaveHalfDay: null,
      holiday: null,
      onBreak: null,
      breakMinutes: 0,
    });
    // A late employee who has clocked out shows as clocked out, with both times.
    const davidRow = res.body.data.find((r: { user: { id: number } }) => r.user.id === david.id);
    expect(davidRow).toMatchObject({
      status: 'CLOCKED_OUT',
      clockInUtc: expect.stringMatching(/Z$/),
      clockOutUtc: expect.stringMatching(/Z$/),
      isLate: true,
    });
    const markRow = res.body.data.find((r: { user: { id: number } }) => r.user.id === mark.id);
    expect(markRow).toMatchObject({ clockInUtc: null, clockOutUtc: null, isLate: false });
  });

  it('is admin only', async () => {
    const res = await request(app).get('/api/v1/admin/attendance/live').set(auth(mark));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });
});

describe('GET /admin/overview', () => {
  it('summarises today in SG time', async () => {
    await scenario();
    // Today: 1 of 4 tasks completed (25%). Yesterday: 1 of 2 (50%). Delta: -25.
    await createTask({ assigneeId: mark.id, createdBy: admin.id, dueDate: today, status: 'COMPLETED' });
    await createTask({ assigneeId: mark.id, createdBy: admin.id, dueDate: today });
    await createTask({ assigneeId: john.id, createdBy: admin.id, dueDate: today, status: 'IN_PROGRESS' });
    await createTask({ assigneeId: john.id, createdBy: admin.id, dueDate: today, status: 'CARRIED_OVER' });
    await createTask({ assigneeId: john.id, createdBy: admin.id, dueDate: yesterday, status: 'COMPLETED' });
    await createTask({ assigneeId: john.id, createdBy: admin.id, dueDate: yesterday });
    // Yesterday's attendance must not count.
    await createAttendance({
      userId: mark.id,
      workDate: yesterday,
      clockInUtc: minutesAgo(1500),
      isLate: true,
    });

    const res = await request(app).get('/api/v1/admin/overview').set(auth(admin));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      totalEmployees: 5,
      inOffice: 2,
      onBreak: 0,
      inOfficePct: 40,
      clockedOut: 1,
      late: { count: 2, names: ['David Ng', 'Sarah Lee'] },
      onLeave: 1,
      onHoliday: 0,
      onWeekend: 0,
      holiday: null,
      taskCompletionPct: 25,
      taskCompletionDeltaPct: -25,
    });
  });

  it('handles an empty day', async () => {
    const res = await request(app).get('/api/v1/admin/overview').set(auth(admin));
    expect(res.body.data).toMatchObject({
      inOffice: 0,
      inOfficePct: 0,
      clockedOut: 0,
      taskCompletionPct: 0,
      taskCompletionDeltaPct: null,
    });
  });

  it('has no task delta when yesterday had no tasks due', async () => {
    await createTask({ assigneeId: mark.id, createdBy: admin.id, dueDate: today, status: 'COMPLETED' });
    const res = await request(app).get('/api/v1/admin/overview').set(auth(admin));
    expect(res.body.data).toMatchObject({ taskCompletionPct: 100, taskCompletionDeltaPct: null });
  });
});

describe('GET /admin/users', () => {
  it('lists active users, optionally by role', async () => {
    const all = await request(app).get('/api/v1/admin/users').set(auth(admin));
    expect(all.body.data).toHaveLength(6);
    const employees = await request(app).get('/api/v1/admin/users?role=EMPLOYEE').set(auth(admin));
    expect(employees.body.data).toHaveLength(5);
    expect(employees.body.data[0]).toEqual({
      id: david.id,
      name: 'David Ng',
      email: david.email,
      initials: 'DN',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      shiftStart: '09:00',
      shiftEnd: '18:00',
      createdUtc: expect.stringMatching(/Z$/),
      office: { id: officeId, name: 'LEADS Office Geofence' },
      linkedOffices: [],
      device: null,
    });
    expect((await request(app).get('/api/v1/admin/users?role=BOSS').set(auth(admin))).status).toBe(400);
  });
});

describe('POST /admin/attendance/manual', () => {
  const manual = (body: object) =>
    request(app)
      .post('/api/v1/admin/attendance/manual')
      .set(auth(admin))
      .send({
        userId: mark.id,
        workDate: yesterday,
        clockInUtc: combineWorkDateAndTime(yesterday, '09:05').toISOString(),
        clockOutUtc: combineWorkDateAndTime(yesterday, '18:05').toISOString(),
        reason: 'Phone battery died',
        ...body,
      });

  it('creates a MANUAL record, recomputes lateness and stores the creator', async () => {
    const res = await manual({});
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({
      id: expect.any(Number),
      workDate: yesterday,
      clockInUtc: combineWorkDateAndTime(yesterday, '09:05').toISOString().replace('.000Z', 'Z'),
      clockOutUtc: combineWorkDateAndTime(yesterday, '18:05').toISOString().replace('.000Z', 'Z'),
      durationMinutes: 540,
      method: 'MANUAL',
      isLate: false,
      clockInDistanceMeters: null,
      office: { id: officeId, name: 'LEADS Office Geofence' },
      manualReason: 'Phone battery died',
      correction: null,
      timezone: 'Asia/Singapore',
      breakMinutes: 0,
      onBreak: null,
      missedClockOut: false,
    });
    expect(await scalar<number>('SELECT CreatedBy FROM dbo.Attendance')).toBe(admin.id);
    expect(await scalar<string>('SELECT ManualReason FROM dbo.Attendance')).toBe('Phone battery died');

    const late = await manual({
      userId: john.id,
      clockInUtc: combineWorkDateAndTime(yesterday, '09:11').toISOString(),
    });
    expect(late.body.data.isLate).toBe(true);
  });

  it('rejects a record that overlaps an existing one for that user and date', async () => {
    expect((await manual({})).status).toBe(201);
    const again = await manual({});
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_CLOCKED_IN');
  });

  it('rejects an open manual record while the user has an open shift', async () => {
    await createAttendance({ userId: mark.id, workDate: today, clockInUtc: minutesAgo(10) });
    const res = await manual({ clockOutUtc: null });
    expect(res.status).toBe(409);
  });

  it('validates reason, ordering, work date and future times', async () => {
    expect((await manual({ reason: '' })).status).toBe(400);
    expect(
      (await manual({ clockOutUtc: combineWorkDateAndTime(yesterday, '08:00').toISOString() })).body.error
        .code,
    ).toBe('VALIDATION_ERROR');
    expect((await manual({ workDate: today })).status).toBe(400);
    expect(
      (
        await manual({
          workDate: addDaysToWorkDate(today, 1),
          clockInUtc: combineWorkDateAndTime(addDaysToWorkDate(today, 1), '09:00').toISOString(),
          clockOutUtc: null,
        })
      ).status,
    ).toBe(400);
    expect((await manual({ userId: admin.id })).status).toBe(400);
  });
});

describe('GET /admin/reports', () => {
  it('lists the day’s reports with duration', async () => {
    const shift = await createAttendance({
      userId: mark.id,
      workDate: today,
      clockInUtc: combineWorkDateAndTime(today, '00:00'),
      clockOutUtc: combineWorkDateAndTime(today, '00:45'),
    });
    await scalar(
      `INSERT INTO dbo.DailyReports (AttendanceId, UserId, Summary, Blockers, SubmittedUtc)
       OUTPUT INSERTED.ReportId VALUES (@a, @u, N'Did things', N'None', SYSUTCDATETIME())`,
      (r) => r.input('a', shift).input('u', mark.id),
    );
    const res = await request(app).get(`/api/v1/admin/reports?date=${today}`).set(auth(admin));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      {
        reportId: expect.any(Number),
        user: { id: mark.id, name: 'Mark Tan', initials: 'MT' },
        summary: 'Did things',
        blockers: 'None',
        notes: null,
        submittedUtc: expect.stringMatching(/Z$/),
        durationMinutes: 45,
      },
    ]);
    const other = await request(app).get(`/api/v1/admin/reports?date=${yesterday}`).set(auth(admin));
    expect(other.body.data).toEqual([]);
  });
});

describe('Socket.IO /admin namespace', () => {
  async function startServer() {
    const server = http.createServer(app);
    const io = createSocketServer(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const url = `http://localhost:${(server.address() as AddressInfo).port}/admin`;
    const close = async () => {
      detachAdminNamespace();
      await io.close();
    };
    return { url, close };
  }

  const connectAs = (url: string, token: string | undefined) =>
    new Promise<Socket>((resolve, reject) => {
      const socket = connect(url, {
        auth: token ? { token } : {},
        transports: ['websocket'],
        reconnection: false,
      });
      socket.on('connect', () => resolve(socket));
      socket.on('connect_error', (err) => {
        socket.close();
        reject(err);
      });
    });

  it('only accepts admin tokens', async () => {
    const { url, close } = await startServer();
    try {
      await expect(connectAs(url, mark.token)).rejects.toThrow('FORBIDDEN');
      await expect(connectAs(url, undefined)).rejects.toThrow('UNAUTHORIZED');
      await expect(connectAs(url, 'garbage')).rejects.toThrow('UNAUTHORIZED');
      const socket = await connectAs(url, admin.token);
      expect(socket.connected).toBe(true);
      socket.close();
    } finally {
      await close();
    }
  });

  it('sends office events only to admins of that office; the company overview only to the super admin', async () => {
    const { url, close } = await startServer();
    const otherOffice = await createOffice({ name: 'Other Office', lat: 1.4, lng: 103.9 });
    const otherAdmin = await createUser(otherOffice, { role: 'ADMIN', name: 'Other Admin' });
    const boss = await createUser(otherOffice, { role: 'SUPER_ADMIN', name: 'Boss' });
    const mine = await connectAs(url, admin.token);
    const other = await connectAs(url, otherAdmin.token);
    const top = await connectAs(url, boss.token);
    const leaked: string[] = [];
    other.on('attendance:updated', () => leaked.push('attendance'));
    other.on('overview:updated', () => leaked.push('overview'));
    try {
      const forMine = new Promise((resolve) => mine.once('attendance:updated', resolve));
      const forTop = new Promise((resolve) => top.once('attendance:updated', resolve));
      const changed = new Promise((resolve) => mine.once('overview:changed', resolve));
      const otherChanged = new Promise((resolve) => other.once('overview:changed', resolve));
      const overview = new Promise((resolve) => top.once('overview:updated', resolve));
      await request(app)
        .post('/api/v1/attendance/clock-in')
        .set(auth(mark))
        .send({ ...pointNorth(10), accuracy: 5, isMocked: false })
        .expect(201);
      await expect(forMine).resolves.toMatchObject({ user: { id: mark.id } });
      await expect(forTop).resolves.toMatchObject({ user: { id: mark.id } });
      await changed;
      await otherChanged;
      await expect(overview).resolves.toMatchObject({ inOffice: 1 });
      expect(leaked).toEqual([]);
    } finally {
      mine.close();
      other.close();
      top.close();
      await close();
    }
  });

  it('emits attendance:updated and overview:changed after a clock-in, and task:updated after task changes', async () => {
    const { url, close } = await startServer();
    const socket = await connectAs(url, admin.token);
    try {
      const attendance = new Promise((resolve) => socket.once('attendance:updated', resolve));
      const overview = new Promise((resolve) => socket.once('overview:changed', resolve));
      const res = await request(app)
        .post('/api/v1/attendance/clock-in')
        .set(auth(mark))
        .send({ ...pointNorth(10), accuracy: 5, isMocked: false });
      expect(res.status).toBe(201);
      expect(await attendance).toEqual({
        user: { id: mark.id, name: 'Mark Tan', initials: 'MT' },
        status: expect.stringMatching(/IN_OFFICE|LATE/),
        clockInUtc: res.body.data.clockInUtc,
        clockOutUtc: null,
        isLate: expect.any(Boolean),
        office: { id: officeId, name: 'LEADS Office Geofence' },
        shiftOffice: { id: officeId, name: 'LEADS Office Geofence' },
        leaveHalfDay: null,
        holiday: null,
        onBreak: null,
        breakMinutes: 0,
      });
      await overview;
      const scoped = await request(app).get('/api/v1/admin/overview').set(auth(admin));
      expect(scoped.body.data).toMatchObject({ totalEmployees: 5, inOffice: 1 });

      const taskEvent = new Promise((resolve) => socket.once('task:updated', resolve));
      const created = await request(app)
        .post('/api/v1/admin/tasks')
        .set(auth(admin))
        .send({ title: 'Live task', assigneeId: john.id, priority: 'LOW', dueDate: today, dueTime: '17:00' });
      expect(await taskEvent).toEqual({
        id: created.body.data.id,
        title: 'Live task',
        priority: 'LOW',
        status: 'TODO',
        dueUtc: created.body.data.dueUtc,
        attachmentCount: 0,
        reviewStatus: null,
        reviewNote: null,
        assignee: { id: john.id, name: 'John Lim', initials: 'JL' },
        assignees: [
          {
            id: john.id,
            name: 'John Lim',
            initials: 'JL',
            role: 'EMPLOYEE',
            status: 'TODO',
            dueUtc: created.body.data.dueUtc,
            completedUtc: null,
            reviewStatus: null,
            reviewNote: null,
            reviewedBy: null,
            reviewedUtc: null,
          },
        ],
        team: null,
        progress: { completed: 0, total: 1 },
        awaitingApproval: 0,
      });

      const manualEvent = new Promise((resolve) => socket.once('attendance:updated', resolve));
      await request(app)
        .post('/api/v1/admin/attendance/manual')
        .set(auth(admin))
        .send({
          userId: sarah.id,
          workDate: today,
          clockInUtc: minutesAgo(5).toISOString(),
          clockOutUtc: null,
          reason: 'Forgot phone',
        });
      expect(await manualEvent).toMatchObject({ user: { id: sarah.id } });
    } finally {
      socket.close();
      await close();
    }
  });
});
