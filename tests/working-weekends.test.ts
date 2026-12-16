import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool } from '../src/db/pool';
import { addDaysToWorkDate, dayOfWeek, todayWorkDate } from '../src/utils/time';
import { app, auth, createOffice, createUser, resetDb, type TestUser } from './helpers';

/*
 * Working weekends: the super admin ticks the Saturdays and Sundays of a month that are working days, for every
 * office or for one. They then count like weekdays: leave uses them, an employee who does not come is absent, and
 * live status, reports and reminders follow.
 */

let hq: number;
let changi: number;
let superAdmin: TestUser;
let hqAdmin: TestUser;
let mark: TestUser;
let lisa: TestUser;

const today = todayWorkDate();
/** March next year: always in the future. */
const year = Number(today.slice(0, 4)) + 1;
const month = `${year}-03`;
let firstSat = `${month}-01`;
while (dayOfWeek(firstSat) !== 6) firstSat = addDaysToWorkDate(firstSat, 1);
const firstSun = addDaysToWorkDate(firstSat, 1);
/** Monday of a week wholly in the past. */
let lastMonday = addDaysToWorkDate(today, -7);
while (dayOfWeek(lastMonday) !== 1) lastMonday = addDaysToWorkDate(lastMonday, -1);
const past = (i: number) => addDaysToWorkDate(lastMonday, i);

const get = (user: TestUser, path: string) => request(app).get(`/api/v1${path}`).set(auth(user));
const put = (user: TestUser, path: string, body: object) =>
  request(app).put(`/api/v1${path}`).set(auth(user)).send(body);
const post = (user: TestUser, path: string, body: object) =>
  request(app).post(`/api/v1${path}`).set(auth(user)).send(body);
const save = (officeId: number | null, m: string, workingDates: string[], user = superAdmin) =>
  put(user, '/admin/calendar/working-weekends', { month: m, officeId, workingDates });

/** Saturdays and Sundays of a month. */
function weekendsOf(m: string): string[] {
  const out: string[] = [];
  for (let d = `${m}-01`; d.startsWith(m); d = addDaysToWorkDate(d, 1)) {
    if (dayOfWeek(d) === 0 || dayOfWeek(d) === 6) out.push(d);
  }
  return out;
}

beforeEach(async () => {
  await resetDb();
  hq = await createOffice({ name: 'HQ' });
  changi = await createOffice({ name: 'Changi', lat: 1.3644, lng: 103.9915 });
  superAdmin = await createUser(hq, { role: 'SUPER_ADMIN', name: 'Super Admin' });
  hqAdmin = await createUser(hq, { role: 'ADMIN', name: 'HQ Admin' });
  mark = await createUser(hq, { name: 'Mark Tan' });
  lisa = await createUser(changi, { name: 'Lisa Wong' });
});

afterAll(async () => {
  await closePool();
});

describe('the month calendar', () => {
  it('lists every Saturday and Sunday of the month, all days off at first', async () => {
    const res = await get(superAdmin, `/admin/calendar?month=${month}`);
    expect(res.status).toBe(200);
    const weekends = weekendsOf(month);
    expect(res.body.data).toMatchObject({ month, officeId: null, holidays: [], canEdit: true });
    expect(res.body.data.weekends.map((w: { date: string }) => w.date)).toEqual(weekends);
    expect(res.body.data.weekends[0]).toEqual({
      date: firstSat,
      day: 'SAT',
      working: false,
      allOffices: false,
    });
    expect(res.body.data.workingDays).toBe(31 - weekends.length);
  });

  it('only the super admin ticks working days; admins see the calendar read-only', async () => {
    const view = await get(hqAdmin, `/admin/calendar?month=${month}&officeId=${hq}`);
    expect(view.status).toBe(200);
    expect(view.body.data.canEdit).toBe(false);
    expect((await get(hqAdmin, `/admin/calendar?month=${month}&officeId=${changi}`)).status).toBe(403);
    expect((await save(null, month, [firstSat], hqAdmin)).status).toBe(403);
    expect((await get(mark, `/admin/calendar?month=${month}`)).status).toBe(403);
  });

  it('accepts only Saturdays and Sundays of that month', async () => {
    const monday = addDaysToWorkDate(firstSun, 1);
    const res = await save(null, month, [firstSat, monday]);
    expect(res.status).toBe(400);
    expect(res.body.error.details.fields[0].field).toBe('workingDates');
    expect((await save(null, month, [`${year}-04-04`])).status).toBe(400);
  });

  it('saves the ticked dates, replacing the month, and counts them as working days', async () => {
    const before = (await get(superAdmin, `/admin/calendar?month=${month}`)).body.data.workingDays;
    let res = await save(null, month, [firstSat, firstSun]);
    expect(res.status).toBe(200);
    expect(res.body.data.workingDays).toBe(before + 2);
    expect(res.body.data.weekends.slice(0, 2)).toEqual([
      { date: firstSat, day: 'SAT', working: true, allOffices: true },
      { date: firstSun, day: 'SUN', working: true, allOffices: true },
    ]);
    // Saving again with one date unticks the other.
    res = await save(null, month, [firstSat]);
    expect(res.body.data.weekends.filter((w: { working: boolean }) => w.working)).toHaveLength(1);
    expect(res.body.data.workingDays).toBe(before + 1);
  });

  it('keeps an office’s own working days apart from the company-wide ones', async () => {
    await save(null, month, [firstSat]);
    const res = await save(hq, month, [firstSat, firstSun]);
    expect(res.status).toBe(200);
    expect(res.body.data.weekends.slice(0, 2)).toEqual([
      { date: firstSat, day: 'SAT', working: true, allOffices: true },
      { date: firstSun, day: 'SUN', working: true, allOffices: false },
    ]);
    const changiView = (await get(superAdmin, `/admin/calendar?month=${month}&officeId=${changi}`)).body.data;
    expect(changiView.weekends.slice(0, 2).map((w: { working: boolean }) => w.working)).toEqual([
      true,
      false,
    ]);
    const companyView = (await get(superAdmin, `/admin/calendar?month=${month}`)).body.data;
    expect(companyView.weekends[1].working).toBe(false);

    expect((await get(mark, `/me/working-weekends?year=${year}`)).body.data).toEqual([firstSat, firstSun]);
    expect((await get(lisa, `/me/working-weekends?year=${year}`)).body.data).toEqual([firstSat]);
  });

  it('shows the month’s holidays and leaves them out of the working days', async () => {
    const before = (await get(superAdmin, `/admin/calendar?month=${month}`)).body.data.workingDays;
    let monday = `${month}-01`;
    while (dayOfWeek(monday) !== 1) monday = addDaysToWorkDate(monday, 1);
    await post(superAdmin, '/admin/holidays', { date: monday, name: 'Founders Day' });
    const res = (await get(superAdmin, `/admin/calendar?month=${month}`)).body.data;
    expect(res.holidays).toMatchObject([{ date: monday, name: 'Founders Day', office: null }]);
    expect(res.workingDays).toBe(before - 1);
  });
});

describe('working weekends count like weekdays', () => {
  it('leave over a working Saturday uses it, for that office only', async () => {
    await save(hq, month, [firstSat]);
    const friday = addDaysToWorkDate(firstSat, -1);
    const monday = addDaysToWorkDate(firstSat, 2);
    const body = { fromDate: friday, toDate: monday, reason: 'Trip' };
    const markLeave = await post(mark, '/me/leaves', body);
    expect(markLeave.body.data).toMatchObject({ days: 4, leaveDays: 3 });
    const lisaLeave = await post(lisa, '/me/leaves', body);
    expect(lisaLeave.body.data).toMatchObject({ days: 4, leaveDays: 2 });
  });

  it('someone who does not come on a working Saturday is absent; Sunday stays a weekend', async () => {
    const saturday = past(5);
    const sunday = past(6);
    await save(hq, saturday.slice(0, 7), [saturday]);
    const range = `from=${saturday}&to=${sunday}&officeId=${hq}`;

    const register = (await get(hqAdmin, `/admin/reports/attendance?${range}&view=register`)).body.data;
    const markRow = register.rows.find((r: { user: { id: number } }) => r.user.id === mark.id);
    expect(markRow.days).toEqual(['ABSENT', 'WEEKEND']);

    const daily = (await get(hqAdmin, `/admin/reports/attendance?${range}&view=daily`)).body.data;
    expect(daily.days[0]).toMatchObject({ weekend: false, workingWeekend: true });
    expect(daily.days[1]).toMatchObject({ weekend: true, workingWeekend: false });

    const summary = (await get(hqAdmin, `/admin/reports/attendance?${range}`)).body.data;
    expect(summary.workingDays).toBe(1);
    expect(summary.rows.find((r: { user: { id: number } }) => r.user.id === mark.id)).toMatchObject({
      absent: 1,
      attendanceRate: 0,
    });
  });

  it('live status: WEEKEND on a day off, ABSENT on a working weekend', async () => {
    const saturday = past(5);
    const status = async (date: string) =>
      (await get(superAdmin, `/admin/attendance/live?date=${date}`)).body.data.find(
        (r: { user: { id: number } }) => r.user.id === mark.id,
      ).status;
    expect(await status(saturday)).toBe('WEEKEND');
    await save(hq, saturday.slice(0, 7), [saturday]);
    expect(await status(saturday)).toBe('ABSENT');
    const lisaStatus = (await get(superAdmin, `/admin/attendance/live?date=${saturday}`)).body.data.find(
      (r: { user: { id: number } }) => r.user.id === lisa.id,
    ).status;
    expect(lisaStatus).toBe('WEEKEND');
  });

  it('history lists the working weekends of the month', async () => {
    const saturday = past(5);
    await save(hq, saturday.slice(0, 7), [saturday]);
    const history = (await get(mark, `/attendance/history?month=${saturday.slice(0, 7)}`)).body.data;
    expect(history.workingWeekends).toEqual([saturday]);
  });
});
