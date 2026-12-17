import { shiftTimezone } from '../attendance/attendance.mapper';
import { fromDateColumn } from '../../db/pool';
import { dayOfWeek, isoUtc, isWeekend, toLocalTime, todayWorkDate, toWorkDate } from '../../utils/time';
import type { AuthUser } from '../auth/auth.types';
import { holidayCalendar } from '../holidays/holiday-calendar';
import { leaveDates } from '../leaves/leave-days';
import { officeFilter, scopeOf } from '../offices/office-scope';
import { userRef, type UserRef } from '../users/users.mapper';
import * as repo from './reports.repository';
import { approvedLeaveWeights, datesBetween, toCsv, type ReportRange } from './reports.service';

/*
 * Day-by-day reports: one entry per date in the range, listing every employee (attendance) or each piece of work
 * (tasks, leave) that falls on it. The attendance register is the same attendance as a people-by-dates grid.
 */

interface PersonColumns {
  user: UserRef;
  office: { id: number; name: string };
}

/**
 * What a person's day was. Worked days are PRESENT or LATE (even on a weekend, a holiday or during leave); otherwise
 * a weekend is WEEKEND, a holiday for their office is HOLIDAY, approved leave is ON_LEAVE (HALF_DAY_LEAVE for a half
 * day), a day after today is UPCOMING and any other day is ABSENT.
 */
export type DayStatus =
  'PRESENT' | 'LATE' | 'ON_LEAVE' | 'HALF_DAY_LEAVE' | 'HOLIDAY' | 'ABSENT' | 'WEEKEND' | 'UPCOMING';

export interface ReportDay<Row, Totals> {
  date: string;
  /** Saturday or Sunday. */
  /** A Saturday or Sunday off for every office reported on. */
  weekend: boolean;
  /** A Saturday or Sunday made a working day (for at least one office reported on). */
  workingWeekend: boolean;
  /** Holidays on the date for the offices reported on (null office: every office). */
  holidays: { name: string; officeId: number | null }[];
  rows: Row[];
  totals: Totals;
}

export interface AttendanceDayRow extends PersonColumns {
  status: DayStatus;
  /** Local `HH:mm` (company timezone); null when not worked. */
  clockIn: string | null;
  /** Null when not worked or still clocked in. */
  clockOut: string | null;
  /** Worked minutes (time away not counted); null when not worked or still clocked in. */
  minutes: number | null;
  /** Minutes away on breaks (step out / back in); null when not worked. */
  awayMinutes: number | null;
  /** The person forgot to clock out; the shift was closed at their shift end (or the time later approved). */
  missedClockOut: boolean;
  method: 'GEOFENCE' | 'MANUAL' | null;
  /** The office clocked in at. */
  site: string | null;
  /** The admin's reason for a manual or corrected record. */
  note: string | null;
  /** Approved leave on the date (its type code, and AM/PM for a half day), whether or not they worked. */
  leave: { type: string; halfDay: 'AM' | 'PM' | null } | null;
  /** The holiday for their office on the date. */
  holiday: string | null;
}

export interface AttendanceDayTotals {
  employees: number;
  /** Worked, late included. */
  present: number;
  late: number;
  /** On leave and not working (half days included). */
  onLeave: number;
  /** Off for a holiday. */
  holiday: number;
  absent: number;
}

export interface DailyAttendanceReport {
  from: string;
  to: string;
  view: 'daily';
  days: ReportDay<AttendanceDayRow, AttendanceDayTotals>[];
}

export interface RegisterRow extends PersonColumns {
  /** One status per date in `dates`. */
  days: DayStatus[];
  /** Days: a half-day leave counts half leave and half absent. */
  totals: { present: number; late: number; onLeave: number; holiday: number; absent: number };
}

export interface AttendanceRegister {
  from: string;
  to: string;
  view: 'register';
  dates: string[];
  rows: RegisterRow[];
}

export interface TaskDayRow extends PersonColumns {
  task: { id: number; title: string; priority: 'LOW' | 'MEDIUM' | 'HIGH' };
  status: 'TODO' | 'IN_PROGRESS' | 'COMPLETED' | 'CARRIED_OVER';
  /** For a completed part: PENDING (waiting for approval) or APPROVED. */
  review: 'PENDING' | 'APPROVED' | null;
  /** Local `HH:mm` it is due. */
  due: string;
  completedAt: string | null;
  /** Null until completed. */
  onTime: boolean | null;
  /** Not completed and past due. */
  overdue: boolean;
}

export interface TaskDayTotals {
  assigned: number;
  /** Done and approved. */
  completed: number;
  /** Done, waiting for approval. */
  awaitingApproval: number;
  /** Not completed yet (overdue included). */
  open: number;
  overdue: number;
}

export interface DailyTaskReport {
  from: string;
  to: string;
  view: 'daily';
  days: ReportDay<TaskDayRow, TaskDayTotals>[];
}

export interface LeaveDayRow extends PersonColumns {
  leaveId: number;
  status: 'APPROVED' | 'PENDING';
  leaveType: { code: string; name: string };
  halfDay: 'AM' | 'PM' | null;
  from: string;
  to: string;
  reason: string;
}

export interface DailyLeaveReport {
  from: string;
  to: string;
  view: 'daily';
  days: ReportDay<LeaveDayRow, { approved: number; pending: number }>[];
}

const person = (p: repo.ReportPersonRow): PersonColumns => ({
  user: userRef(p.UserId, p.Name),
  office: { id: p.OfficeId, name: p.OfficeName },
});

async function scopedOffices(actor: AuthUser, officeId?: number) {
  return officeFilter(await scopeOf(actor), officeId);
}

function statusOf(
  date: string,
  today: string,
  record: repo.ReportAttendanceDetailRow | undefined,
  leaveWeight: number | undefined,
  holiday: string | null,
  weekendOff: boolean,
): DayStatus {
  if (record) return record.IsLate ? 'LATE' : 'PRESENT';
  if (weekendOff) return 'WEEKEND';
  if (holiday) return 'HOLIDAY';
  if (leaveWeight !== undefined) return leaveWeight < 1 ? 'HALF_DAY_LEAVE' : 'ON_LEAVE';
  return date > today ? 'UPCOMING' : 'ABSENT';
}

/** People counts for one date. */
function countPeople(statuses: DayStatus[]): Omit<AttendanceDayTotals, 'employees'> {
  const n = (...match: DayStatus[]) => statuses.filter((s) => match.includes(s)).length;
  return {
    present: n('PRESENT', 'LATE'),
    late: n('LATE'),
    onLeave: n('ON_LEAVE', 'HALF_DAY_LEAVE'),
    holiday: n('HOLIDAY'),
    absent: n('ABSENT'),
  };
}

/** Day counts for one person: a half-day leave is half leave, half absent. */
function countDays(statuses: DayStatus[]): RegisterRow['totals'] {
  const n = (s: DayStatus) => statuses.filter((x) => x === s).length;
  const half = n('HALF_DAY_LEAVE') / 2;
  return {
    present: n('PRESENT') + n('LATE'),
    late: n('LATE'),
    onLeave: n('ON_LEAVE') + half,
    holiday: n('HOLIDAY'),
    absent: n('ABSENT') + half,
  };
}

/** Everyone's attendance in the range: `cell(person, date)` gives a person's record, leave, holiday and status. */
async function attendanceGrid(actor: AuthUser, range: ReportRange) {
  const officeIds = await scopedOffices(actor, range.officeId);
  const [people, attendance, leaves, calendar] = await Promise.all([
    repo.listEmployees(officeIds),
    repo.listAttendanceDetailInRange(range.from, range.to, officeIds),
    repo.listLeavesInRange(range.from, range.to, officeIds),
    holidayCalendar(range.from, range.to),
  ]);
  const today = todayWorkDate();
  const dates = datesBetween(range.from, range.to);
  const records = new Map(attendance.map((a) => [`${a.UserId}|${fromDateColumn(a.WorkDate)}`, a]));
  const weights = new Map(
    people.map((p) => [p.UserId, approvedLeaveWeights(leaves, p.UserId, p.OfficeId, calendar, range)]),
  );
  // The approved leave (type and half day) on each person's leave dates.
  const leaveOn = new Map<string, { type: string; halfDay: 'AM' | 'PM' | null }>();
  const officeOf = new Map(people.map((p) => [p.UserId, p.OfficeId]));
  for (const l of leaves) {
    const officeId = officeOf.get(l.UserId);
    if (l.Status !== 'APPROVED' || officeId === undefined) continue;
    const span = {
      fromDate: fromDateColumn(l.FromDate),
      toDate: fromDateColumn(l.ToDate),
      halfDay: l.HalfDay,
    };
    for (const d of leaveDates(span, officeId, calendar, range.from, range.to)) {
      leaveOn.set(`${l.UserId}|${d}`, { type: l.LeaveTypeCode, halfDay: l.HalfDay });
    }
  }
  const cell = (p: repo.ReportPersonRow, date: string) => {
    const record = records.get(`${p.UserId}|${date}`);
    const holiday = calendar.nameOn(date, p.OfficeId);
    return {
      record,
      holiday,
      leave: leaveOn.get(`${p.UserId}|${date}`) ?? null,
      status: statusOf(
        date,
        today,
        record,
        weights.get(p.UserId)?.get(date),
        holiday,
        calendar.isWeekendOff(date, p.OfficeId),
      ),
    };
  };
  return { people, dates, cell, calendar, officeIds };
}

export async function dailyAttendanceReport(
  actor: AuthUser,
  range: ReportRange,
): Promise<DailyAttendanceReport> {
  const { people, dates, cell, calendar, officeIds } = await attendanceGrid(actor, range);
  return {
    from: range.from,
    to: range.to,
    view: 'daily',
    days: dates.map((date) => {
      const rows = people.map((p): AttendanceDayRow => {
        const { record: r, status, leave, holiday } = cell(p, date);
        return {
          ...person(p),
          status,
          clockIn: r ? toLocalTime(r.ClockInUtc, shiftTimezone(r)) : null,
          clockOut: r?.ClockOutUtc ? toLocalTime(r.ClockOutUtc, shiftTimezone(r)) : null,
          minutes: r?.Minutes ?? null,
          awayMinutes: r ? (r.BreakMinutes ?? 0) : null,
          missedClockOut: Boolean(r?.MissedClockOut),
          method: r?.Method ?? null,
          site: r?.SiteName ?? null,
          note: r ? (r.EditReason ?? r.ManualReason) : null,
          leave,
          holiday,
        };
      });
      return {
        date,
        weekend: calendar.isWeekendOffForAll(date, officeIds),
        workingWeekend: isWeekend(date) && !calendar.isWeekendOffForAll(date, officeIds),
        holidays: calendar.holidaysOn(date, officeIds),
        rows,
        totals: { employees: rows.length, ...countPeople(rows.map((r) => r.status)) },
      };
    }),
  };
}

export async function attendanceRegister(actor: AuthUser, range: ReportRange): Promise<AttendanceRegister> {
  const { people, dates, cell } = await attendanceGrid(actor, range);
  return {
    from: range.from,
    to: range.to,
    view: 'register',
    dates,
    rows: people.map((p) => {
      const days = dates.map((d) => cell(p, d).status);
      return { ...person(p), days, totals: countDays(days) };
    }),
  };
}

export async function dailyTaskReport(actor: AuthUser, range: ReportRange): Promise<DailyTaskReport> {
  const officeIds = await scopedOffices(actor, range.officeId);
  const [people, assignments, calendar] = await Promise.all([
    repo.listEmployees(officeIds),
    repo.listAssignmentsInRange(range.from, range.to, officeIds),
    holidayCalendar(range.from, range.to),
  ]);
  const byId = new Map(people.map((p) => [p.UserId, p]));
  const now = Date.now();
  const byDate = new Map<string, TaskDayRow[]>();
  for (const a of assignments) {
    const p = byId.get(a.UserId);
    if (!p) continue;
    const date = fromDateColumn(a.DueWorkDate);
    const done = a.Status === 'COMPLETED';
    const row: TaskDayRow = {
      ...person(p),
      task: { id: a.TaskId, title: a.Title, priority: a.Priority },
      status: a.Status,
      review: done ? (a.ReviewStatus ?? 'APPROVED') : null,
      due: toLocalTime(a.DueUtc),
      completedAt: isoUtc(a.CompletedUtc),
      onTime: done && a.CompletedUtc ? a.CompletedUtc.getTime() <= a.DueUtc.getTime() : null,
      overdue: !done && a.DueUtc.getTime() < now,
    };
    byDate.set(date, [...(byDate.get(date) ?? []), row]);
  }
  return {
    from: range.from,
    to: range.to,
    view: 'daily',
    days: datesBetween(range.from, range.to).map((date) => {
      const rows = byDate.get(date) ?? [];
      const done = rows.filter((r) => r.status === 'COMPLETED');
      const awaitingApproval = done.filter((r) => r.review === 'PENDING').length;
      const completed = done.length - awaitingApproval;
      return {
        date,
        weekend: calendar.isWeekendOffForAll(date, officeIds),
        workingWeekend: isWeekend(date) && !calendar.isWeekendOffForAll(date, officeIds),
        holidays: calendar.holidaysOn(date, officeIds),
        rows,
        totals: {
          assigned: rows.length,
          completed,
          awaitingApproval,
          open: rows.length - done.length,
          overdue: rows.filter((r) => r.overdue).length,
        },
      };
    }),
  };
}

export async function dailyLeaveReport(actor: AuthUser, range: ReportRange): Promise<DailyLeaveReport> {
  const officeIds = await scopedOffices(actor, range.officeId);
  const [people, leaves, calendar] = await Promise.all([
    repo.listEmployees(officeIds),
    repo.listLeavesInRange(range.from, range.to, officeIds),
    holidayCalendar(range.from, range.to),
  ]);
  const byId = new Map(people.map((p) => [p.UserId, p]));
  const byDate = new Map<string, LeaveDayRow[]>();
  for (const l of leaves) {
    const p = byId.get(l.UserId);
    if (!p || (l.Status !== 'APPROVED' && l.Status !== 'PENDING')) continue;
    const from = fromDateColumn(l.FromDate);
    const to = fromDateColumn(l.ToDate);
    const row: LeaveDayRow = {
      ...person(p),
      leaveId: l.LeaveId,
      status: l.Status,
      leaveType: { code: l.LeaveTypeCode, name: l.LeaveTypeName },
      halfDay: l.HalfDay,
      from,
      to,
      reason: l.Reason,
    };
    // Only the dates the leave uses: weekends and the office's holidays are off anyway.
    const span = { fromDate: from, toDate: to, halfDay: l.HalfDay };
    for (const d of leaveDates(span, p.OfficeId, calendar, range.from, range.to)) {
      byDate.set(d, [...(byDate.get(d) ?? []), row]);
    }
  }
  const order = new Map(people.map((p, i) => [p.UserId, i]));
  return {
    from: range.from,
    to: range.to,
    view: 'daily',
    days: datesBetween(range.from, range.to).map((date) => {
      const rows = (byDate.get(date) ?? []).sort(
        (a, b) => (order.get(a.user.id) ?? 0) - (order.get(b.user.id) ?? 0) || a.leaveId - b.leaveId,
      );
      return {
        date,
        weekend: calendar.isWeekendOffForAll(date, officeIds),
        workingWeekend: isWeekend(date) && !calendar.isWeekendOffForAll(date, officeIds),
        holidays: calendar.holidaysOn(date, officeIds),
        rows,
        totals: {
          approved: rows.filter((r) => r.status === 'APPROVED').length,
          pending: rows.filter((r) => r.status === 'PENDING').length,
        },
      };
    }),
  };
}

// ---------- CSV ----------

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const weekday = (date: string) => WEEKDAYS[dayOfWeek(date)] ?? '';

/** `Mon 01 Dec`: a register column heading that spreadsheets keep as text. */
export const shortDate = (date: string) =>
  `${weekday(date)} ${date.slice(8, 10)} ${MONTHS[Number(date.slice(5, 7)) - 1] ?? ''}`;

export const STATUS_LABEL: Record<DayStatus, string> = {
  PRESENT: 'Present',
  LATE: 'Late',
  ON_LEAVE: 'On leave',
  HALF_DAY_LEAVE: 'Half-day leave',
  HOLIDAY: 'Holiday',
  ABSENT: 'Absent',
  WEEKEND: 'Weekend',
  UPCOMING: 'Upcoming',
};

/** Register cell codes, as on a paper attendance register. */
export const STATUS_CODE: Record<DayStatus, string> = {
  PRESENT: 'P',
  LATE: 'L',
  ON_LEAVE: 'LV',
  HALF_DAY_LEAVE: 'HL',
  HOLIDAY: 'H',
  ABSENT: 'A',
  WEEKEND: 'W',
  UPCOMING: '',
};

const TASK_STATUS: Record<TaskDayRow['status'], string> = {
  TODO: 'To do',
  IN_PROGRESS: 'In progress',
  COMPLETED: 'Completed',
  CARRIED_OVER: 'Carried over',
};

const localDateTime = (utc: Date) => `${toWorkDate(utc)} ${toLocalTime(utc)}`;
const hours = (minutes: number | null) => (minutes === null ? '' : (minutes / 60).toFixed(2));
const title = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();
const leaveLabel = (l: AttendanceDayRow['leave']) =>
  l ? `${l.type}${l.halfDay ? ` (${l.halfDay} half)` : ''}` : '';

/** One row per employee per date. Weekend and upcoming days are left out unless the person worked. */
export function dailyAttendanceCsv(report: DailyAttendanceReport): string {
  const rows = report.days.flatMap((day) =>
    day.rows
      .filter((r) => r.status !== 'WEEKEND' && r.status !== 'UPCOMING')
      .map((r) => [
        day.date,
        weekday(day.date),
        r.user.name,
        r.office.name,
        STATUS_LABEL[r.status],
        r.clockIn ?? '',
        r.clockOut ?? '',
        r.missedClockOut ? 'Yes' : '',
        hours(r.minutes),
        r.awayMinutes ? hours(r.awayMinutes) : '',
        r.method ? title(r.method === 'GEOFENCE' ? 'APP' : r.method) : '',
        r.site ?? '',
        leaveLabel(r.leave),
        r.holiday ?? '',
        r.note ?? '',
      ]),
  );
  return toCsv(
    [
      'Date',
      'Day',
      'Employee',
      'Office',
      'Status',
      'Clock in',
      'Clock out',
      'Missed clock-out',
      'Hours',
      'Time away (hours)',
      'Method',
      'Clocked in at',
      'Leave',
      'Holiday',
      'Note',
    ],
    rows,
  );
}

/** People down the side, dates across the top, a code in each cell, totals at the end and a key below. */
export function registerCsv(report: AttendanceRegister): string {
  const header = [
    'Employee',
    'Office',
    ...report.dates.map(shortDate),
    'Present',
    'Late',
    'On leave',
    'Holidays',
    'Absent',
  ];
  const rows: (string | number)[][] = report.rows.map((r) => [
    r.user.name,
    r.office.name,
    ...r.days.map((s) => STATUS_CODE[s]),
    r.totals.present,
    r.totals.late,
    r.totals.onLeave,
    r.totals.holiday,
    r.totals.absent,
  ]);
  rows.push([]);
  rows.push([
    'Key: P = Present, L = Late (present), LV = On leave, HL = Half-day leave, H = Holiday, A = Absent, W = Weekend',
  ]);
  return toCsv(header, rows);
}

export function dailyTaskCsv(report: DailyTaskReport): string {
  const rows = report.days.flatMap((day) =>
    day.rows.map((r) => [
      day.date,
      weekday(day.date),
      r.user.name,
      r.office.name,
      r.task.title,
      title(r.task.priority),
      TASK_STATUS[r.status],
      r.review === 'PENDING' ? 'Awaiting approval' : r.review === 'APPROVED' ? 'Approved' : '',
      r.due,
      r.completedAt ? localDateTime(new Date(r.completedAt)) : '',
      r.onTime === null ? '' : r.onTime ? 'Yes' : 'No',
      r.overdue ? 'Yes' : 'No',
    ]),
  );
  return toCsv(
    [
      'Due date',
      'Day',
      'Employee',
      'Office',
      'Task',
      'Priority',
      'Status',
      'Approval',
      'Due time',
      'Completed at',
      'On time',
      'Overdue',
    ],
    rows,
  );
}

export function dailyLeaveCsv(report: DailyLeaveReport): string {
  const rows = report.days.flatMap((day) =>
    day.rows.map((r) => [
      day.date,
      weekday(day.date),
      r.user.name,
      r.office.name,
      r.leaveType.name,
      r.halfDay ?? '',
      title(r.status),
      r.from,
      r.to,
      r.reason,
    ]),
  );
  return toCsv(
    [
      'Date',
      'Day',
      'Employee',
      'Office',
      'Leave type',
      'Half day',
      'Status',
      'Leave from',
      'Leave to',
      'Reason',
    ],
    rows,
  );
}
