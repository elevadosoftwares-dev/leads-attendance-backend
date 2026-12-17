import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closePool } from '../src/db/pool';
import { missedClockOutTime, runAutoClockOut } from '../src/jobs/autoClockOut.job';
import { pushService } from '../src/services/push.service';
import { addDaysToWorkDate, combineWorkDateAndTime, todayWorkDate } from '../src/utils/time';
import {
  app,
  auth,
  createAttendance,
  createOffice,
  createUser,
  resetDb,
  scalar,
  type TestUser,
} from './helpers';

let officeId: number;
let otherOffice: number;
let admin: TestUser;
let otherAdmin: TestUser;
let mark: TestUser;
const today = todayWorkDate();
const yesterday = addDaysToWorkDate(today, -1);

beforeEach(async () => {
  await resetDb();
  officeId = await createOffice();
  otherOffice = await createOffice({ name: 'Changi', lat: 1.3644, lng: 103.9915, radius: 200 });
  admin = await createUser(officeId, { role: 'ADMIN', name: 'Admin' });
  otherAdmin = await createUser(otherOffice, { role: 'ADMIN', name: 'Changi Admin' });
  mark = await createUser(officeId, { name: 'Mark Tan' });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closePool();
});

/** How the API writes times (no milliseconds). */
const iso = (d: Date) => d.toISOString().replace('.000Z', 'Z');
const get = (user: TestUser, path: string) => request(app).get(`/api/v1${path}`).set(auth(user));
const post = (user: TestUser, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(auth(user)).send(body);

/** Mark forgot to clock out yesterday (clocked in 09:00); the nightly job closes it. */
async function missedYesterday(): Promise<number> {
  const id = await createAttendance({
    userId: mark.id,
    workDate: yesterday,
    clockInUtc: combineWorkDateAndTime(yesterday, '09:00'),
  });
  expect(await runAutoClockOut(combineWorkDateAndTime(today, '00:05'))).toEqual([id]);
  return id;
}

describe('closing a forgotten shift', () => {
  it('closes at the shift end, never adding hours', () => {
    const tz = 'Asia/Singapore';
    const clockIn = combineWorkDateAndTime(yesterday, '09:00', tz);
    const at = (t: string) => combineWorkDateAndTime(yesterday, t, tz).toISOString();
    expect(missedClockOutTime(yesterday, clockIn, { start: '09:00', end: '18:00' }, tz).toISOString()).toBe(
      at('18:00'),
    );
    // Overnight shift: the end is tomorrow, so the end of the day is used.
    expect(missedClockOutTime(yesterday, clockIn, { start: '22:00', end: '06:00' }, tz).toISOString()).toBe(
      at('23:59'),
    );
    // Clocked in after the shift ended: zero hours.
    const late = combineWorkDateAndTime(yesterday, '19:30', tz);
    expect(missedClockOutTime(yesterday, late, { start: '09:00', end: '18:00' }, tz).toISOString()).toBe(
      late.toISOString(),
    );
  });

  it('flags the shift, counts hours to the shift end and tells the person', async () => {
    const notify = vi.spyOn(pushService, 'notifyUsers').mockResolvedValue();
    const id = await missedYesterday();
    expect(notify).toHaveBeenCalledWith(
      [mark.id],
      expect.objectContaining({
        title: 'You didn’t clock out',
        data: { type: 'MISSED_CLOCK_OUT', attendanceId: String(id) },
      }),
    );

    const history = (await get(mark, `/attendance/history?month=${yesterday.slice(0, 7)}`)).body.data;
    const day = history.days.find((d: { id: number }) => d.id === id);
    expect(day).toMatchObject({ missedClockOut: true, durationMinutes: 9 * 60, clockOutRequest: null });

    // Next morning: the warning comes with today's overview; clocking in works as usual.
    const todayView = (await get(mark, '/me/today')).body.data;
    expect(todayView.missedClockOut).toMatchObject({
      attendance: { id, missedClockOut: true, durationMinutes: 540 },
      request: null,
    });
  });

  it('only counts time away before the clock-out', async () => {
    const id = await createAttendance({
      userId: mark.id,
      workDate: yesterday,
      clockInUtc: combineWorkDateAndTime(yesterday, '09:00'),
    });
    await scalar(
      `INSERT INTO dbo.AttendanceBreaks (AttendanceId, UserId, Reason, StartUtc, EndUtc, EndedBy)
       OUTPUT INSERTED.BreakId
       VALUES (@a, @u, N'LUNCH', @s1, @e1, N'BACK_IN'), (@a, @u, N'PERSONAL', @s2, @e2, N'BACK_IN')`,
      (r) =>
        r
          .input('a', id)
          .input('u', mark.id)
          .input('s1', combineWorkDateAndTime(yesterday, '12:00'))
          .input('e1', combineWorkDateAndTime(yesterday, '12:30'))
          .input('s2', combineWorkDateAndTime(yesterday, '19:00'))
          .input('e2', combineWorkDateAndTime(yesterday, '20:00')),
    );
    await runAutoClockOut(combineWorkDateAndTime(today, '00:05'));
    const record = (await get(admin, `/admin/attendance/${id}`)).body.data;
    expect(record).toMatchObject({ breakMinutes: 30, durationMinutes: 9 * 60 - 30, missedClockOut: true });
  });
});

describe('asking for the real clock-out time', () => {
  const leftAt = () => combineWorkDateAndTime(yesterday, '19:15').toISOString();

  it('the person asks, their admin approves, and the hours follow', async () => {
    const notify = vi.spyOn(pushService, 'notifyUsers').mockResolvedValue();
    const id = await missedYesterday();
    notify.mockClear();

    const asked = await post(mark, `/attendance/${id}/clock-out-request`, {
      clockOutUtc: leftAt(),
      reason: 'Stayed for the audit, forgot to clock out',
    });
    expect(asked.status).toBe(201);
    expect(asked.body.data).toMatchObject({
      attendanceId: id,
      user: { id: mark.id, name: 'Mark Tan' },
      status: 'PENDING',
      requestedClockOutUtc: iso(new Date(leftAt())),
      recordedClockOutUtc: iso(combineWorkDateAndTime(yesterday, '18:00')),
    });
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.arrayContaining([admin.id]),
        expect.objectContaining({
          data: { type: 'CLOCK_OUT_REQUEST', requestId: String(asked.body.data.id) },
        }),
      ),
    );
    // Only one waiting request per shift.
    const again = await post(mark, `/attendance/${id}/clock-out-request`, {
      clockOutUtc: leftAt(),
      reason: 'again',
    });
    expect(again.body.error.code).toBe('REQUEST_PENDING');
    expect((await get(mark, '/me/today')).body.data.missedClockOut.request.status).toBe('PENDING');

    // The admin of the person's office sees it; another office's admin does not and cannot answer it.
    const list = (await get(admin, '/admin/clock-out-requests')).body.data;
    expect(list.map((r: { id: number }) => r.id)).toEqual([asked.body.data.id]);
    expect((await get(otherAdmin, '/admin/clock-out-requests')).body.data).toEqual([]);
    expect(
      (
        await post(otherAdmin, `/admin/clock-out-requests/${asked.body.data.id}/review`, {
          decision: 'APPROVE',
        })
      ).status,
    ).toBe(403);

    const approved = await post(admin, `/admin/clock-out-requests/${asked.body.data.id}/review`, {
      decision: 'APPROVE',
    });
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({
      status: 'APPROVED',
      reviewedBy: { id: admin.id, name: 'Admin' },
    });
    expect(notify).toHaveBeenCalledWith(
      [mark.id],
      expect.objectContaining({
        title: 'Clock-out corrected',
        data: { type: 'CLOCK_OUT_REVIEWED', attendanceId: String(id) },
      }),
    );

    const record = (await get(admin, `/admin/attendance/${id}`)).body.data;
    expect(record).toMatchObject({
      clockOutUtc: iso(new Date(leftAt())),
      durationMinutes: 10 * 60 + 15,
      missedClockOut: true,
    });
    expect(record.correction).toMatchObject({ by: { id: admin.id } });
    expect((await get(admin, '/admin/clock-out-requests')).body.data).toEqual([]);
    expect((await get(admin, '/admin/clock-out-requests?status=APPROVED')).body.data).toHaveLength(1);

    // Answered once; the shift can't be asked about again.
    const twice = await post(admin, `/admin/clock-out-requests/${asked.body.data.id}/review`, {
      decision: 'REJECT',
      note: 'x',
    });
    expect(twice.body.error.code).toBe('REQUEST_NOT_PENDING');
    const more = await post(mark, `/attendance/${id}/clock-out-request`, {
      clockOutUtc: leftAt(),
      reason: 'more',
    });
    expect(more.body.error.code).toBe('ALREADY_CORRECTED');
  });

  it('a rejection needs a note and keeps the time; the person may ask again', async () => {
    const notify = vi.spyOn(pushService, 'notifyUsers').mockResolvedValue();
    const id = await missedYesterday();
    const asked = await post(mark, `/attendance/${id}/clock-out-request`, {
      clockOutUtc: leftAt(),
      reason: 'Audit',
    });
    const path = `/admin/clock-out-requests/${asked.body.data.id}/review`;

    expect((await post(admin, path, { decision: 'REJECT' })).body.error.code).toBe('VALIDATION_ERROR');
    const rejected = await post(admin, path, { decision: 'REJECT', note: 'The door log shows 18:05' });
    expect(rejected.body.data).toMatchObject({ status: 'REJECTED', reviewNote: 'The door log shows 18:05' });
    expect(notify).toHaveBeenLastCalledWith(
      [mark.id],
      expect.objectContaining({ title: 'Clock-out correction not approved' }),
    );
    const record = (await get(admin, `/admin/attendance/${id}`)).body.data;
    expect(record.durationMinutes).toBe(9 * 60);
    expect((await get(mark, '/me/today')).body.data.missedClockOut.request.status).toBe('REJECTED');

    const retry = await post(mark, `/attendance/${id}/clock-out-request`, {
      clockOutUtc: combineWorkDateAndTime(yesterday, '18:05').toISOString(),
      reason: 'Fair, 18:05 then',
    });
    expect(retry.status).toBe(201);
  });

  it('checks the shift and the time', async () => {
    vi.spyOn(pushService, 'notifyUsers').mockResolvedValue();
    const id = await missedYesterday();
    const ask = (body: object, user: TestUser = mark, shift = id) =>
      post(user, `/attendance/${shift}/clock-out-request`, body);

    // Before the clock-in, in the future, more than a day later.
    for (const at of [
      combineWorkDateAndTime(yesterday, '08:00'),
      new Date(Date.now() + 3_600_000),
      combineWorkDateAndTime(today, '09:30'),
    ]) {
      const res = await ask({ clockOutUtc: at.toISOString(), reason: 'Left then' });
      expect(res.body.error?.code).toBe('VALIDATION_ERROR');
    }
    expect((await ask({ clockOutUtc: leftAt(), reason: '' })).status).toBe(400);

    // Someone else's shift, and a shift that was clocked out normally.
    const john = await createUser(officeId, { name: 'John Lim' });
    expect((await ask({ clockOutUtc: leftAt(), reason: 'Mine?' }, john)).status).toBe(404);
    const normal = await createAttendance({
      userId: mark.id,
      workDate: addDaysToWorkDate(today, -2),
      clockInUtc: combineWorkDateAndTime(addDaysToWorkDate(today, -2), '09:00'),
      clockOutUtc: combineWorkDateAndTime(addDaysToWorkDate(today, -2), '18:00'),
    });
    expect((await ask({ clockOutUtc: leftAt(), reason: 'Left late' }, mark, normal)).body.error.code).toBe(
      'NOT_MISSED_CLOCK_OUT',
    );
  });

  it('only the last week can be corrected by request', async () => {
    vi.spyOn(pushService, 'notifyUsers').mockResolvedValue();
    const old = addDaysToWorkDate(today, -9);
    const id = await createAttendance({
      userId: mark.id,
      workDate: old,
      clockInUtc: combineWorkDateAndTime(old, '09:00'),
    });
    await runAutoClockOut(combineWorkDateAndTime(today, '00:05'));
    const res = await post(mark, `/attendance/${id}/clock-out-request`, {
      clockOutUtc: combineWorkDateAndTime(old, '19:00').toISOString(),
      reason: 'Long ago',
    });
    expect(res.body.error.code).toBe('REQUEST_WINDOW_CLOSED');
    expect((await get(mark, '/me/today')).body.data.missedClockOut).toBeNull();
  });
});

describe('reports', () => {
  it('count missed clock-outs per person and mark the day', async () => {
    vi.spyOn(pushService, 'notifyUsers').mockResolvedValue();
    await missedYesterday();
    const range = `from=${yesterday}&to=${yesterday}`;
    const report = (await get(admin, `/admin/reports/attendance?${range}`)).body.data;
    expect(report.rows.find((r: { user: { id: number } }) => r.user.id === mark.id)).toMatchObject({
      missedClockOuts: 1,
      totalMinutes: 540,
    });
    expect(report.totals.missedClockOuts).toBe(1);
    const daily = (await get(admin, `/admin/reports/attendance?${range}&view=daily`)).body.data;
    expect(daily.days[0].rows.find((r: { user: { id: number } }) => r.user.id === mark.id)).toMatchObject({
      missedClockOut: true,
      clockOut: '18:00',
    });
  });
});
