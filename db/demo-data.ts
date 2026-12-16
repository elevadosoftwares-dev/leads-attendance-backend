/* eslint-disable no-console */
/**
 * Adds easy-to-follow demo data on top of a seeded database (`npm run seed` first):
 * admins and employees in the first two offices, teams, three weeks of attendance (on time, late,
 * manual and corrected shifts, daily reports), today's live picture, tasks in every state, leave in
 * every state, notices and notifications.
 *
 *   npm run seed:demo
 *
 * Every demo account uses an @example.com address and the password printed at the end. Nothing
 * existing is changed or removed. It refuses to run twice, and never runs in production.
 */
import bcrypt from 'bcrypt';
import { isProduction } from '../src/config/env';
import { closePool, getPool, sql } from '../src/db/pool';
import {
  addDaysToWorkDate,
  combineWorkDateAndTime,
  isWeekend,
  setCompanyTimezone,
  todayWorkDate,
} from '../src/utils/time';

const DEMO_PASSWORD = 'Demo1234';
const DOMAIN = 'example.com';

type Req = sql.Request;

// ---------- People ----------
// `office` is the index into the first two offices (0 = first office, 1 = second).
type Habit = 'punctual' | 'usually-on-time' | 'often-late';
interface Person {
  key: string;
  name: string;
  role: 'ADMIN' | 'EMPLOYEE';
  office: 0 | 1;
  status?: 'ACTIVE' | 'PENDING' | 'INACTIVE';
  habit?: Habit;
  shift?: [string, string];
}

const PEOPLE: Person[] = [
  // First office
  { key: 'sarah', name: 'Sarah Lim', role: 'ADMIN', office: 0 },
  { key: 'mark', name: 'Mark Tan', role: 'EMPLOYEE', office: 0, habit: 'usually-on-time' },
  {
    key: 'siti',
    name: 'Siti Nurhaliza',
    role: 'EMPLOYEE',
    office: 0,
    habit: 'punctual',
    shift: ['08:30', '17:30'],
  },
  { key: 'rajesh', name: 'Rajesh Kumar', role: 'EMPLOYEE', office: 0, habit: 'punctual' },
  { key: 'weiling', name: 'Wei Ling Chen', role: 'EMPLOYEE', office: 0, habit: 'often-late' },
  { key: 'ahmad', name: 'Ahmad Faizal', role: 'EMPLOYEE', office: 0, habit: 'usually-on-time' },
  { key: 'priya', name: 'Priya Nair', role: 'EMPLOYEE', office: 0, habit: 'punctual' },
  { key: 'daniel', name: 'Daniel Ong', role: 'EMPLOYEE', office: 0, status: 'PENDING' },
  { key: 'james', name: 'James Wong', role: 'EMPLOYEE', office: 0, status: 'INACTIVE' },
  // Second office
  { key: 'karthik', name: 'Karthik Raja', role: 'ADMIN', office: 1 },
  { key: 'divya', name: 'Divya Subramaniam', role: 'EMPLOYEE', office: 1, habit: 'punctual' },
  { key: 'arun', name: 'Arun Prakash', role: 'EMPLOYEE', office: 1, habit: 'usually-on-time' },
  { key: 'meena', name: 'Meena Lakshmi', role: 'EMPLOYEE', office: 1, habit: 'often-late' },
  { key: 'vignesh', name: 'Vignesh Kumar', role: 'EMPLOYEE', office: 1, habit: 'usually-on-time' },
  { key: 'lakshmi', name: 'Lakshmi Narayanan', role: 'EMPLOYEE', office: 1, habit: 'punctual' },
  { key: 'sanjay', name: 'Sanjay Murugan', role: 'EMPLOYEE', office: 1, status: 'PENDING' },
];

const TEAMS: { name: string; office: 0 | 1; members: string[] }[] = [
  { name: 'Inspection Crew', office: 0, members: ['mark', 'rajesh', 'ahmad'] },
  { name: 'Reports & Quality', office: 0, members: ['siti', 'weiling', 'priya'] },
  { name: 'Field Team', office: 1, members: ['arun', 'vignesh'] },
  { name: 'Office Support', office: 1, members: ['divya', 'meena', 'lakshmi'] },
];

// Everyday work, by team, used for past days.
const ROUTINE: Record<string, string[]> = {
  'Inspection Crew': [
    'Inspect engine fan blades – Aircraft 9V-SKB',
    'Ultrasonic test on wing bracket welds',
    'Eddy current check on landing gear wheel hubs',
    'Visual inspection of cargo door hinges',
    'Magnetic particle test on engine mounts',
  ],
  'Reports & Quality': [
    'Write inspection report for job #1038',
    'Review and sign off yesterday’s test results',
    'File calibration certificates',
    'Update the job tracker with completed work',
    'Check report photos are labelled correctly',
  ],
  'Field Team': [
    'Weld check at client site – Coimbatore Foundry',
    'Thickness gauging on storage tank #2',
    'Pipe inspection at Tirupur Textiles plant',
    'Site safety walk-through before testing',
  ],
  'Office Support': [
    'Prepare quotation for new client enquiry',
    'Book equipment courier for field team',
    'Update customer contact list',
    'Send weekly timesheets to accounts',
  ],
};

const REPORT_EXTRAS = [
  'All work finished on time.',
  'No issues today.',
  'Waiting on client photos for one job; will follow up tomorrow.',
  'Equipment working fine.',
  'Shared results with the supervisor.',
];

// Deterministic "random" so every run gives the same, believable data.
let seed = 42;
function rand(): number {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
}
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

function addMinutes(time: string, minutes: number): string {
  const [h, m] = time.split(':').map(Number) as [number, number];
  const total = h * 60 + m + minutes;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function workDaysBack(today: string, count: number): string[] {
  const days: string[] = [];
  let d = addDaysToWorkDate(today, -1);
  while (days.length < count) {
    if (!isWeekend(d)) days.unshift(d);
    d = addDaysToWorkDate(d, -1);
  }
  return days;
}

function nextWorkDay(date: string): string {
  let d = addDaysToWorkDate(date, 1);
  while (isWeekend(d)) d = addDaysToWorkDate(d, 1);
  return d;
}

async function main() {
  if (isProduction) throw new Error('Refusing to add demo data in production.');
  const pool = await getPool();

  const tz = (await pool.request().query('SELECT Timezone FROM dbo.CompanySettings WHERE Id = 1'))
    .recordset[0]?.Timezone as string | undefined;
  if (tz) setCompanyTimezone(tz);

  const existing = await pool
    .request()
    .input('d', sql.NVarChar, `%@${DOMAIN}`)
    .query('SELECT COUNT(*) AS n FROM dbo.Users WHERE Email LIKE @d');
  if (existing.recordset[0].n > 0) {
    throw new Error(
      'Demo data is already loaded (found @example.com accounts). Run `npm run seed` to start over.',
    );
  }

  const offices = (
    await pool.request().query(
      `SELECT TOP 2 OfficeId, Name, Latitude, Longitude, RadiusMeters,
              CONVERT(char(5), DefaultShiftStart, 108) AS ShiftStart,
              CONVERT(char(5), DefaultShiftEnd, 108) AS ShiftEnd, LateGraceMinutes
         FROM dbo.Offices WHERE IsActive = 1 ORDER BY OfficeId`,
    )
  ).recordset as {
    OfficeId: number;
    Name: string;
    Latitude: number;
    Longitude: number;
    RadiusMeters: number;
    ShiftStart: string;
    ShiftEnd: string;
    LateGraceMinutes: number;
  }[];
  if (offices.length === 0) throw new Error('No office found. Run `npm run seed` first.');
  // With a single office, everyone goes there.
  const officeOf = (i: 0 | 1) => offices[Math.min(i, offices.length - 1)]!;

  const superAdmin = (
    await pool
      .request()
      .query(`SELECT TOP 1 UserId FROM dbo.Users WHERE Role = N'SUPER_ADMIN' ORDER BY UserId`)
  ).recordset[0]?.UserId as number | undefined;
  if (!superAdmin) throw new Error('No super admin found. Run `npm run seed` first.');

  const hash = await bcrypt.hash(DEMO_PASSWORD, 12);
  const today = todayWorkDate();
  const now = new Date();
  const pastDays = workDaysBack(today, 15);
  const tomorrow = nextWorkDay(today);
  const dayBefore = (d: string, n: number) => addDaysToWorkDate(d, -n);

  const tx = new sql.Transaction(pool);
  await tx.begin();
  const req = (): Req => new sql.Request(tx);
  const counts: Record<string, number> = {};
  const bump = (k: string, n = 1) => (counts[k] = (counts[k] ?? 0) + n);

  try {
    // ---------- Users ----------
    const id: Record<string, number> = {};
    const personByKey = new Map(PEOPLE.map((p) => [p.key, p]));
    for (const p of PEOPLE) {
      const office = officeOf(p.office);
      const [start, end] = p.shift ?? [office.ShiftStart, office.ShiftEnd];
      const status = p.status ?? 'ACTIVE';
      const email = `${p.name.toLowerCase().replace(/[^a-z]+/g, '.')}@${DOMAIN}`;
      const createdDaysAgo = status === 'PENDING' ? 1 : 40;
      const r = await req()
        .input('name', sql.NVarChar, p.name)
        .input('email', sql.NVarChar, email)
        .input('hash', sql.NVarChar, hash)
        .input('role', sql.NVarChar, p.role)
        .input('office', sql.Int, office.OfficeId)
        .input('start', sql.VarChar, start)
        .input('end', sql.VarChar, end)
        .input('status', sql.NVarChar, status)
        .input('active', sql.Bit, status === 'ACTIVE')
        .input('created', sql.DateTime2, new Date(now.getTime() - createdDaysAgo * 86400000))
        .query(
          `INSERT INTO dbo.Users (Name, Email, PasswordHash, Role, OfficeId, ShiftStart, ShiftEnd, Status, IsActive, CreatedUtc)
           OUTPUT INSERTED.UserId
           VALUES (@name, @email, @hash, @role, @office, CAST(@start AS time), CAST(@end AS time), @status, @active, @created)`,
        );
      id[p.key] = r.recordset[0].UserId;
      bump('users');
    }
    const adminOf = (p: Person) => id[p.office === 0 ? 'sarah' : 'karthik']!;

    // ---------- Teams ----------
    const teamId: Record<string, number> = {};
    const teamOf: Record<string, string> = {};
    for (const t of TEAMS) {
      const r = await req()
        .input('name', sql.NVarChar, t.name)
        .input('office', sql.Int, officeOf(t.office).OfficeId)
        .input('by', sql.Int, id[t.office === 0 ? 'sarah' : 'karthik'])
        .query(
          `INSERT INTO dbo.Teams (Name, OfficeId, CreatedBy) OUTPUT INSERTED.TeamId VALUES (@name, @office, @by)`,
        );
      teamId[t.name] = r.recordset[0].TeamId;
      for (const m of t.members) {
        teamOf[m] = t.name;
        await req()
          .input('t', sql.Int, teamId[t.name])
          .input('u', sql.Int, id[m])
          .query('INSERT INTO dbo.TeamMembers (TeamId, UserId) VALUES (@t, @u)');
      }
      bump('teams');
    }

    // ---------- Leave ----------
    // Rajesh is off yesterday and today, so he has no attendance then.
    const yesterday = pastDays[pastDays.length - 1]!;
    const onLeave = new Set([`rajesh:${yesterday}`, `rajesh:${today}`]);
    const leaves: {
      who: string;
      from: string;
      to: string;
      reason: string;
      status: 'APPROVED' | 'PENDING' | 'REJECTED' | 'CANCELLED';
      /** Leave type code: CL casual, SL sick, EL earned. */
      type: 'CL' | 'SL' | 'EL';
      halfDay?: 'AM' | 'PM';
      note?: string;
      requestedDaysAgo: number;
    }[] = [
      {
        who: 'rajesh',
        from: yesterday,
        to: today,
        reason: 'Medical appointment and rest',
        type: 'SL',
        status: 'APPROVED',
        requestedDaysAgo: 5,
      },
      {
        who: 'siti',
        from: addDaysToWorkDate(today, 7),
        to: addDaysToWorkDate(today, 9),
        reason: 'Sister’s wedding in Johor Bahru',
        type: 'CL',
        status: 'PENDING',
        requestedDaysAgo: 1,
      },
      {
        who: 'meena',
        from: addDaysToWorkDate(today, 14),
        to: addDaysToWorkDate(today, 16),
        reason: 'Year-end trip to my hometown',
        type: 'EL',
        status: 'PENDING',
        requestedDaysAgo: 0,
      },
      {
        who: 'arun',
        from: addDaysToWorkDate(today, 9),
        to: addDaysToWorkDate(today, 11),
        reason: 'Christmas holiday with family',
        type: 'EL',
        status: 'APPROVED',
        requestedDaysAgo: 6,
      },
      {
        who: 'weiling',
        from: dayBefore(today, 13),
        to: dayBefore(today, 13),
        reason: 'Personal errands',
        type: 'CL',
        status: 'REJECTED',
        note: 'Quarter-end audit that day – please pick another date',
        requestedDaysAgo: 20,
      },
      {
        who: 'mark',
        from: addDaysToWorkDate(today, 3),
        to: addDaysToWorkDate(today, 3),
        reason: 'Dentist visit',
        type: 'SL',
        status: 'CANCELLED',
        requestedDaysAgo: 4,
      },
      {
        who: 'priya',
        from: addDaysToWorkDate(today, 2),
        to: addDaysToWorkDate(today, 2),
        reason: 'Bank visit in the morning',
        type: 'CL',
        halfDay: 'AM',
        status: 'APPROVED',
        requestedDaysAgo: 2,
      },
    ];
    const leaveTypeIds = Object.fromEntries(
      (await req().query('SELECT Code, LeaveTypeId FROM dbo.LeaveTypes')).recordset.map(
        (r: { Code: string; LeaveTypeId: number }) => [r.Code, r.LeaveTypeId],
      ),
    ) as Record<string, number>;
    // Leave is a weekday matter: nudge weekend dates onto the next working day.
    const weekday = (d: string) => (isWeekend(d) ? nextWorkDay(d) : d);
    const leaveId: Record<string, number> = {};
    for (const l of leaves) {
      const from = weekday(l.from);
      const to = l.to < from ? from : weekday(l.to);
      const person = personByKey.get(l.who)!;
      const reviewed = l.status === 'APPROVED' || l.status === 'REJECTED';
      const created = new Date(now.getTime() - l.requestedDaysAgo * 86400000 - 3 * 3600000);
      const r = await req()
        .input('u', sql.Int, id[l.who])
        .input('from', sql.Date, from)
        .input('to', sql.Date, to)
        .input('reason', sql.NVarChar, l.reason)
        .input('status', sql.NVarChar, l.status)
        .input('by', sql.Int, id[l.who])
        .input('created', sql.DateTime2, created)
        .input('rby', sql.Int, reviewed ? adminOf(person) : null)
        .input('rutc', sql.DateTime2, reviewed ? new Date(created.getTime() + 5 * 3600000) : null)
        .input('note', sql.NVarChar, l.note ?? null)
        .input('type', sql.Int, leaveTypeIds[l.type])
        .input('half', sql.NVarChar, l.halfDay ?? null)
        .query(
          `INSERT INTO dbo.Leaves
             (UserId, FromDate, ToDate, Reason, Status, CreatedBy, CreatedUtc, ReviewedBy, ReviewedUtc, ReviewNote,
              LeaveTypeId, HalfDay)
           OUTPUT INSERTED.LeaveId
           VALUES (@u, @from, @to, @reason, @status, @by, @created, @rby, @rutc, @note, @type, @half)`,
        );
      leaveId[l.who] = r.recordset[0].LeaveId;
      bump('leave requests');
    }

    // ---------- Tasks ----------
    async function addTask(opts: {
      title: string;
      description: string;
      priority: 'HIGH' | 'MEDIUM' | 'LOW';
      by: number;
      createdOn: string;
      team?: string;
      parts: {
        who: string;
        due: string;
        dueTime: string;
        status: 'TODO' | 'IN_PROGRESS' | 'COMPLETED' | 'CARRIED_OVER';
        doneAt?: Date;
      }[];
    }): Promise<number> {
      const last = opts.parts.reduce((a, b) => (a.due >= b.due ? a : b));
      const lastDue = combineWorkDateAndTime(last.due, last.dueTime);
      const r = await req()
        .input('title', sql.NVarChar, opts.title)
        .input('desc', sql.NVarChar, opts.description)
        .input('by', sql.Int, opts.by)
        .input('prio', sql.NVarChar, opts.priority)
        .input('due', sql.DateTime2, lastDue)
        .input('dueDate', sql.Date, last.due)
        .input('team', sql.Int, opts.team ? teamId[opts.team] : null)
        .input('created', sql.DateTime2, combineWorkDateAndTime(opts.createdOn, '08:30'))
        .query(
          `INSERT INTO dbo.Tasks (Title, Description, CreatedBy, Priority, DueUtc, DueWorkDate, TeamId, CreatedUtc)
           OUTPUT INSERTED.TaskId
           VALUES (@title, @desc, @by, @prio, @due, @dueDate, @team, @created)`,
        );
      const taskId = r.recordset[0].TaskId as number;
      for (const part of opts.parts) {
        await req()
          .input('t', sql.Int, taskId)
          .input('u', sql.Int, id[part.who])
          .input('status', sql.NVarChar, part.status)
          .input('due', sql.DateTime2, combineWorkDateAndTime(part.due, part.dueTime))
          .input('dueDate', sql.Date, part.due)
          .input(
            'done',
            sql.DateTime2,
            part.status === 'COMPLETED' ? (part.doneAt ?? combineWorkDateAndTime(part.due, '16:00')) : null,
          )
          .query(
            `INSERT INTO dbo.TaskAssignees (TaskId, UserId, Status, DueUtc, DueWorkDate, CompletedUtc)
             VALUES (@t, @u, @status, @due, @dueDate, @done)`,
          );
      }
      // Same roll-up rule as the app (tasks.repository refreshRollup).
      await req()
        .input('t', sql.Int, taskId)
        .query(
          `WITH s AS (
           SELECT COUNT(*) AS Total,
                  SUM(CASE WHEN Status = N'COMPLETED' THEN 1 ELSE 0 END) AS Done,
                  SUM(CASE WHEN Status = N'IN_PROGRESS' THEN 1 ELSE 0 END) AS Started,
                  SUM(CASE WHEN Status = N'CARRIED_OVER' THEN 1 ELSE 0 END) AS Carried,
                  MAX(CompletedUtc) AS LastDone
             FROM dbo.TaskAssignees WHERE TaskId = @t)
         UPDATE t SET
           Status = CASE WHEN s.Done = s.Total THEN N'COMPLETED'
                         WHEN s.Started > 0 OR s.Done > 0 THEN N'IN_PROGRESS'
                         WHEN s.Carried > 0 THEN N'CARRIED_OVER' ELSE N'TODO' END,
           CompletedUtc = CASE WHEN s.Done = s.Total THEN s.LastDone ELSE NULL END
         FROM dbo.Tasks t CROSS JOIN s WHERE t.TaskId = @t`,
        );
      bump('tasks');
      return taskId;
    }

    // ---------- Attendance (past three weeks + today) ----------
    const employees = PEOPLE.filter((p) => p.role === 'EMPLOYEE' && (p.status ?? 'ACTIVE') === 'ACTIVE');
    const lateOn = (habit: Habit) =>
      habit === 'often-late' ? 0.3 : habit === 'usually-on-time' ? 0.08 : 0.02;

    async function addShift(
      p: Person,
      day: string,
      opts: {
        inAt: string;
        outAt: string | null;
        method?: 'GEOFENCE' | 'MANUAL';
        manualReason?: string;
        edit?: { reason: string };
        report?: string;
      },
    ): Promise<void> {
      const office = officeOf(p.office);
      const [shiftStart] = p.shift ?? [office.ShiftStart];
      const inUtc = combineWorkDateAndTime(day, opts.inAt);
      const outUtc = opts.outAt ? combineWorkDateAndTime(day, opts.outAt) : null;
      const isLate = opts.inAt > addMinutes(shiftStart!, office.LateGraceMinutes);
      const manual = opts.method === 'MANUAL';
      // A point a few metres from the office centre (well inside the geofence).
      const jitter = () => (rand() - 0.5) * 0.0006;
      const dist = Math.round(8 + rand() * 50);
      const r = await req()
        .input('u', sql.Int, id[p.key])
        .input('day', sql.Date, day)
        .input('in', sql.DateTime2, inUtc)
        .input('out', sql.DateTime2, outUtc)
        .input('inLat', sql.Decimal(9, 6), manual ? null : Number(office.Latitude) + jitter())
        .input('inLng', sql.Decimal(9, 6), manual ? null : Number(office.Longitude) + jitter())
        .input('inAcc', sql.Decimal(8, 2), manual ? null : Math.round(6 + rand() * 14))
        .input('inDist', sql.Decimal(10, 2), manual ? null : dist)
        .input('outLat', sql.Decimal(9, 6), manual || !outUtc ? null : Number(office.Latitude) + jitter())
        .input('outLng', sql.Decimal(9, 6), manual || !outUtc ? null : Number(office.Longitude) + jitter())
        .input('outAcc', sql.Decimal(8, 2), manual || !outUtc ? null : Math.round(6 + rand() * 14))
        .input('outDist', sql.Decimal(10, 2), manual || !outUtc ? null : Math.round(8 + rand() * 50))
        .input('method', sql.NVarChar, manual ? 'MANUAL' : 'GEOFENCE')
        .input('late', sql.Bit, isLate)
        .input('manualReason', sql.NVarChar, opts.manualReason ?? null)
        .input('createdBy', sql.Int, manual ? adminOf(p) : null)
        .input('office', sql.Int, office.OfficeId)
        .input('editedBy', sql.Int, opts.edit ? adminOf(p) : null)
        .input(
          'editedUtc',
          sql.DateTime2,
          opts.edit ? combineWorkDateAndTime(nextWorkDay(day), '09:30') : null,
        )
        .input('editReason', sql.NVarChar, opts.edit?.reason ?? null)
        .query(
          `INSERT INTO dbo.Attendance (UserId, WorkDate, ClockInUtc, ClockOutUtc, InLat, InLng, InAccuracy, InDistanceMeters,
             OutLat, OutLng, OutAccuracy, OutDistanceMeters, Method, IsLate, ManualReason, CreatedBy, OfficeId,
             EditedBy, EditedUtc, EditReason, CreatedUtc)
           OUTPUT INSERTED.AttendanceId
           VALUES (@u, @day, @in, @out, @inLat, @inLng, @inAcc, @inDist, @outLat, @outLng, @outAcc, @outDist,
             @method, @late, @manualReason, @createdBy, @office, @editedBy, @editedUtc, @editReason, @in)`,
        );
      bump('attendance days');
      if (outUtc && opts.report) {
        await req()
          .input('a', sql.Int, r.recordset[0].AttendanceId)
          .input('u', sql.Int, id[p.key])
          .input('s', sql.NVarChar, opts.report)
          .input('at', sql.DateTime2, new Date(outUtc.getTime() - 2 * 60000))
          .query(
            `INSERT INTO dbo.DailyReports (AttendanceId, UserId, Summary, SubmittedUtc) VALUES (@a, @u, @s, @at)`,
          );
        bump('daily reports');
      }
    }

    // Past days: each employee works, does 1–2 routine tasks and files a daily report.
    for (const [dayIndex, day] of pastDays.entries()) {
      for (const p of employees) {
        if (onLeave.has(`${p.key}:${day}`)) continue;
        const office = officeOf(p.office);
        const [start, end] = p.shift ?? [office.ShiftStart, office.ShiftEnd];
        const late = rand() < lateOn(p.habit!);
        const inAt = late
          ? addMinutes(start!, 14 + Math.floor(rand() * 30))
          : addMinutes(start!, -Math.floor(5 + rand() * 20));
        const outAt = addMinutes(end!, Math.floor(rand() * 35));

        const titles = [pick(ROUTINE[teamOf[p.key]!]!)];
        if (rand() < 0.5) titles.push(pick(ROUTINE[teamOf[p.key]!]!.filter((t) => t !== titles[0])));
        const done: string[] = [];
        for (const title of titles) {
          // About one in twelve past tasks was left unfinished (it shows in the reports).
          const finished = rand() > 0.08;
          await addTask({
            title,
            description:
              'Routine work for the day. Mark it done when finished and note anything unusual in your daily report.',
            priority: pick(['MEDIUM', 'MEDIUM', 'LOW', 'HIGH'] as const),
            by: adminOf(p),
            createdOn: day,
            parts: [
              {
                who: p.key,
                due: day,
                dueTime: '17:00',
                status: finished ? 'COMPLETED' : 'TODO',
                doneAt: combineWorkDateAndTime(day, addMinutes(end!, -60 - Math.floor(rand() * 180))),
              },
            ],
          });
          if (finished) done.push(title);
        }
        const report = `${done.length ? `Finished: ${done.join('; ')}.` : 'Worked on today’s tasks.'} ${pick(REPORT_EXTRAS)}`;

        // A few memorable cases an admin will want to see.
        if (p.key === 'ahmad' && dayIndex === pastDays.length - 4) {
          await addShift(p, day, {
            inAt: addMinutes(start!, -5),
            outAt: end!,
            method: 'MANUAL',
            manualReason: 'Phone battery died – clock-in recorded by admin',
            report,
          });
        } else if (p.key === 'mark' && dayIndex === pastDays.length - 6) {
          await addShift(p, day, {
            inAt,
            outAt: end!,
            edit: { reason: 'Forgot to clock out – confirmed with supervisor, set to 6 PM' },
            report,
          });
        } else {
          await addShift(p, day, { inAt, outAt, report });
        }
      }
    }

    // Today: who is in, who is late, who went home, who is away.
    const todayPlan: Record<string, { inAt: string; outAt?: string } | 'absent'> = {
      mark: { inAt: '08:52' },
      siti: { inAt: '08:21', outAt: '17:34' },
      weiling: { inAt: '09:24' }, // late
      ahmad: { inAt: '08:57' },
      priya: 'absent',
      divya: { inAt: '09:50', outAt: '18:03' },
      arun: { inAt: '09:46' },
      meena: { inAt: '10:22' }, // late
      vignesh: { inAt: '09:58' },
      lakshmi: { inAt: '09:41' },
    };
    for (const p of employees) {
      const plan = todayPlan[p.key];
      if (!plan || plan === 'absent' || onLeave.has(`${p.key}:${today}`)) continue;
      if (combineWorkDateAndTime(today, plan.inAt) > now) continue; // not yet
      const out = plan.outAt && combineWorkDateAndTime(today, plan.outAt) <= now ? plan.outAt : null;
      await addShift(p, today, {
        inAt: plan.inAt,
        outAt: out,
        report: out ? 'Finished my tasks for today. Everything is updated in the job tracker.' : undefined,
      });
    }

    // Today's and tomorrow's tasks, written to be self-explanatory.
    const sarah = id.sarah!;
    const karthik = id.karthik!;
    const taskIds: Record<string, number> = {};
    taskIds.gear = await addTask({
      title: 'Inspect landing gear – Aircraft 9V-SKA',
      description:
        'Full eddy current inspection of both main landing gear legs. Take photos of any marks and attach the signed checklist.',
      priority: 'HIGH',
      by: sarah,
      createdOn: today,
      team: 'Inspection Crew',
      parts: [
        { who: 'mark', due: today, dueTime: '17:00', status: 'IN_PROGRESS' },
        {
          who: 'ahmad',
          due: today,
          dueTime: '17:00',
          status: 'COMPLETED',
          doneAt: combineWorkDateAndTime(today, '14:10'),
        },
        { who: 'rajesh', due: today, dueTime: '17:00', status: 'TODO' },
      ],
    });
    taskIds.report = await addTask({
      title: 'Write inspection report for SIA job #1042',
      description:
        'Use the standard report template. Include photos from yesterday’s inspection and send it to Sarah for review.',
      priority: 'HIGH',
      by: sarah,
      createdOn: today,
      parts: [
        {
          who: 'siti',
          due: today,
          dueTime: '16:00',
          status: 'COMPLETED',
          doneAt: combineWorkDateAndTime(today, '15:20'),
        },
      ],
    });
    taskIds.calibrate = await addTask({
      title: 'Calibrate ultrasonic tester UT-04',
      description: 'Calibrate against the reference block and record the readings in the equipment log.',
      priority: 'MEDIUM',
      by: sarah,
      createdOn: today,
      parts: [{ who: 'mark', due: today, dueTime: '17:30', status: 'TODO' }],
    });
    taskIds.checklist = await addTask({
      title: 'Update safety checklist (revision C)',
      description:
        'Add the new hearing-protection rule for Hangar 2. Moved from yesterday because the hangar was closed.',
      priority: 'LOW',
      by: sarah,
      createdOn: yesterday,
      parts: [{ who: 'weiling', due: today, dueTime: '17:00', status: 'CARRIED_OVER' }],
    });
    taskIds.probes = await addTask({
      title: 'Order replacement probes for eddy current kit',
      description:
        'Two probes are worn. Get a quote from the usual supplier and send it to Sarah for approval.',
      priority: 'MEDIUM',
      by: sarah,
      createdOn: today,
      parts: [{ who: 'priya', due: today, dueTime: '17:00', status: 'TODO' }],
    });
    taskIds.monthly = await addTask({
      title: 'Prepare the monthly quality report',
      description: 'Summarise this month’s inspections, findings and re-work. Draft due tomorrow.',
      priority: 'MEDIUM',
      by: sarah,
      createdOn: today,
      team: 'Reports & Quality',
      parts: [
        { who: 'siti', due: tomorrow, dueTime: '17:00', status: 'TODO' },
        { who: 'weiling', due: tomorrow, dueTime: '17:00', status: 'TODO' },
        { who: 'priya', due: tomorrow, dueTime: '17:00', status: 'TODO' },
      ],
    });
    taskIds.foundry = await addTask({
      title: 'Weld inspection at Coimbatore Foundry',
      description:
        'Check the 12 new pipe welds on line B. Wear safety boots and a helmet on site. Share results with Karthik before 5 PM.',
      priority: 'HIGH',
      by: karthik,
      createdOn: today,
      team: 'Field Team',
      parts: [
        { who: 'arun', due: today, dueTime: '17:00', status: 'IN_PROGRESS' },
        { who: 'vignesh', due: today, dueTime: '17:00', status: 'IN_PROGRESS' },
      ],
    });
    taskIds.invoices = await addTask({
      title: 'Prepare invoices for November jobs',
      description: 'Create invoices for the 8 completed November jobs and send them to accounts.',
      priority: 'MEDIUM',
      by: karthik,
      createdOn: today,
      parts: [
        {
          who: 'divya',
          due: today,
          dueTime: '16:00',
          status: 'COMPLETED',
          doneAt: combineWorkDateAndTime(today, '15:45'),
        },
      ],
    });
    taskIds.certs = await addTask({
      title: 'File equipment certificates',
      description: 'Scan the new calibration certificates and file them in the shared folder.',
      priority: 'LOW',
      by: karthik,
      createdOn: today,
      parts: [{ who: 'meena', due: today, dueTime: '17:30', status: 'TODO' }],
    });
    taskIds.contacts = await addTask({
      title: 'Update the customer contact list',
      description: 'Add the three new clients from this month and remove companies we no longer work with.',
      priority: 'LOW',
      by: karthik,
      createdOn: today,
      parts: [{ who: 'lakshmi', due: today, dueTime: '17:30', status: 'IN_PROGRESS' }],
    });

    // ---------- Holidays ----------
    // Christmas and New Year for everyone; Pongal for the second office only (if there is one).
    const year = Number(today.slice(0, 4));
    const holidays: { date: string; name: string; officeId: number | null }[] = [
      { date: `${year}-12-25`, name: 'Christmas Day', officeId: null },
      { date: `${year + 1}-01-01`, name: 'New Year’s Day', officeId: null },
      ...(offices.length > 1
        ? [{ date: `${year + 1}-01-15`, name: 'Pongal', officeId: officeOf(1).OfficeId }]
        : []),
    ];
    for (const h of holidays) {
      await req()
        .input('d', sql.Date, h.date)
        .input('name', sql.NVarChar, h.name)
        .input('office', sql.Int, h.officeId)
        .input('by', sql.Int, superAdmin)
        .query(
          `IF NOT EXISTS (SELECT 1 FROM dbo.Holidays WHERE HolidayDate = @d AND (OfficeId = @office OR (OfficeId IS NULL AND @office IS NULL)))
             INSERT INTO dbo.Holidays (HolidayDate, Name, OfficeId, CreatedBy) VALUES (@d, @name, @office, @by)`,
        );
      bump('holidays');
    }

    // ---------- Notices ----------
    const notices = [
      {
        title: 'Welcome to LEADS Attendance',
        body: 'Clock in when you reach the office – the app checks you are inside the office area. Your tasks for the day are on the Tasks tab. Before you leave, write a short daily report and clock out.',
        category: 'GENERAL',
        pinned: true,
        daysAgo: 20,
      },
      {
        title: 'Hearing protection is now required in Hangar 2',
        body: 'From this week, ear defenders must be worn at all times inside Hangar 2. Spare pairs are at the hangar entrance.',
        category: 'SAFETY',
        pinned: false,
        daysAgo: 3,
      },
      {
        title: 'Year-end team lunch on Friday',
        body: 'Join us for lunch this Friday at 12:30 PM. Please tell Sarah or Karthik about any food preferences by Wednesday.',
        category: 'EVENTS',
        pinned: false,
        daysAgo: 1,
      },
      {
        title: 'Reminder: submit your daily report before clocking out',
        body: 'Your daily report helps us plan tomorrow’s work. One or two lines on what you finished and anything that is blocking you is enough.',
        category: 'GENERAL',
        pinned: false,
        daysAgo: 8,
      },
    ];
    const noticeIds: number[] = [];
    for (const n of notices) {
      const at = new Date(now.getTime() - n.daysAgo * 86400000 - 2 * 3600000);
      const r = await req()
        .input('title', sql.NVarChar, n.title)
        .input('body', sql.NVarChar, n.body)
        .input('cat', sql.NVarChar, n.category)
        .input('pin', sql.Bit, n.pinned)
        .input('by', sql.Int, superAdmin)
        .input('at', sql.DateTime2, at)
        .query(
          `INSERT INTO dbo.Announcements (Title, Body, Category, IsPinned, CreatedBy, CreatedUtc, UpdatedUtc)
           OUTPUT INSERTED.AnnouncementId VALUES (@title, @body, @cat, @pin, @by, @at, @at)`,
        );
      noticeIds.push(r.recordset[0].AnnouncementId);
      bump('notices');
    }

    // ---------- Notifications (the in-app inbox) ----------
    async function notify(
      userId: number,
      title: string,
      body: string,
      data: Record<string, string>,
      minutesAgo: number,
      read = false,
    ) {
      const at = new Date(now.getTime() - minutesAgo * 60000);
      await req()
        .input('u', sql.Int, userId)
        .input('title', sql.NVarChar, title)
        .input('body', sql.NVarChar, body)
        .input('type', sql.NVarChar, data.type)
        .input('data', sql.NVarChar, JSON.stringify(data))
        .input('at', sql.DateTime2, at)
        .input('read', sql.DateTime2, read ? new Date(at.getTime() + 10 * 60000) : null)
        .query(
          `INSERT INTO dbo.Notifications (UserId, Title, Body, Type, Data, CreatedUtc, ReadUtc)
           VALUES (@u, @title, @body, @type, @data, @at, @read)`,
        );
      bump('notifications');
    }
    const leaveReq = (who: string) => ({ type: 'LEAVE_REQUEST', leaveId: String(leaveId[who]) });
    const signup = (who: string) => ({ type: 'USER_PENDING', userId: String(id[who]) });
    const task = (key: string) => ({ type: 'TASK', taskId: String(taskIds[key]) });

    for (const admin of [superAdmin, sarah]) {
      await notify(
        admin,
        'New leave request',
        'Siti Nurhaliza asked for 3 days off: Sister’s wedding in Johor Bahru.',
        leaveReq('siti'),
        60 * 20,
      );
      await notify(
        admin,
        'New sign-up waiting for approval',
        'Daniel Ong created an account. Approve or reject it under People → Pending.',
        signup('daniel'),
        60 * 26,
      );
    }
    for (const admin of [superAdmin, karthik]) {
      await notify(
        admin,
        'New leave request',
        'Meena Lakshmi asked for 3 days off: Year-end trip to my hometown.',
        leaveReq('meena'),
        45,
      );
      await notify(
        admin,
        'New sign-up waiting for approval',
        'Sanjay Murugan created an account. Approve or reject it under People → Pending.',
        signup('sanjay'),
        60 * 22,
      );
    }
    await notify(
      sarah,
      'Task completed',
      'Siti Nurhaliza finished “Write inspection report for SIA job #1042”.',
      task('report'),
      60 * 4,
      true,
    );

    await notify(
      id.mark!,
      'New task assigned',
      'Inspect landing gear – Aircraft 9V-SKA (high priority, due 5:00 PM).',
      task('gear'),
      60 * 10,
      true,
    );
    await notify(
      id.mark!,
      'New task assigned',
      'Calibrate ultrasonic tester UT-04 (due 5:30 PM).',
      task('calibrate'),
      60 * 9,
    );
    await notify(
      id.ahmad!,
      'New task assigned',
      'Inspect landing gear – Aircraft 9V-SKA (high priority, due 5:00 PM).',
      task('gear'),
      60 * 10,
      true,
    );
    await notify(
      id.priya!,
      'New task assigned',
      'Order replacement probes for eddy current kit (due 5:00 PM).',
      task('probes'),
      60 * 9,
    );
    await notify(
      id.weiling!,
      'Task moved to today',
      'Update safety checklist (revision C) was carried over from yesterday.',
      task('checklist'),
      60 * 11,
    );
    await notify(
      id.weiling!,
      'Leave request not approved',
      'Your leave request was rejected: Quarter-end audit that day – please pick another date.',
      { type: 'LEAVE', leaveId: String(leaveId.weiling) },
      60 * 24 * 12,
      true,
    );
    await notify(
      id.arun!,
      'Leave approved',
      'Your leave “Christmas holiday with family” was approved by Karthik Raja.',
      { type: 'LEAVE', leaveId: String(leaveId.arun) },
      60 * 24 * 5,
    );
    await notify(
      id.arun!,
      'New task assigned',
      'Weld inspection at Coimbatore Foundry (high priority, team: Field Team).',
      task('foundry'),
      60 * 9,
    );
    await notify(
      id.vignesh!,
      'New task assigned',
      'Weld inspection at Coimbatore Foundry (high priority, team: Field Team).',
      task('foundry'),
      60 * 9,
    );
    await notify(
      id.rajesh!,
      'Leave approved',
      'Your leave “Medical appointment and rest” was approved by Sarah Lim.',
      { type: 'LEAVE', leaveId: String(leaveId.rajesh) },
      60 * 24 * 4,
      true,
    );
    for (const p of employees) {
      await notify(
        id[p.key]!,
        'New notice: Year-end team lunch on Friday',
        'Join us for lunch this Friday at 12:30 PM.',
        { type: 'ANNOUNCEMENT', announcementId: String(noticeIds[2]) },
        60 * 24 + 120,
      );
    }

    await tx.commit();
  } catch (error) {
    await tx.rollback();
    throw error;
  }

  console.log('Demo data added:');
  for (const [k, v] of Object.entries(counts)) console.log(`  ${v} ${k}`);
  console.log(`\nOffices used: ${offices.map((o) => `"${o.Name}"`).join(' and ')}`);
  console.log(`Demo accounts (all use the password ${DEMO_PASSWORD}):`);
  for (const p of PEOPLE) {
    const email = `${p.name.toLowerCase().replace(/[^a-z]+/g, '.')}@${DOMAIN}`;
    const status = p.status && p.status !== 'ACTIVE' ? ` (${p.status.toLowerCase()})` : '';
    console.log(
      `  ${p.role === 'ADMIN' ? 'Admin   ' : 'Employee'}  ${email.padEnd(34)} ${officeOf(p.office).Name}${status}`,
    );
  }
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => closePool());
