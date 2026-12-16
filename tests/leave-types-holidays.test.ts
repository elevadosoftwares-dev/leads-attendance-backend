import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool } from '../src/db/pool';
import { addDaysToWorkDate, combineWorkDateAndTime, dayOfWeek, todayWorkDate } from '../src/utils/time';
import { app, auth, createAttendance, createOffice, createUser, resetDb, type TestUser } from './helpers';

/*
 * Leave types with yearly allowances, half-day leave, and holidays (and how they change leave days, live status,
 * shift reminders and reports).
 */

let hq: number;
let changi: number;
let superAdmin: TestUser;
let hqAdmin: TestUser;
let changiAdmin: TestUser;
let mark: TestUser;
let lisa: TestUser;

const today = todayWorkDate();
/** A Monday in March next year: always in the future, never near a year boundary. */
const year = Number(today.slice(0, 4)) + 1;
let monday = `${year}-03-01`;
while (dayOfWeek(monday) !== 1) monday = addDaysToWorkDate(monday, 1);
const day = (i: number) => addDaysToWorkDate(monday, i);
/** Monday of last week, wholly in the past. */
let lastMonday = addDaysToWorkDate(today, -7);
while (dayOfWeek(lastMonday) !== 1) lastMonday = addDaysToWorkDate(lastMonday, -1);
const past = (i: number) => addDaysToWorkDate(lastMonday, i);

const get = (user: TestUser, path: string) => request(app).get(`/api/v1${path}`).set(auth(user));
const post = (user: TestUser, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(auth(user)).send(body);
const patch = (user: TestUser, path: string, body: object) =>
  request(app).patch(`/api/v1${path}`).set(auth(user)).send(body);
const del = (user: TestUser, path: string) => request(app).delete(`/api/v1${path}`).set(auth(user));

async function typeId(code: string): Promise<number> {
  const types = (await get(hqAdmin, '/admin/leave-types')).body.data as { id: number; code: string }[];
  return types.find((t) => t.code === code)!.id;
}

const ask = async (user: TestUser, body: object) =>
  post(user, '/me/leaves', { reason: 'Family function', ...body });

beforeEach(async () => {
  await resetDb();
  hq = await createOffice({ name: 'HQ' });
  changi = await createOffice({ name: 'Changi', lat: 1.3644, lng: 103.9915 });
  superAdmin = await createUser(hq, { role: 'SUPER_ADMIN', name: 'Super Admin' });
  hqAdmin = await createUser(hq, { role: 'ADMIN', name: 'HQ Admin' });
  changiAdmin = await createUser(changi, { role: 'ADMIN', name: 'Changi Admin' });
  mark = await createUser(hq, { name: 'Mark Tan' });
  lisa = await createUser(changi, { name: 'Lisa Wong' });
});

afterAll(async () => {
  await closePool();
});

describe('leave types', () => {
  it('starts with four types; only the super admin adds or changes them', async () => {
    const list = await get(mark, '/me/leave-types');
    expect(list.status).toBe(200);
    expect(list.body.data.map((t: { code: string }) => t.code)).toEqual(['CL', 'SL', 'EL', 'LOP']);
    expect(list.body.data[0]).toEqual({
      id: expect.any(Number),
      name: 'Casual Leave',
      code: 'CL',
      annualDays: 12,
      isPaid: true,
      isActive: true,
      sortOrder: 1,
    });
    expect(list.body.data[3]).toMatchObject({ code: 'LOP', annualDays: null, isPaid: false });

    const body = { name: 'Maternity Leave', code: 'ml', annualDays: 90 };
    expect((await post(hqAdmin, '/admin/leave-types', body)).status).toBe(403);
    const created = await post(superAdmin, '/admin/leave-types', body);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ code: 'ML', annualDays: 90, isPaid: true, sortOrder: 5 });
    expect((await post(superAdmin, '/admin/leave-types', { ...body, name: 'Other' })).status).toBe(400); // code
    expect((await post(superAdmin, '/admin/leave-types', { ...body, annualDays: 2.25 })).status).toBe(400);

    const id = created.body.data.id as number;
    expect(
      (await patch(superAdmin, `/admin/leave-types/${id}`, { annualDays: 10.5 })).body.data.annualDays,
    ).toBe(10.5);
    expect((await patch(superAdmin, `/admin/leave-types/${id}`, { isActive: false })).status).toBe(200);
    expect((await get(mark, '/me/leave-types')).body.data).toHaveLength(4);
    expect((await get(hqAdmin, '/admin/leave-types?includeInactive=true')).body.data).toHaveLength(5);
    expect((await ask(mark, { fromDate: day(0), toDate: day(0), leaveTypeId: id })).status).toBe(400);
  });

  it('gives leave the first type when none is chosen, and shows it on the leave', async () => {
    const res = await ask(mark, { fromDate: day(0), toDate: day(1) });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      leaveType: { code: 'CL', name: 'Casual Leave', isPaid: true },
      halfDay: null,
      days: 2,
      leaveDays: 2,
    });
  });
});

describe('leave days', () => {
  it('counts working days only: weekends and holidays are free', async () => {
    await post(superAdmin, '/admin/holidays', { date: day(2), name: 'Hari Raya Puasa' });
    const res = await ask(mark, { fromDate: day(0), toDate: day(6), leaveTypeId: await typeId('SL') });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ days: 7, leaveDays: 4, leaveType: { code: 'SL' } });
  });

  it('uses an office’s own holidays for its people only', async () => {
    await post(changiAdmin, '/admin/holidays', { date: day(1), name: 'Changi open day', officeId: changi });
    const marks = await post(hqAdmin, '/admin/leaves', {
      userId: mark.id,
      fromDate: day(0),
      toDate: day(2),
      reason: 'Trip',
    });
    const lisas = await post(changiAdmin, '/admin/leaves', {
      userId: lisa.id,
      fromDate: day(0),
      toDate: day(2),
      reason: 'Trip',
    });
    expect(marks.body.data.leaveDays).toBe(3);
    expect(lisas.body.data.leaveDays).toBe(2);
  });

  it('takes a half day as 0.5, on one date only', async () => {
    const half = await ask(mark, { fromDate: day(0), toDate: day(0), halfDay: 'PM' });
    expect(half.status).toBe(201);
    expect(half.body.data).toMatchObject({ halfDay: 'PM', leaveDays: 0.5 });
    expect((await ask(mark, { fromDate: day(1), toDate: day(2), halfDay: 'AM' })).status).toBe(400);

    // Stretching it over two dates makes it whole days; making it one date again keeps it whole.
    const id = half.body.data.id as number;
    const longer = await patch(mark, `/me/leaves/${id}`, { toDate: day(1) });
    expect(longer.body.data).toMatchObject({ halfDay: null, leaveDays: 2 });
    const back = await patch(mark, `/me/leaves/${id}`, { toDate: day(0), halfDay: 'AM' });
    expect(back.body.data).toMatchObject({ halfDay: 'AM', leaveDays: 0.5 });
  });
});

describe('balances', () => {
  it('keeps requests and approvals within the yearly allowance', async () => {
    const sl = await typeId('SL');
    await patch(superAdmin, `/admin/leave-types/${sl}`, { annualDays: 3 });

    const a = await ask(mark, { fromDate: day(0), toDate: day(1), leaveTypeId: sl }); // 2 days, pending
    expect(a.status).toBe(201);
    const tooMuch = await ask(mark, { fromDate: day(7), toDate: day(8), leaveTypeId: sl });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error.message).toBe(
      `Not enough Sick Leave left for ${year}: 1 day left (2 days already requested), this leave needs 2 days.`,
    );
    expect(tooMuch.body.error.details).toMatchObject({ available: 1, needed: 2, year });
    // Half a day still fits, and so does unpaid leave, which has no limit.
    expect(
      (await ask(mark, { fromDate: day(7), toDate: day(7), halfDay: 'AM', leaveTypeId: sl })).status,
    ).toBe(201);
    expect(
      (await ask(mark, { fromDate: day(14), toDate: day(18), leaveTypeId: await typeId('LOP') })).status,
    ).toBe(201);

    const balance = await get(mark, `/me/leave-balance?year=${year}`);
    expect(balance.status).toBe(200);
    const slBalance = balance.body.data.find(
      (b: { leaveType: { code: string } }) => b.leaveType.code === 'SL',
    );
    expect(slBalance).toEqual({
      leaveType: expect.objectContaining({ code: 'SL' }),
      year,
      allowance: 3,
      used: 0,
      pending: 2.5,
      available: 0.5,
    });
    const lop = balance.body.data.find((b: { leaveType: { code: string } }) => b.leaveType.code === 'LOP');
    expect(lop).toMatchObject({ allowance: null, pending: 5, available: null });

    // An admin records a day directly; approving the 2-day request then still fits (1 + 2 = 3).
    const recorded = await post(hqAdmin, '/admin/leaves', {
      userId: mark.id,
      fromDate: day(21),
      toDate: day(21),
      reason: 'Fever',
      leaveTypeId: sl,
    });
    expect(recorded.status).toBe(201);
    expect((await post(hqAdmin, `/admin/leaves/${a.body.data.id}/approve`)).status).toBe(200);
    const after = (await get(hqAdmin, `/admin/users/${mark.id}/leave-balance?year=${year}`)).body.data;
    expect(after.find((b: { leaveType: { code: string } }) => b.leaveType.code === 'SL')).toMatchObject({
      used: 3,
      pending: 0.5,
      available: 0,
    });
    // The pending half day no longer fits once approved leave has used everything.
    const halfId = (await get(mark, '/me/leaves')).body.data.find(
      (l: { halfDay: string | null; status: string }) => l.halfDay === 'AM' && l.status === 'PENDING',
    ).id;
    const refused = await post(hqAdmin, `/admin/leaves/${halfId}/approve`);
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toMatch(/^Not enough Sick Leave left/);
    expect((await get(changiAdmin, `/admin/users/${mark.id}/leave-balance`)).status).toBe(403);
  });
});

describe('holidays', () => {
  it('the super admin sets them for every office; admins for their own offices', async () => {
    const everyone = await post(superAdmin, '/admin/holidays', { date: day(0), name: 'Chinese New Year' });
    expect(everyone.status).toBe(201);
    expect(everyone.body.data).toEqual({
      id: expect.any(Number),
      date: day(0),
      name: 'Chinese New Year',
      office: null,
    });
    expect((await post(hqAdmin, '/admin/holidays', { date: day(1), name: 'All' })).status).toBe(403);
    expect(
      (await post(hqAdmin, '/admin/holidays', { date: day(1), name: 'Changi', officeId: changi })).status,
    ).toBe(403);
    const own = await post(hqAdmin, '/admin/holidays', { date: day(1), name: 'HQ day', officeId: hq });
    expect(own.status).toBe(201);
    expect(own.body.data.office).toEqual({ id: hq, name: 'HQ' });
    await post(changiAdmin, '/admin/holidays', { date: day(2), name: 'Changi day', officeId: changi });
    expect((await post(superAdmin, '/admin/holidays', { date: day(0), name: 'Again' })).status).toBe(400);

    const mine = (await get(mark, `/me/holidays?year=${year}`)).body.data.map(
      (h: { name: string }) => h.name,
    );
    expect(mine).toEqual(['Chinese New Year', 'HQ day']);
    const hqList = (await get(hqAdmin, `/admin/holidays?year=${year}`)).body.data;
    expect(hqList).toHaveLength(2);
    expect((await get(superAdmin, `/admin/holidays?year=${year}`)).body.data).toHaveLength(3);

    const id = own.body.data.id as number;
    expect((await patch(changiAdmin, `/admin/holidays/${id}`, { name: 'x' })).status).toBe(403);
    expect((await patch(hqAdmin, `/admin/holidays/${id}`, { name: 'HQ family day' })).body.data.name).toBe(
      'HQ family day',
    );
    expect((await del(hqAdmin, `/admin/holidays/${everyone.body.data.id}`)).status).toBe(403);
    expect((await del(hqAdmin, `/admin/holidays/${id}`)).status).toBe(200);
    expect((await get(mark, `/me/holidays?year=${year}`)).body.data).toHaveLength(1);
  });

  it('means nobody is absent: live status, today and the overview', async () => {
    await post(superAdmin, '/admin/holidays', { date: today, name: 'National Day' });
    const live = (await get(hqAdmin, '/admin/attendance/live')).body.data;
    expect(live.find((r: { user: { id: number } }) => r.user.id === mark.id)).toMatchObject({
      status: 'HOLIDAY',
      holiday: 'National Day',
    });
    expect((await get(hqAdmin, '/admin/overview')).body.data).toMatchObject({
      onHoliday: 1,
      holiday: 'National Day',
    });
    expect((await get(mark, '/me/today')).body.data).toMatchObject({ holiday: 'National Day', leave: null });
  });

  it('shows in reports: not absent, H in the register, half days as HL', async () => {
    await post(superAdmin, '/admin/holidays', { date: past(0), name: 'Deepavali' });
    await createAttendance({
      userId: mark.id,
      workDate: past(1),
      clockInUtc: combineWorkDateAndTime(past(1), '09:00'),
      clockOutUtc: combineWorkDateAndTime(past(1), '17:00'),
    });
    const halfDay = await post(hqAdmin, '/admin/leaves', {
      userId: mark.id,
      fromDate: past(2),
      toDate: past(2),
      halfDay: 'AM',
      reason: 'Dentist',
      leaveTypeId: await typeId('SL'),
    });
    expect(halfDay.status).toBe(201);
    const range = `from=${past(0)}&to=${past(4)}`;

    const summary = (await get(hqAdmin, `/admin/reports/attendance?${range}`)).body.data;
    expect(summary).toMatchObject({ workingDays: 4, holidays: 1 });
    expect(summary.rows[0]).toMatchObject({ present: 1, leave: 0.5, absent: 2.5, holidays: 1 });

    const register = (await get(hqAdmin, `/admin/reports/attendance?${range}&view=register`)).body.data;
    expect(register.rows[0]).toMatchObject({
      days: ['HOLIDAY', 'PRESENT', 'HALF_DAY_LEAVE', 'ABSENT', 'ABSENT'],
      totals: { present: 1, late: 0, onLeave: 0.5, holiday: 1, absent: 2.5 },
    });
    const csv = (await get(hqAdmin, `/admin/reports/attendance?${range}&view=register&format=csv`)).text;
    expect(csv).toContain('Mark Tan,HQ,H,P,HL,A,A,1,0,0.5,1,2.5');

    const daily = (await get(hqAdmin, `/admin/reports/attendance?${range}&view=daily`)).body.data;
    expect(daily.days[0]).toMatchObject({ holidays: [{ name: 'Deepavali', officeId: null }] });
    expect(daily.days[0].rows[0]).toMatchObject({ status: 'HOLIDAY', holiday: 'Deepavali' });
    expect(daily.days[2].rows[0]).toMatchObject({
      status: 'HALF_DAY_LEAVE',
      leave: { type: 'SL', halfDay: 'AM' },
    });
    expect(daily.days[0].totals).toMatchObject({ holiday: 1, absent: 0 });

    const leave = (await get(hqAdmin, `/admin/reports/leaves?${range}`)).body.data;
    expect(leave.leaveTypes).toEqual([{ code: 'SL', name: 'Sick Leave' }]);
    expect(leave.rows[0]).toMatchObject({ approvedWorkingDays: 0.5, byType: { SL: 0.5 } });
    const leaveCsv = (await get(hqAdmin, `/admin/reports/leaves?${range}&format=csv`)).text;
    expect(leaveCsv).toContain('Sick Leave (SL)');
  });
});
