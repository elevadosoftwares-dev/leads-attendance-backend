import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closePool } from '../src/db/pool';
import { pushService } from '../src/services/push.service';
import { addDaysToWorkDate, todayWorkDate } from '../src/utils/time';
import {
  app,
  auth,
  createAttendance,
  OFFICE,
  createOffice,
  createTask,
  createUser,
  linkOffices,
  pointNorth,
  resetDb,
  scalar,
  type TestUser,
} from './helpers';

/*
 * Two offices: HQ (the default test office) and Changi, about 15 km away. Each has its own admin; the super admin
 * sees both. Mark and John work at HQ, Lisa at Changi.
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
const names = (rows: { user?: { name: string }; name?: string }[]) =>
  rows.map((r) => r.user?.name ?? r.name).sort();

const newOffice = {
  name: 'Tuas Yard',
  address: '10 Tuas South Ave',
  latitude: 1.3,
  longitude: 103.63,
  radiusMeters: 120,
};

describe('office CRUD', () => {
  it('is created, edited, retired and restored by the super admin only', async () => {
    expect((await post(hqAdmin, '/admin/offices', newOffice)).status).toBe(403);
    const created = await post(superAdmin, '/admin/offices', newOffice);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      ...newOffice,
      defaultShiftStart: '09:00',
      defaultShiftEnd: '18:00',
      lateGraceMinutes: 10,
      isActive: true,
    });
    const id = created.body.data.id as number;

    expect((await patch(hqAdmin, `/admin/offices/${id}`, { radiusMeters: 300 })).status).toBe(403);
    const edited = await patch(superAdmin, `/admin/offices/${id}`, {
      radiusMeters: 300,
      defaultShiftStart: '08:00',
    });
    expect(edited.body.data).toMatchObject({ radiusMeters: 300, defaultShiftStart: '08:00' });
    const backwards = await patch(superAdmin, `/admin/offices/${id}`, { defaultShiftEnd: '07:00' });
    expect(backwards.status).toBe(400);

    const retired = await post(superAdmin, `/admin/offices/${id}/deactivate`);
    expect(retired.body.data.isActive).toBe(false);
    expect(names((await get(superAdmin, '/admin/offices')).body.data)).toEqual(['Changi', 'HQ']);
    expect(names((await get(superAdmin, '/admin/offices?includeInactive=true')).body.data)).toEqual([
      'Changi',
      'HQ',
      'Tuas Yard',
    ]);
    expect((await post(superAdmin, `/admin/offices/${id}/reactivate`)).body.data.isActive).toBe(true);
  });

  it('cannot retire an office people still work at, or the last office', async () => {
    const busy = await post(superAdmin, `/admin/offices/${changi}/deactivate`);
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe('OFFICE_IN_USE');

    const empty = (await post(superAdmin, '/admin/offices', newOffice)).body.data.id as number;
    expect((await post(superAdmin, `/admin/offices/${empty}/deactivate`)).status).toBe(200);
  });

  it('lists only the offices an admin manages, with head counts', async () => {
    const hqList = (await get(hqAdmin, '/admin/offices')).body.data;
    expect(hqList).toHaveLength(1);
    expect(hqList[0]).toMatchObject({ id: hq, name: 'HQ', employeeCount: 2 });
    expect((await get(hqAdmin, `/admin/offices/${changi}`)).status).toBe(403);

    await linkOffices(hqAdmin.id, [changi]);
    expect(names((await get(hqAdmin, '/admin/offices')).body.data)).toEqual(['Changi', 'HQ']);
  });

  it('offers active office names to the sign-up form without signing in', async () => {
    const res = await request(app).get('/api/v1/offices');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      { id: changi, name: 'Changi' },
      { id: hq, name: 'HQ' },
    ]);
  });
});

describe('sign-up with an office', () => {
  it('joins the chosen office and tells only that office’s admins', async () => {
    const notify = vi.spyOn(pushService, 'notifyUsers');
    const res = await request(app).post('/api/v1/auth/signup').send({
      name: 'New Person',
      email: 'new.person@leads-ndt.com',
      password: 'Passw0rd!',
      officeId: changi,
    });
    expect(res.status).toBe(201);
    expect(
      await scalar<number>(`SELECT OfficeId FROM dbo.Users WHERE Email = N'new.person@leads-ndt.com'`),
    ).toBe(changi);
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.arrayContaining([changiAdmin.id, superAdmin.id]),
        expect.objectContaining({ title: 'New sign-up awaiting approval' }),
      ),
    );
    const recipients = notify.mock.calls.find((c) => c[1].title === 'New sign-up awaiting approval')![0];
    expect(recipients).not.toContain(hqAdmin.id);

    // Only Changi's admins see it waiting.
    expect(names((await get(changiAdmin, '/admin/users?status=PENDING')).body.data)).toEqual(['New Person']);
    expect((await get(hqAdmin, '/admin/users?status=PENDING')).body.data).toEqual([]);
  });

  it('refuses an unknown office', async () => {
    const res = await request(app)
      .post('/api/v1/auth/signup')
      .send({ name: 'New Person', email: 'x.person@leads-ndt.com', password: 'Passw0rd!', officeId: 999999 });
    expect(res.status).toBe(400);
  });
});

describe('clock-in at several offices', () => {
  const at = (lat: number, lng: number) => ({ latitude: lat, longitude: lng, accuracy: 5, isMocked: false });

  it('works at the home office and at linked offices, recording where', async () => {
    const today_ = await get(mark, '/me/today');
    expect(names(today_.body.data.offices)).toEqual(['HQ']);

    const refused = await post(mark, '/attendance/clock-in', at(CHANGI.lat, CHANGI.lng));
    expect(refused.status).toBe(422);
    expect(refused.body.error.details).toMatchObject({ officeId: hq, officeName: 'HQ' });

    await linkOffices(mark.id, [changi]);
    expect((await get(mark, '/me/today')).body.data.offices.map((o: { name: string }) => o.name)).toEqual([
      'HQ',
      'Changi',
    ]);
    const res = await post(mark, '/attendance/clock-in', at(CHANGI.lat + 0.0005, CHANGI.lng));
    expect(res.status).toBe(201);
    expect(res.body.data.office).toEqual({ id: changi, name: 'Changi' });

    // HQ's admin still sees Mark (home office), with the office he clocked in at.
    const live = (await get(hqAdmin, '/admin/attendance/live')).body.data;
    expect(live.find((r: { user: { id: number } }) => r.user.id === mark.id)).toMatchObject({
      status: expect.stringMatching(/IN_OFFICE|LATE/),
      office: { id: hq, name: 'HQ' },
      shiftOffice: { id: changi, name: 'Changi' },
    });
  });

  it('judges accuracy by the office the fix is inside', async () => {
    await linkOffices(mark.id, [changi]);
    await scalar(`UPDATE dbo.Offices SET MaxAccuracyMeters = 100 WHERE OfficeId = ${changi}; SELECT 1`);
    const rough = { ...at(CHANGI.lat, CHANGI.lng), accuracy: 80 };
    const res = await post(mark, '/attendance/clock-in', rough);
    expect(res.status).toBe(201);
    expect(res.body.data.office).toEqual({ id: changi, name: 'Changi' });
  });

  it('asks for the home office accuracy when the rough fix is near it', async () => {
    await linkOffices(mark.id, [changi]);
    await scalar(`UPDATE dbo.Offices SET MaxAccuracyMeters = 100 WHERE OfficeId = ${changi}; SELECT 1`);
    const res = await post(mark, '/attendance/clock-in', { ...at(OFFICE.lat, OFFICE.lng), accuracy: 80 });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: 'LOW_ACCURACY', details: { maxAccuracy: 50 } });
  });

  it('ignores retired offices', async () => {
    await linkOffices(mark.id, [changi]);
    await scalar(`UPDATE dbo.Offices SET IsActive = 0 WHERE OfficeId = ${changi}; SELECT 1`);
    expect((await post(mark, '/attendance/clock-in', at(CHANGI.lat, CHANGI.lng))).status).toBe(422);
    expect(
      (await post(mark, '/attendance/clock-in', { ...pointNorth(10), accuracy: 5, isMocked: false })).status,
    ).toBe(201);
  });
});

describe('admin scope', () => {
  it('limits users, live attendance, overview and leave to the admin’s offices', async () => {
    expect(names((await get(hqAdmin, '/admin/users?role=EMPLOYEE')).body.data)).toEqual([
      'John Lim',
      'Mark Tan',
    ]);
    expect(names((await get(changiAdmin, '/admin/users?role=EMPLOYEE')).body.data)).toEqual(['Lisa Wong']);
    expect(names((await get(superAdmin, '/admin/users?role=EMPLOYEE')).body.data)).toEqual([
      'John Lim',
      'Lisa Wong',
      'Mark Tan',
    ]);
    expect(names((await get(superAdmin, `/admin/users?role=EMPLOYEE&officeId=${changi}`)).body.data)).toEqual(
      ['Lisa Wong'],
    );
    expect((await get(hqAdmin, `/admin/users?officeId=${changi}`)).status).toBe(403);

    expect(names((await get(changiAdmin, '/admin/attendance/live')).body.data)).toEqual(['Lisa Wong']);
    expect((await get(hqAdmin, '/admin/overview')).body.data.totalEmployees).toBe(2);
    expect((await get(superAdmin, '/admin/overview')).body.data.totalEmployees).toBe(3);
    expect((await get(superAdmin, `/admin/overview?officeId=${changi}`)).body.data.totalEmployees).toBe(1);
  });

  it('refuses to manage people of other offices', async () => {
    expect((await request(app).delete(`/api/v1/admin/users/${lisa.id}`).set(auth(hqAdmin))).status).toBe(403);
    expect((await patch(hqAdmin, `/admin/users/${lisa.id}`, { name: 'Renamed' })).status).toBe(403);
    const leave = await post(hqAdmin, '/admin/leaves', {
      userId: lisa.id,
      fromDate: today,
      toDate: today,
      reason: 'Sick',
    });
    expect(leave.status).toBe(403);
  });

  it('creates and moves people only within managed offices', async () => {
    const body = { name: 'Amy Teo', email: 'amy.teo@leads-ndt.com', password: 'Passw0rd!', role: 'EMPLOYEE' };
    expect((await post(hqAdmin, '/admin/users', { ...body, officeId: changi })).status).toBe(403);
    const created = await post(hqAdmin, '/admin/users', body);
    expect(created.status).toBe(201);
    expect(created.body.data.office).toEqual({ id: hq, name: 'HQ' });

    // The super admin may move her and let her clock in at HQ too.
    const moved = await patch(superAdmin, `/admin/users/${created.body.data.id}`, {
      officeId: changi,
      linkedOfficeIds: [hq],
    });
    expect(moved.status).toBe(200);
    expect(moved.body.data).toMatchObject({
      office: { id: changi, name: 'Changi' },
      linkedOffices: [{ id: hq, name: 'HQ' }],
    });
  });
});

describe('attendance history', () => {
  it('shows any past date and each person’s month to their admins', async () => {
    const yesterday = addDaysToWorkDate(today, -1);
    await createAttendance({
      userId: mark.id,
      workDate: yesterday,
      clockInUtc: new Date(Date.now() - 30 * 3600_000),
      clockOutUtc: new Date(Date.now() - 22 * 3600_000),
    });

    const day = (await get(hqAdmin, `/admin/attendance/live?date=${yesterday}`)).body.data;
    expect(day.find((r: { user: { id: number } }) => r.user.id === mark.id).status).toBe('CLOCKED_OUT');
    expect(day.find((r: { user: { id: number } }) => r.user.id === john.id).status).toBe('ABSENT');

    const month = yesterday.slice(0, 7);
    const history = await get(hqAdmin, `/admin/users/${mark.id}/attendance?month=${month}`);
    expect(history.status).toBe(200);
    expect(history.body.data).toMatchObject({
      user: { id: mark.id, name: 'Mark Tan' },
      office: { id: hq, name: 'HQ' },
      month,
      days: [expect.objectContaining({ workDate: yesterday, office: { id: hq, name: 'HQ' } })],
    });
    expect((await get(changiAdmin, `/admin/users/${mark.id}/attendance`)).status).toBe(403);
  });
});

describe('teams and group tasks', () => {
  async function makeTeam(user: TestUser, memberIds: number[], officeId = hq) {
    return post(user, '/admin/teams', { name: 'Inspection crew', officeId, memberIds });
  }

  it('manages teams within the admin’s offices', async () => {
    const res = await makeTeam(hqAdmin, [mark.id, john.id]);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      name: 'Inspection crew',
      office: { id: hq, name: 'HQ' },
      members: [
        { id: john.id, name: 'John Lim', initials: 'JL' },
        { id: mark.id, name: 'Mark Tan', initials: 'MT' },
      ],
    });
    expect((await makeTeam(hqAdmin, [lisa.id])).status).toBe(400);
    expect((await makeTeam(hqAdmin, [], changi)).status).toBe(403);
    expect((await get(changiAdmin, '/admin/teams')).body.data).toEqual([]);

    const id = res.body.data.id as number;
    const renamed = await patch(hqAdmin, `/admin/teams/${id}`, { name: 'NDT crew', memberIds: [mark.id] });
    expect(renamed.body.data).toMatchObject({ name: 'NDT crew', members: [{ id: mark.id }] });
    expect((await request(app).delete(`/api/v1/admin/teams/${id}`).set(auth(hqAdmin))).status).toBe(200);
    expect((await get(hqAdmin, '/admin/teams')).body.data).toEqual([]);
  });

  it('assigns a task to a team and to extra people, each finishing their own part', async () => {
    const teamId = (await makeTeam(hqAdmin, [mark.id])).body.data.id as number;
    const notify = vi.spyOn(pushService, 'notifyUsers');
    const created = await post(hqAdmin, '/admin/tasks', {
      title: 'Hangar audit',
      teamId,
      assigneeIds: [john.id],
      priority: 'HIGH',
      dueDate: today,
      dueTime: '17:00',
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      status: 'TODO',
      team: { id: teamId, name: 'Inspection crew' },
      progress: { completed: 0, total: 2 },
    });
    expect(created.body.data.assignees.map((a: { name: string }) => a.name)).toEqual([
      'John Lim',
      'Mark Tan',
    ]);
    expect(notify).toHaveBeenCalledWith(
      expect.arrayContaining([mark.id, john.id]),
      expect.objectContaining({ title: 'New task assigned' }),
    );
    const id = created.body.data.id as number;

    // Each sees it in their own list with their own status.
    expect((await get(mark, '/tasks')).body.data.items.map((t: { id: number }) => t.id)).toEqual([id]);
    await patch(mark, `/tasks/${id}/status`, { status: 'IN_PROGRESS' });
    const markDone = await patch(mark, `/tasks/${id}/status`, { status: 'COMPLETED' });
    // Done, waiting for the admin's approval: it counts as finished once approved.
    expect(markDone.body.data).toMatchObject({
      status: 'COMPLETED',
      reviewStatus: 'PENDING',
      progress: { completed: 0, total: 2 },
      awaitingApproval: 1,
    });
    expect((await get(john, `/tasks/${id}`)).body.data.status).toBe('TODO');

    // The admin sees the roll-up: in progress until John finishes too.
    expect((await get(hqAdmin, `/tasks/${id}`)).body.data.status).toBe('IN_PROGRESS');
    await patch(john, `/tasks/${id}/status`, { status: 'IN_PROGRESS' });
    await patch(john, `/tasks/${id}/status`, { status: 'COMPLETED' });
    const waiting = (await get(hqAdmin, `/tasks/${id}`)).body.data;
    expect(waiting).toMatchObject({ status: 'IN_PROGRESS', awaitingApproval: 2 });
    for (const userId of [mark.id, john.id]) {
      const approved = await request(app)
        .post(`/api/v1/admin/tasks/${id}/review`)
        .set(auth(hqAdmin))
        .send({ decision: 'APPROVE', userId });
      expect(approved.status).toBe(200);
    }
    const done = (await get(hqAdmin, `/tasks/${id}`)).body.data;
    expect(done).toMatchObject({ status: 'COMPLETED', progress: { completed: 2, total: 2 } });
    expect(done.completedUtc).toMatch(/Z$/);

    expect((await get(hqAdmin, `/admin/tasks?teamId=${teamId}`)).body.data.total).toBe(1);
    expect((await get(changiAdmin, '/admin/tasks')).body.data.total).toBe(0);
    expect((await get(changiAdmin, `/tasks/${id}`)).status).toBe(403);
  });

  it('replaces assignees on edit and only tells the new ones', async () => {
    const id = await createTask({ assigneeId: mark.id, createdBy: hqAdmin.id, dueDate: today });
    const notify = vi.spyOn(pushService, 'notifyUsers');
    const res = await patch(hqAdmin, `/admin/tasks/${id}`, { assigneeIds: [mark.id, john.id] });
    expect(res.status).toBe(200);
    expect(res.body.data.progress).toEqual({ completed: 0, total: 2 });
    expect(notify).toHaveBeenCalledWith([john.id], expect.objectContaining({ title: 'New task assigned' }));

    notify.mockClear();
    const removed = await patch(hqAdmin, `/admin/tasks/${id}`, { assigneeIds: [john.id] });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith([mark.id], expect.objectContaining({ title: 'Task reassigned' }));
    expect(removed.body.data.assignees.map((a: { id: number }) => a.id)).toEqual([john.id]);
    expect((await get(mark, `/tasks/${id}`)).status).toBe(403);
    expect((await patch(hqAdmin, `/admin/tasks/${id}`, { assigneeIds: [lisa.id] })).status).toBe(400);
  });

  it('carries over only the employee’s own part', async () => {
    const id = await createTask({ assigneeIds: [mark.id, john.id], createdBy: hqAdmin.id, dueDate: today });
    await createAttendance({ userId: mark.id, workDate: today, clockInUtc: new Date(Date.now() - 60_000) });
    const res = await post(mark, '/attendance/clock-out', {
      ...pointNorth(10),
      accuracy: 5,
      isMocked: false,
      summary: 'Done for today',
      carryOverTaskIds: [id],
    });
    expect(res.status).toBe(200);
    const statuses = (await get(hqAdmin, `/tasks/${id}`)).body.data.assignees.map(
      (a: { name: string; status: string }) => `${a.name}:${a.status}`,
    );
    expect(statuses).toEqual(['John Lim:TODO', 'Mark Tan:CARRIED_OVER']);
  });
});
