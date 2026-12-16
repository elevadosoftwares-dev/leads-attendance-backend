import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool } from '../src/db/pool';
import { todayWorkDate } from '../src/utils/time';
import {
  app,
  auth,
  createAttendance,
  createOffice,
  createTask,
  createUser,
  linkOffices,
  resetDb,
  scalar,
  type TestUser,
} from './helpers';

/*
 * Edge cases of the multi-office work not covered by multi-office.test.ts: not-found and validation errors, the
 * `officeId` filters on every admin list, admins who manage more than one office, and team/task corner cases.
 * Same layout: HQ (Mark, John, HQ Admin) and Changi (Lisa, Changi Admin); the super admin sees both.
 */
const CHANGI = { lat: 1.3644, lng: 103.9915 };

let hq: number;
let changi: number;
let superAdmin: TestUser;
let hqAdmin: TestUser;
let changiAdmin: TestUser;
let mark: TestUser;
let john: TestUser;
let lisa: TestUser;
const today = todayWorkDate();

beforeEach(async () => {
  await resetDb();
  hq = await createOffice({ name: 'HQ' });
  changi = await createOffice({ name: 'Changi', lat: CHANGI.lat, lng: CHANGI.lng, radius: 200 });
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
const del = (user: TestUser, path: string) => request(app).delete(`/api/v1${path}`).set(auth(user));
const names = (rows: { user?: { name: string }; name?: string }[]) =>
  rows.map((r) => r.user?.name ?? r.name).sort();

const newOffice = {
  name: 'Tuas Yard',
  address: '10 Tuas South Ave',
  latitude: 1.3,
  longitude: 103.63,
  radiusMeters: 120,
};

describe('offices: errors and the older endpoint', () => {
  it('answers 404 for an unknown office', async () => {
    expect((await get(superAdmin, '/admin/offices/999999')).status).toBe(404);
    expect((await patch(superAdmin, '/admin/offices/999999', { radiusMeters: 200 })).status).toBe(404);
    expect((await post(superAdmin, '/admin/offices/999999/deactivate')).status).toBe(404);
    expect((await post(superAdmin, '/admin/offices/999999/reactivate')).status).toBe(404);
  });

  it('validates a new office', async () => {
    for (const bad of [
      { ...newOffice, name: '' },
      { ...newOffice, latitude: 91 },
      { ...newOffice, longitude: -181 },
      { ...newOffice, radiusMeters: 0 },
      { ...newOffice, defaultShiftStart: '25:00' },
      { ...newOffice, defaultShiftStart: '18:00', defaultShiftEnd: '09:00' },
    ]) {
      const res = await post(superAdmin, '/admin/offices', bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('is closed to employees', async () => {
    expect((await get(mark, '/admin/offices')).status).toBe(403);
    expect((await get(mark, '/admin/company')).status).toBe(403);
    expect((await get(mark, '/admin/teams')).status).toBe(403);
  });

  it('keeps /admin/office returning the caller’s own home office', async () => {
    expect((await get(changiAdmin, '/admin/office')).body.data).toMatchObject({ id: changi, name: 'Changi' });
    expect((await get(hqAdmin, '/admin/office')).body.data).toMatchObject({ id: hq, name: 'HQ' });
  });

  it('hides retired offices from sign-up and refuses sign-up to them', async () => {
    const id = (await post(superAdmin, '/admin/offices', newOffice)).body.data.id as number;
    await post(superAdmin, `/admin/offices/${id}/deactivate`);
    expect(names((await request(app).get('/api/v1/offices')).body.data)).toEqual(['Changi', 'HQ']);
    const signup = await request(app).post('/api/v1/auth/signup').send({
      name: 'Late Comer',
      email: 'late.comer@leads-ndt.com',
      password: 'Passw0rd!',
      officeId: id,
    });
    expect(signup.status).toBe(400);
  });

  it('does not let people be moved to a retired office', async () => {
    const id = (await post(superAdmin, '/admin/offices', newOffice)).body.data.id as number;
    await post(superAdmin, `/admin/offices/${id}/deactivate`);
    expect((await patch(superAdmin, `/admin/users/${mark.id}`, { officeId: id })).status).toBe(400);
  });
});

describe('an admin linked to two offices', () => {
  beforeEach(() => linkOffices(hqAdmin.id, [changi]));

  it('sees and manages the people of both', async () => {
    expect(names((await get(hqAdmin, '/admin/users?role=EMPLOYEE')).body.data)).toEqual([
      'John Lim',
      'Lisa Wong',
      'Mark Tan',
    ]);
    expect((await get(hqAdmin, '/admin/overview')).body.data.totalEmployees).toBe(3);
    expect((await get(hqAdmin, `/admin/overview?officeId=${changi}`)).body.data.totalEmployees).toBe(1);
    expect((await patch(hqAdmin, `/admin/users/${lisa.id}`, { name: 'Lisa Wong Tan' })).status).toBe(200);
    expect((await get(hqAdmin, `/admin/users/${lisa.id}/attendance`)).status).toBe(200);
  });

  it('can put a team in either office, but not mix in people from elsewhere', async () => {
    const res = await post(hqAdmin, '/admin/teams', {
      name: 'Changi crew',
      officeId: changi,
      memberIds: [lisa.id],
    });
    expect(res.status).toBe(201);
    expect(res.body.data.office).toEqual({ id: changi, name: 'Changi' });
    // Changi's own admin sees it too.
    expect(names((await get(changiAdmin, '/admin/teams')).body.data)).toEqual(['Changi crew']);
    expect(names((await get(hqAdmin, `/admin/teams?officeId=${hq}`)).body.data)).toEqual([]);
  });
});

describe('the officeId filter', () => {
  it('narrows tasks and task stats, and refuses offices outside the scope', async () => {
    await createTask({ assigneeId: mark.id, createdBy: superAdmin.id, dueDate: today });
    await createTask({ assigneeId: lisa.id, createdBy: superAdmin.id, dueDate: today });
    await createTask({ assigneeId: lisa.id, createdBy: superAdmin.id, dueDate: today, status: 'COMPLETED' });

    expect((await get(superAdmin, '/admin/tasks')).body.data.total).toBe(3);
    expect((await get(superAdmin, `/admin/tasks?officeId=${changi}`)).body.data.total).toBe(2);
    expect((await get(hqAdmin, '/admin/tasks')).body.data.total).toBe(1);
    expect((await get(hqAdmin, `/admin/tasks?officeId=${changi}`)).status).toBe(403);

    const stats = (await get(superAdmin, `/admin/tasks/stats?officeId=${changi}`)).body.data;
    expect(stats).toMatchObject({ pending: 1, completed: 1 });
    expect((await get(hqAdmin, '/admin/tasks/stats')).body.data).toMatchObject({ pending: 1, completed: 0 });
    expect((await get(changiAdmin, `/admin/tasks/stats?officeId=${hq}`)).status).toBe(403);
  });

  it('narrows leave', async () => {
    for (const user of [mark, lisa]) {
      const res = await post(superAdmin, '/admin/leaves', {
        userId: user.id,
        fromDate: today,
        toDate: today,
        reason: 'Medical',
      });
      expect(res.status).toBe(201);
    }
    expect(names((await get(superAdmin, '/admin/leaves')).body.data)).toEqual(['Lisa Wong', 'Mark Tan']);
    expect(names((await get(superAdmin, `/admin/leaves?officeId=${hq}`)).body.data)).toEqual(['Mark Tan']);
    expect(names((await get(changiAdmin, `/admin/leaves?date=${today}`)).body.data)).toEqual(['Lisa Wong']);
    expect((await get(changiAdmin, `/admin/leaves?officeId=${hq}`)).status).toBe(403);
  });

  it('narrows daily reports', async () => {
    for (const user of [mark, lisa]) {
      const shift = await createAttendance({
        userId: user.id,
        workDate: today,
        clockInUtc: new Date(Date.now() - 2 * 3600_000),
        clockOutUtc: new Date(Date.now() - 3600_000),
      });
      await scalar(
        `INSERT INTO dbo.DailyReports (AttendanceId, UserId, Summary, SubmittedUtc)
         OUTPUT INSERTED.ReportId VALUES (@a, @u, N'Work', SYSUTCDATETIME())`,
        (r) => r.input('a', shift).input('u', user.id),
      );
    }
    expect(names((await get(superAdmin, `/admin/reports?date=${today}`)).body.data)).toEqual([
      'Lisa Wong',
      'Mark Tan',
    ]);
    expect(names((await get(hqAdmin, `/admin/reports?date=${today}`)).body.data)).toEqual(['Mark Tan']);
    expect(names((await get(superAdmin, `/admin/reports?officeId=${changi}`)).body.data)).toEqual([
      'Lisa Wong',
    ]);
    expect((await get(hqAdmin, `/admin/reports?officeId=${changi}`)).status).toBe(403);
  });

  it('narrows live attendance and refuses unmanaged offices', async () => {
    expect(names((await get(superAdmin, `/admin/attendance/live?officeId=${hq}`)).body.data)).toEqual([
      'John Lim',
      'Mark Tan',
    ]);
    expect((await get(hqAdmin, `/admin/attendance/live?officeId=${changi}`)).status).toBe(403);
    expect((await get(hqAdmin, `/admin/overview?officeId=${changi}`)).status).toBe(403);
  });
});

describe('cross-office actions', () => {
  it('refuses manual attendance for someone in another office', async () => {
    // The office check runs before the date checks, so the time of day does not matter.
    const clockIn = new Date(Date.now() - 2 * 3600_000);
    const res = await post(hqAdmin, '/admin/attendance/manual', {
      userId: lisa.id,
      workDate: today,
      clockInUtc: clockIn.toISOString(),
      clockOutUtc: null,
      reason: 'Forgot phone',
    });
    expect(res.status).toBe(403);
  });

  it('answers 404 for history of an unknown person', async () => {
    expect((await get(superAdmin, '/admin/users/999999/attendance')).status).toBe(404);
  });

  it('refuses to approve a sign-up into an office the admin does not manage', async () => {
    await request(app).post('/api/v1/auth/signup').send({
      name: 'New Person',
      email: 'new.person@leads-ndt.com',
      password: 'Passw0rd!',
      officeId: hq,
    });
    const id = await scalar<number>(`SELECT UserId FROM dbo.Users WHERE Email = N'new.person@leads-ndt.com'`);
    expect((await post(changiAdmin, `/admin/users/${id}/approve`)).status).toBe(403);
    expect((await post(hqAdmin, `/admin/users/${id}/approve`, { officeId: changi })).status).toBe(403);
    expect((await post(hqAdmin, `/admin/users/${id}/approve`)).status).toBe(200);
  });
});

describe('teams and group tasks: corner cases', () => {
  const makeTeam = (memberIds: number[]) =>
    post(hqAdmin, '/admin/teams', { name: 'Inspection crew', officeId: hq, memberIds });
  const task = (body: object) =>
    post(hqAdmin, '/admin/tasks', {
      title: 'Hangar audit',
      priority: 'LOW',
      dueDate: today,
      dueTime: '17:00',
      ...body,
    });

  it('answers 404 for an unknown or deleted team and 403 for another office’s team', async () => {
    const id = (await makeTeam([mark.id])).body.data.id as number;
    expect((await get(changiAdmin, `/admin/teams/${id}`)).status).toBe(403);
    expect((await patch(changiAdmin, `/admin/teams/${id}`, { name: 'Mine' })).status).toBe(403);
    expect((await get(hqAdmin, '/admin/teams/999999')).status).toBe(404);

    await del(hqAdmin, `/admin/teams/${id}`);
    expect((await get(hqAdmin, `/admin/teams/${id}`)).status).toBe(404);
    expect((await task({ teamId: id })).status).toBe(404);
  });

  it('validates team bodies', async () => {
    expect((await post(hqAdmin, '/admin/teams', { name: '', officeId: hq, memberIds: [] })).status).toBe(400);
    expect((await post(hqAdmin, '/admin/teams', { name: 'X', memberIds: [] })).status).toBe(400);
    expect((await post(hqAdmin, '/admin/teams', { name: 'X', officeId: 999999, memberIds: [] })).status).toBe(
      400,
    );
    // Admins are not team members.
    expect((await makeTeam([hqAdmin.id])).status).toBe(400);
  });

  it('drops removed people from teams', async () => {
    const id = (await makeTeam([mark.id, john.id])).body.data.id as number;
    expect((await del(hqAdmin, `/admin/users/${mark.id}`)).status).toBe(200);
    const team = (await get(hqAdmin, `/admin/teams/${id}`)).body.data;
    expect(team.members.map((m: { id: number }) => m.id)).toEqual([john.id]);
    const created = await task({ teamId: id });
    expect(created.body.data.assignees.map((a: { id: number }) => a.id)).toEqual([john.id]);
  });

  it('needs at least one assignee or a team', async () => {
    expect((await task({})).status).toBe(400);
    expect((await task({ assigneeIds: [] })).status).toBe(400);
  });

  it('still takes a single assigneeId from older apps', async () => {
    const res = await task({ assigneeId: mark.id });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      assignee: { id: mark.id },
      assignees: [{ id: mark.id, status: 'TODO' }],
      team: null,
    });
  });

  it('does not duplicate someone who is both in the team and named', async () => {
    const teamId = (await makeTeam([mark.id, john.id])).body.data.id as number;
    const res = await task({ teamId, assigneeIds: [mark.id] });
    expect(res.body.data.progress).toEqual({ completed: 0, total: 2 });
  });

  it('unlinks the team with teamId: null and keeps the people', async () => {
    const teamId = (await makeTeam([mark.id, john.id])).body.data.id as number;
    const id = (await task({ teamId })).body.data.id as number;
    const res = await patch(hqAdmin, `/admin/tasks/${id}`, { teamId: null });
    expect(res.status).toBe(200);
    expect(res.body.data.team).toBeNull();
    expect(res.body.data.assignees).toHaveLength(2);
  });

  it('lets an assignee only change their own part, and others not at all', async () => {
    const id = (await task({ assigneeIds: [mark.id, john.id] })).body.data.id as number;
    expect((await patch(lisa, `/tasks/${id}/status`, { status: 'IN_PROGRESS' })).status).toBe(403);
    await patch(mark, `/tasks/${id}/status`, { status: 'IN_PROGRESS' });
    const detail = (await get(hqAdmin, `/tasks/${id}`)).body.data;
    expect(detail.assignees.map((a: { name: string; status: string }) => `${a.name}:${a.status}`)).toEqual([
      'John Lim:TODO',
      'Mark Tan:IN_PROGRESS',
    ]);
  });

  it('deletes a group task for everyone', async () => {
    const id = (await task({ assigneeIds: [mark.id, john.id] })).body.data.id as number;
    expect((await del(hqAdmin, `/admin/tasks/${id}`)).status).toBe(200);
    expect((await get(mark, '/tasks')).body.data.items).toEqual([]);
    expect((await get(john, '/tasks')).body.data.items).toEqual([]);
  });
});
