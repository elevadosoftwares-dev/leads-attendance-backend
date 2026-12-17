import { fromDateColumn } from '../../db/pool';
import { percent } from '../../utils/format';
import { addDaysToWorkDate, todayWorkDate } from '../../utils/time';
import { holidayCalendar, type HolidayCalendar } from '../holidays/holiday-calendar';
import { leaveDates, leaveDays } from '../leaves/leave-days';
import type { AuthUser } from '../auth/auth.types';
import { officeFilter, scopeOf } from '../offices/office-scope';
import { userRef, type UserRef } from '../users/users.mapper';
import * as repo from './reports.repository';

/*
 * Summary reports over a date range for the employees an admin manages (by home office). Working days are Monday
 * to Friday plus the Saturdays and Sundays the super admin made working days, less the holidays for the person's
 * office; days after today are not counted as absent. Approved
 * leave covers working days only, half a day for a half-day leave (the other half, if not worked, is absent).
 */

export interface ReportRange {
  from: string;
  to: string;
  officeId?: number;
}

interface PersonColumns {
  user: UserRef;
  office: { id: number; name: string };
}

export interface AttendanceReportRow extends PersonColumns {
  /** Days with an attendance record. */
  present: number;
  late: number;
  /** Records an admin entered by hand. */
  manual: number;
  /** Working days covered by approved leave (and not worked); 0.5 for a half day. */
  leave: number;
  /** Working days up to today with neither attendance nor approved leave (0.5 for the other half of a half day). */
  absent: number;
  /** Holidays for the person's office on weekdays up to today. */
  holidays: number;
  /** Worked minutes (time away not counted). */
  totalMinutes: number;
  /** Minutes away on breaks (step out / back in). */
  awayMinutes: number;
  /** Shifts closed for the person because they forgot to clock out. */
  missedClockOuts: number;
  /** Average over closed shifts. */
  avgMinutes: number;
  /** present / (present + absent), as a percentage. */
  attendanceRate: number;
}

export interface AttendanceReport {
  from: string;
  to: string;
  /** Working days in the range up to today (the most any one person had, as offices' holidays may differ). */
  workingDays: number;
  /** Weekday holidays in the range up to today for the offices reported on. */
  holidays: number;
  rows: AttendanceReportRow[];
  totals: Omit<AttendanceReportRow, 'user' | 'office'> & { employees: number };
}

export interface TaskReportRow extends PersonColumns {
  assigned: number;
  /** Done and approved. */
  completed: number;
  /** Done, waiting for approval. */
  awaitingApproval: number;
  inProgress: number;
  todo: number;
  carriedOver: number;
  overdue: number;
  completedOnTime: number;
  completionRate: number;
}

export interface TaskReport {
  from: string;
  to: string;
  rows: TaskReportRow[];
  totals: Omit<TaskReportRow, 'user' | 'office'> & { employees: number };
}

export interface LeaveReportRow extends PersonColumns {
  /** Calendar days of approved leave inside the range. */
  approvedDays: number;
  /** Leave days of approved leave inside the range: working days, 0.5 for a half day. */
  approvedWorkingDays: number;
  /** Approved leave days by leave type code. */
  byType: Record<string, number>;
  approved: number;
  pending: number;
  rejected: number;
  cancelled: number;
}

export interface LeaveReport {
  from: string;
  to: string;
  /** Every leave type code used in the range, in order; the keys of `byType`. */
  leaveTypes: { code: string; name: string }[];
  rows: LeaveReportRow[];
  totals: Omit<LeaveReportRow, 'user' | 'office'> & { employees: number };
}

/** Every date from `from` to `to`, both included. */
export function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDaysToWorkDate(d, 1)) out.push(d);
  return out;
}

/** Approved leave weight per date (1, or 0.5 for a half day) on the person's working days, clipped to the range. */
export function approvedLeaveWeights(
  leaves: repo.ReportLeaveRow[],
  userId: number,
  officeId: number,
  calendar: HolidayCalendar,
  range: { from: string; to: string },
): Map<string, number> {
  const out = new Map<string, number>();
  for (const l of leaves) {
    if (l.UserId !== userId || l.Status !== 'APPROVED') continue;
    const span = {
      fromDate: fromDateColumn(l.FromDate),
      toDate: fromDateColumn(l.ToDate),
      halfDay: l.HalfDay,
    };
    for (const d of leaveDates(span, officeId, calendar, range.from, range.to))
      out.set(d, span.halfDay ? 0.5 : 1);
  }
  return out;
}

const person = (p: repo.ReportPersonRow): PersonColumns => ({
  user: userRef(p.UserId, p.Name),
  office: { id: p.OfficeId, name: p.OfficeName },
});

async function scopedOffices(actor: AuthUser, officeId?: number) {
  return officeFilter(await scopeOf(actor), officeId);
}

function sum<T>(rows: T[], key: keyof T): number {
  return rows.reduce((total, r) => total + (r[key] as unknown as number), 0);
}

export async function attendanceReport(actor: AuthUser, range: ReportRange): Promise<AttendanceReport> {
  const officeIds = await scopedOffices(actor, range.officeId);
  const [people, attendance, leaves, calendar] = await Promise.all([
    repo.listEmployees(officeIds),
    repo.listAttendanceInRange(range.from, range.to, officeIds),
    repo.listLeavesInRange(range.from, range.to, officeIds),
    holidayCalendar(range.from, range.to),
  ]);
  const today = todayWorkDate();
  const pastDays = datesBetween(range.from, range.to < today ? range.to : today);

  let workingDays = 0;
  let workedOnWorkDaysTotal = 0;
  const rows = people.map((p): AttendanceReportRow => {
    // Days that would be worked if not for a holiday (weekdays and working weekends).
    const scheduled = pastDays.filter((d) => !calendar.isWeekendOff(d, p.OfficeId));
    const workDays = scheduled.filter((d) => calendar.isWorkingDay(d, p.OfficeId));
    workingDays = Math.max(workingDays, workDays.length);
    const mine = attendance.filter((a) => a.UserId === p.UserId);
    const worked = new Set(mine.map((a) => fromDateColumn(a.WorkDate)));
    const leaveWeight = approvedLeaveWeights(leaves, p.UserId, p.OfficeId, calendar, range);
    let leave = 0;
    for (const [d, w] of leaveWeight) if (!worked.has(d)) leave += w;
    let absent = 0;
    for (const d of workDays) if (!worked.has(d)) absent += 1 - (leaveWeight.get(d) ?? 0);
    const closed = mine.filter((a) => a.Minutes !== null);
    const totalMinutes = closed.reduce((t, a) => t + (a.Minutes ?? 0), 0);
    const workedOnWorkDays = workDays.filter((d) => worked.has(d)).length;
    workedOnWorkDaysTotal += workedOnWorkDays;
    return {
      ...person(p),
      present: mine.length,
      late: mine.filter((a) => a.IsLate).length,
      manual: mine.filter((a) => a.Method === 'MANUAL').length,
      leave,
      absent,
      holidays: scheduled.length - workDays.length,
      totalMinutes,
      awayMinutes: mine.reduce((t, a) => t + (a.BreakMinutes ?? 0), 0),
      missedClockOuts: mine.filter((a) => a.MissedClockOut).length,
      avgMinutes: closed.length === 0 ? 0 : Math.round(totalMinutes / closed.length),
      attendanceRate: percent(workedOnWorkDays, workedOnWorkDays + absent),
    };
  });

  const inScope = new Set(people.map((p) => p.UserId));
  const closedShifts = attendance.filter((a) => a.Minutes !== null && inScope.has(a.UserId));
  const totalMinutes = sum(rows, 'totalMinutes');
  const totalAbsent = sum(rows, 'absent');
  const scopeOffices = officeIds ?? null;
  const scheduledDays = pastDays.filter((d) => !calendar.isWeekendOffForAll(d, scopeOffices));
  const holidays = scheduledDays.filter((d) => calendar.holidaysOn(d, scopeOffices).length > 0).length;
  return {
    from: range.from,
    to: range.to,
    workingDays: people.length === 0 ? scheduledDays.length - holidays : workingDays,
    holidays,
    rows,
    totals: {
      employees: rows.length,
      present: sum(rows, 'present'),
      late: sum(rows, 'late'),
      manual: sum(rows, 'manual'),
      leave: sum(rows, 'leave'),
      absent: totalAbsent,
      holidays,
      totalMinutes,
      awayMinutes: sum(rows, 'awayMinutes'),
      missedClockOuts: sum(rows, 'missedClockOuts'),
      avgMinutes: closedShifts.length === 0 ? 0 : Math.round(totalMinutes / closedShifts.length),
      attendanceRate: percent(workedOnWorkDaysTotal, workedOnWorkDaysTotal + totalAbsent),
    },
  };
}

export async function taskReport(actor: AuthUser, range: ReportRange): Promise<TaskReport> {
  const officeIds = await scopedOffices(actor, range.officeId);
  const [people, counts] = await Promise.all([
    repo.listEmployees(officeIds),
    repo.taskCountsInRange(range.from, range.to, officeIds),
  ]);
  const byUser = new Map(counts.map((c) => [c.UserId, c]));
  const rows = people.map((p): TaskReportRow => {
    const c = byUser.get(p.UserId);
    const assigned = c?.Assigned ?? 0;
    const completed = c?.Completed ?? 0;
    return {
      ...person(p),
      assigned,
      completed,
      awaitingApproval: c?.AwaitingApproval ?? 0,
      inProgress: c?.InProgress ?? 0,
      todo: c?.Todo ?? 0,
      carriedOver: c?.CarriedOver ?? 0,
      overdue: c?.Overdue ?? 0,
      completedOnTime: c?.CompletedOnTime ?? 0,
      completionRate: percent(completed, assigned),
    };
  });
  const assigned = sum(rows, 'assigned');
  const completed = sum(rows, 'completed');
  return {
    from: range.from,
    to: range.to,
    rows,
    totals: {
      employees: rows.length,
      assigned,
      completed,
      awaitingApproval: sum(rows, 'awaitingApproval'),
      inProgress: sum(rows, 'inProgress'),
      todo: sum(rows, 'todo'),
      carriedOver: sum(rows, 'carriedOver'),
      overdue: sum(rows, 'overdue'),
      completedOnTime: sum(rows, 'completedOnTime'),
      completionRate: percent(completed, assigned),
    },
  };
}

export async function leaveReport(actor: AuthUser, range: ReportRange): Promise<LeaveReport> {
  const officeIds = await scopedOffices(actor, range.officeId);
  const [people, leaves, calendar] = await Promise.all([
    repo.listEmployees(officeIds),
    repo.listLeavesInRange(range.from, range.to, officeIds),
    holidayCalendar(range.from, range.to),
  ]);
  const types = new Map<string, string>();
  for (const l of leaves) types.set(l.LeaveTypeCode, l.LeaveTypeName);
  const leaveTypes = [...types].map(([code, name]) => ({ code, name }));
  const rows = people.map((p): LeaveReportRow => {
    const mine = leaves.filter((l) => l.UserId === p.UserId);
    const approvedDates = new Set<string>();
    const byType: Record<string, number> = Object.fromEntries(leaveTypes.map((t) => [t.code, 0]));
    let approvedWorkingDays = 0;
    for (const l of mine.filter((x) => x.Status === 'APPROVED')) {
      const from = fromDateColumn(l.FromDate);
      const to = fromDateColumn(l.ToDate);
      for (const d of datesBetween(from < range.from ? range.from : from, to > range.to ? range.to : to)) {
        approvedDates.add(d);
      }
      const days = leaveDays(
        { fromDate: from, toDate: to, halfDay: l.HalfDay },
        p.OfficeId,
        calendar,
        range.from,
        range.to,
      );
      approvedWorkingDays += days;
      byType[l.LeaveTypeCode] = (byType[l.LeaveTypeCode] ?? 0) + days;
    }
    const count = (status: repo.ReportLeaveRow['Status']) => mine.filter((l) => l.Status === status).length;
    return {
      ...person(p),
      approvedDays: approvedDates.size,
      approvedWorkingDays,
      byType,
      approved: count('APPROVED'),
      pending: count('PENDING'),
      rejected: count('REJECTED'),
      cancelled: count('CANCELLED'),
    };
  });
  const byType: Record<string, number> = {};
  for (const t of leaveTypes) byType[t.code] = rows.reduce((n, r) => n + (r.byType[t.code] ?? 0), 0);
  return {
    from: range.from,
    to: range.to,
    leaveTypes,
    rows,
    totals: {
      employees: rows.length,
      approvedDays: sum(rows, 'approvedDays'),
      approvedWorkingDays: sum(rows, 'approvedWorkingDays'),
      byType,
      approved: sum(rows, 'approved'),
      pending: sum(rows, 'pending'),
      rejected: sum(rows, 'rejected'),
      cancelled: sum(rows, 'cancelled'),
    },
  };
}

export function csvField(value: string | number): string {
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text) && typeof value === 'string') text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(header: string[], rows: (string | number)[][]): string {
  return [header, ...rows].map((r) => r.map(csvField).join(',')).join('\r\n') + '\r\n';
}

const hours = (minutes: number) => (minutes / 60).toFixed(2);

export function attendanceCsv(report: AttendanceReport): string {
  return toCsv(
    [
      'Employee',
      'Office',
      'Present days',
      'Late days',
      'Missed clock-outs',
      'Manual records',
      'Leave days',
      'Absent days',
      'Holidays',
      'Total hours',
      'Time away (hours)',
      'Average hours',
      'Attendance %',
    ],
    report.rows.map((r) => [
      r.user.name,
      r.office.name,
      r.present,
      r.late,
      r.missedClockOuts,
      r.manual,
      r.leave,
      r.absent,
      r.holidays,
      hours(r.totalMinutes),
      hours(r.awayMinutes),
      hours(r.avgMinutes),
      r.attendanceRate,
    ]),
  );
}

export function taskCsv(report: TaskReport): string {
  return toCsv(
    [
      'Employee',
      'Office',
      'Assigned',
      'Completed (approved)',
      'Awaiting approval',
      'Completed on time',
      'In progress',
      'To do',
      'Carried over',
      'Overdue',
      'Completion %',
    ],
    report.rows.map((r) => [
      r.user.name,
      r.office.name,
      r.assigned,
      r.completed,
      r.awaitingApproval,
      r.completedOnTime,
      r.inProgress,
      r.todo,
      r.carriedOver,
      r.overdue,
      r.completionRate,
    ]),
  );
}

export function leaveCsv(report: LeaveReport): string {
  return toCsv(
    [
      'Employee',
      'Office',
      'Approved days',
      'Leave days used',
      ...report.leaveTypes.map((t) => `${t.name} (${t.code})`),
      'Approved',
      'Pending',
      'Rejected',
      'Cancelled',
    ],
    report.rows.map((r) => [
      r.user.name,
      r.office.name,
      r.approvedDays,
      r.approvedWorkingDays,
      ...report.leaveTypes.map((t) => r.byType[t.code] ?? 0),
      r.approved,
      r.pending,
      r.rejected,
      r.cancelled,
    ]),
  );
}
