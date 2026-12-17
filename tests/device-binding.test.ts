import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closePool, sql } from '../src/db/pool';
import { todayWorkDate } from '../src/utils/time';
import { app, auth, createOffice, createUser, pointNorth, resetDb, scalar, type TestUser } from './helpers';

/*
 * Device binding against buddy punching: every clock-in records the phone, each employee has one registered
 * phone, and clock-ins that look like someone else's are flagged (never refused) in the suspicious clock-ins
 * report, with the strongest signals also notifying admins.
 */
let hq: number;
let branch: number;
let superAdmin: TestUser;
let hqAdmin: TestUser;
let branchAdmin: TestUser;
let mark: TestUser;
let john: TestUser;
const today = todayWorkDate();

const MARKS_PHONE = { id: 'android-id-mark-0001', name: 'Samsung SM-A515F', platform: 'android' };
const JOHNS_PHONE = { id: 'android-id-john-0002', name: 'Pixel 7', platform: 'android' };
const NEW_PHONE = { id: 'ios-keychain-id-0003', name: 'iPhone 15', platform: 'ios' };

beforeEach(async () => {
  await resetDb();
  hq = await createOffice({ name: 'HQ' });
  branch = await createOffice({ name: 'Branch', lat: 1.3 });
  superAdmin = await createUser(hq, { role: 'SUPER_ADMIN', name: 'Super Admin' });
  hqAdmin = await createUser(hq, { role: 'ADMIN', name: 'HQ Admin' });
  branchAdmin = await createUser(branch, { role: 'ADMIN', name: 'Branch Admin' });
  mark = await createUser(hq, { name: 'Mark Tan' });
  john = await createUser(hq, { name: 'John Lim' });
});

afterAll(async () => {
  await closePool();
});

const get = (user: TestUser, path: string) => request(app).get(`/api/v1${path}`).set(auth(user));
const del = (user: TestUser, path: string) => request(app).delete(`/api/v1${path}`).set(auth(user));

const fix = { ...pointNorth(20), accuracy: 10, isMocked: false };

const clockIn = (user: TestUser, device?: object) =>
  request(app)
    .post('/api/v1/attendance/clock-in')
    .set(auth(user))
    .send({ ...fix, ...(device ? { device } : {}) });

const clockOut = (user: TestUser, device?: object) =>
  request(app)
    .post('/api/v1/attendance/clock-out')
    .set(auth(user))
    .send({ ...fix, summary: 'Done for the day.', carryOverTaskIds: [], ...(device ? { device } : {}) });

const hashOf = (id: string) => createHash('sha256').update(id, 'utf8').digest('hex');

async function register(user: TestUser, phone: { id: string; name: string; platform: string }) {
  await scalar(
    `UPDATE dbo.Users SET DeviceHash = @h, DeviceName = @n, DevicePlatform = @p,
            DeviceRegisteredUtc = SYSUTCDATETIME() WHERE UserId = @u; SELECT 1`,
    (r) =>
      r
        .input('h', sql.Char(64), hashOf(phone.id))
        .input('n', sql.NVarChar(100), phone.name)
        .input('p', sql.NVarChar(10), phone.platform)
        .input('u', sql.Int, user.id),
  );
}

const report = async (user: TestUser, query = '') => {
  const res = await get(user, `/admin/reports/suspicious-clock-ins?from=${today}&to=${today}${query}`);
  expect(res.status).toBe(200);
  return res.body.data as {
    items: {
      attendanceId: number;
      user: { id: number; name: string };
      severity: string;
      reasons: { code: string; severity: string; message: string }[];
      sharedWith: { id: number; name: string }[];
      clockInDevice: { name: string; platform: string } | null;
      clockOutDevice: { name: string; platform: string } | null;
    }[];
    totals: { records: number; people: number; high: number; medium: number; low: number };
  };
};

const itemFor = (r: Awaited<ReturnType<typeof report>>, user: TestUser) =>
  r.items.find((i) => i.user.id === user.id);

async function inbox(user: TestUser) {
  let items: { title: string; body: string; type: string; data: Record<string, string> }[] = [];
  await vi.waitFor(async () => {
    items = (await get(user, '/me/notifications')).body.data.items;
    expect(items.length).toBeGreaterThan(0);
  });
  return items;
}

describe('registered phone', () => {
  it('registers the first phone an employee clocks in from, storing only a hash of its id', async () => {
    const res = await clockIn(mark, MARKS_PHONE);
    expect(res.status).toBe(201);

    const stored = await scalar<string>('SELECT DeviceHash FROM dbo.Users WHERE UserId = @u', (r) =>
      r.input('u', sql.Int, mark.id),
    );
    expect(stored).toBe(hashOf(MARKS_PHONE.id));
    expect(stored).not.toContain(MARKS_PHONE.id);
    expect(
      await scalar<string>('SELECT InDeviceCheck FROM dbo.Attendance WHERE UserId = @u', (r) =>
        r.input('u', sql.Int, mark.id),
      ),
    ).toBe('REGISTERED');

    const users = await get(hqAdmin, '/admin/users?status=ACTIVE');
    const row = users.body.data.find((u: { id: number }) => u.id === mark.id);
    expect(row.device).toEqual({
      name: 'Samsung SM-A515F',
      platform: 'android',
      registeredUtc: expect.any(String),
    });
    expect((await report(hqAdmin)).items).toEqual([]);
  });

  it('accepts and does not flag a clock-in and clock-out on the registered phone', async () => {
    await register(mark, MARKS_PHONE);
    expect((await clockIn(mark, MARKS_PHONE)).status).toBe(201);
    expect((await clockOut(mark, MARKS_PHONE)).status).toBe(200);
    expect((await report(hqAdmin)).items).toEqual([]);

    const id = await scalar<number>('SELECT AttendanceId FROM dbo.Attendance WHERE UserId = @u', (r) =>
      r.input('u', sql.Int, mark.id),
    );
    const detail = await get(hqAdmin, `/admin/attendance/${id}`);
    expect(detail.body.data.devices).toEqual({
      clockIn: { name: 'Samsung SM-A515F', platform: 'android', check: 'MATCH' },
      clockOut: { name: 'Samsung SM-A515F', platform: 'android' },
    });
  });

  it('flags, but accepts, a clock-in on a different phone, and keeps the registered one', async () => {
    await register(mark, MARKS_PHONE);
    expect((await clockIn(mark, NEW_PHONE)).status).toBe(201);

    const item = itemFor(await report(hqAdmin), mark)!;
    expect(item.severity).toBe('MEDIUM');
    expect(item.reasons).toEqual([
      expect.objectContaining({ code: 'NEW_DEVICE', message: expect.stringContaining('Samsung SM-A515F') }),
    ]);
    expect(item.clockInDevice).toEqual({ name: 'iPhone 15', platform: 'ios' });
    expect(
      await scalar<string>('SELECT DeviceHash FROM dbo.Users WHERE UserId = @u', (r) =>
        r.input('u', sql.Int, mark.id),
      ),
    ).toBe(hashOf(MARKS_PHONE.id));
  });

  it('lets an admin reset the registered phone, so the next phone becomes the registered one', async () => {
    await register(mark, MARKS_PHONE);
    const reset = await del(hqAdmin, `/admin/users/${mark.id}/device`);
    expect(reset.status).toBe(200);
    expect(reset.body.data.device).toBeNull();

    expect((await clockIn(mark, NEW_PHONE)).status).toBe(201);
    expect((await report(hqAdmin)).items).toEqual([]);
    expect(
      await scalar<string>('SELECT DeviceName FROM dbo.Users WHERE UserId = @u', (r) =>
        r.input('u', sql.Int, mark.id),
      ),
    ).toBe('iPhone 15');
  });

  it('limits who may reset a phone', async () => {
    expect((await del(branchAdmin, `/admin/users/${mark.id}/device`)).status).toBe(403);
    expect((await del(hqAdmin, `/admin/users/${branchAdmin.id}/device`)).status).toBe(403);
    expect((await del(superAdmin, `/admin/users/${hqAdmin.id}/device`)).status).toBe(200);
    expect((await del(mark, `/admin/users/${john.id}/device`)).status).toBe(403);
    expect((await del(hqAdmin, '/admin/users/999999/device')).status).toBe(404);
  });
});

describe('buddy punching', () => {
  it('flags both people when one phone clocks in two of them, and alerts their admins', async () => {
    await register(mark, MARKS_PHONE);
    await register(john, JOHNS_PHONE);
    expect((await clockIn(mark, MARKS_PHONE)).status).toBe(201);
    // Mark logs out, logs in as John and clocks him in on the same phone: accepted, but flagged.
    expect((await clockIn(john, MARKS_PHONE)).status).toBe(201);

    const r = await report(hqAdmin);
    const johns = itemFor(r, john)!;
    expect(johns.severity).toBe('HIGH');
    expect(johns.reasons.map((x) => x.code)).toEqual(['SHARED_DEVICE', 'OTHER_USERS_DEVICE']);
    expect(johns.reasons[1]!.message).toBe('Clocked in on the phone registered to Mark Tan');
    expect(johns.sharedWith).toEqual([expect.objectContaining({ id: mark.id, name: 'Mark Tan' })]);
    const marks = itemFor(r, mark)!;
    expect(marks.reasons.map((x) => x.code)).toEqual(['SHARED_DEVICE']);
    expect(r.totals).toEqual({ records: 2, people: 2, high: 2, medium: 0, low: 0 });

    const alerts = await inbox(hqAdmin);
    expect(alerts[0]).toEqual(
      expect.objectContaining({
        title: 'Possible proxy attendance',
        type: 'SUSPICIOUS_CLOCK_IN',
        body: 'John Lim clocked in on a phone (Samsung SM-A515F) registered to Mark Tan.',
      }),
    );
    expect(alerts[0]!.data.workDate).toBe(today);
    expect((await inbox(superAdmin))[0]!.type).toBe('SUSPICIOUS_CLOCK_IN');
  });

  it('never registers a phone already registered to someone else', async () => {
    await register(mark, MARKS_PHONE);
    expect((await clockIn(john, MARKS_PHONE)).status).toBe(201);
    expect(
      await scalar<string | null>('SELECT DeviceHash FROM dbo.Users WHERE UserId = @u', (r) =>
        r.input('u', sql.Int, john.id),
      ),
    ).toBeNull();
    expect(itemFor(await report(hqAdmin), john)!.reasons.map((x) => x.code)).toEqual(['OTHER_USERS_DEVICE']);
  });

  it('flags a clock-out on another phone, and a clock-out on a phone someone else used that day', async () => {
    await register(mark, MARKS_PHONE);
    await register(john, JOHNS_PHONE);
    await clockIn(mark, MARKS_PHONE);
    await clockIn(john, JOHNS_PHONE);
    // John clocks out on Mark's phone.
    expect((await clockOut(john, MARKS_PHONE)).status).toBe(200);

    const r = await report(hqAdmin);
    expect(itemFor(r, john)!.reasons.map((x) => x.code)).toEqual(['SHARED_DEVICE', 'CLOCK_OUT_OTHER_DEVICE']);
    expect(itemFor(r, john)!.clockOutDevice).toEqual({ name: 'Samsung SM-A515F', platform: 'android' });
    expect(itemFor(r, mark)!.reasons.map((x) => x.code)).toEqual(['SHARED_DEVICE']);

    const alerts = await inbox(hqAdmin);
    expect(alerts[0]!.body).toBe(
      'John Lim clocked out on a phone (Samsung SM-A515F) used by Mark Tan today.',
    );
  });

  it('flags clock-ins with no phone details at low severity', async () => {
    expect((await clockIn(mark)).status).toBe(201);
    const item = itemFor(await report(hqAdmin), mark)!;
    expect(item.severity).toBe('LOW');
    expect(item.reasons.map((x) => x.code)).toEqual(['NO_DEVICE_INFO']);
  });

  it('rejects a malformed device', async () => {
    const res = await clockIn(mark, { id: 'short', platform: 'windows' });
    expect(res.status).toBe(400);
  });
});

describe('suspicious clock-ins report', () => {
  beforeEach(async () => {
    await register(mark, MARKS_PHONE);
    await clockIn(mark, MARKS_PHONE);
    await clockIn(john, MARKS_PHONE);
  });

  it('is scoped to the offices an admin manages', async () => {
    expect((await report(branchAdmin)).items).toEqual([]);
    expect((await report(superAdmin)).items).toHaveLength(2);
    expect((await report(superAdmin, `&officeId=${branch}`)).items).toEqual([]);
    expect((await get(branchAdmin, `/admin/reports/suspicious-clock-ins?officeId=${hq}`)).status).toBe(403);
    expect((await get(mark, '/admin/reports/suspicious-clock-ins')).status).toBe(403);
  });

  it('downloads as CSV', async () => {
    const res = await get(
      hqAdmin,
      `/admin/reports/suspicious-clock-ins?from=${today}&to=${today}&format=csv`,
    );
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toContain(`suspicious-clock-ins-${today}-to-${today}.csv`);
    const lines = res.text
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    expect(lines[0]).toBe(
      'Date,Employee,Office,Clock in,Clock out,Severity,Reasons,Clock-in phone,Clock-out phone,Registered phone,Same phone as',
    );
    expect(lines).toHaveLength(3);
    expect(lines.some((l) => l.includes('John Lim') && l.includes('HIGH'))).toBe(true);
  });

  it('has no daily or register view', async () => {
    const res = await get(hqAdmin, '/admin/reports/suspicious-clock-ins?view=daily');
    expect(res.status).toBe(400);
  });
});
