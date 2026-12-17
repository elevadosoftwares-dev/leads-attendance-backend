import { fromDateColumn, fromTimeColumn, isUniqueViolation, withTransaction } from '../../db/pool';
import { pushService } from '../../services/push.service';
import { realtime } from '../../services/realtime.service';
import { AppError } from '../../utils/AppError';
import { percent } from '../../utils/format';
import {
  addDaysToWorkDate,
  companyTimezone,
  computeIsLate,
  isoUtc,
  toLocalTime,
  toWorkDate,
  todayWorkDate,
} from '../../utils/time';
import type { AuthUser } from '../auth/auth.types';
import { shiftTimezone, toAttendanceDto, type AttendanceDto } from '../attendance/attendance.mapper';
import * as attendanceRepo from '../attendance/attendance.repository';
import type { AttendanceRow, DeviceCheck } from '../attendance/attendance.repository';
import { listBreaks } from '../attendance/breaks.repository';
import { getHistory } from '../attendance/attendance.service';
import { ALL_OFFICES, assertUserInScope, officeFilter, scopeOf } from '../offices/office-scope';
import { findOffice, findOfficeForUser } from '../offices/offices.repository';
import { taskCountsOnDate } from '../tasks/tasks.repository';
import { userRef, type UserRef } from '../users/users.mapper';
import { findUserById } from '../users/users.repository';
import * as repo from './admin.repository';
import type { CorrectAttendanceInput, ManualAttendanceInput } from './admin.schemas';

export type LiveStatus = 'IN_OFFICE' | 'LATE' | 'ON_LEAVE' | 'HOLIDAY' | 'WEEKEND' | 'ABSENT' | 'CLOCKED_OUT';

export interface OfficeRef {
  id: number;
  name: string;
}

export interface LiveAttendanceRow {
  user: UserRef;
  status: LiveStatus;
  clockInUtc: string | null;
  clockOutUtc: string | null;
  isLate: boolean;
  /** The employee's home office. */
  office: OfficeRef;
  /** Where the shift was clocked in, when there is one. */
  shiftOffice: OfficeRef | null;
  /** `AM`/`PM` when the person is on a half-day leave. */
  leaveHalfDay: 'AM' | 'PM' | null;
  /** The holiday for their office, if the date is one. */
  holiday: string | null;
  /** Set while the person has stepped out of their open shift (status stays IN_OFFICE / LATE). */
  onBreak: { reason: string; startUtc: string } | null;
  /** Minutes of finished breaks in the shift. */
  breakMinutes: number;
}

export interface Overview {
  totalEmployees: number;
  /** Open shifts, including people who have stepped out for a while (see `onBreak`). */
  inOffice: number;
  /** People with an open shift who have stepped out right now. */
  onBreak: number;
  inOfficePct: number;
  clockedOut: number;
  late: { count: number; names: string[] };
  onLeave: number;
  /** Employees whose office has a holiday today (and who have not clocked in). */
  onHoliday: number;
  /** Employees whose office has today (a Saturday or Sunday) off, and who have not clocked in. */
  onWeekend: number;
  /** Today's holiday name when it applies to everyone counted, else null. */
  holiday: string | null;
  taskCompletionPct: number;
  /** Null when today or yesterday has no tasks due, so there is nothing to compare. */
  taskCompletionDeltaPct: number | null;
}

/**
 * CLOCKED_OUT once the shift is closed; LATE or IN_OFFICE while it is open; then HOLIDAY, WEEKEND (a Saturday or
 * Sunday off for their office), ON_LEAVE, ABSENT.
 */
export function liveStatusOf(row: repo.LiveRow): LiveStatus {
  if (row.ClockInUtc) {
    if (row.ClockOutUtc) return 'CLOCKED_OUT';
    return row.IsLate ? 'LATE' : 'IN_OFFICE';
  }
  if (row.HolidayName) return 'HOLIDAY';
  if (row.WeekendOff) return 'WEEKEND';
  return row.OnLeave ? 'ON_LEAVE' : 'ABSENT';
}

function toLiveRow(row: repo.LiveRow): LiveAttendanceRow {
  return {
    user: userRef(row.UserId, row.Name),
    status: liveStatusOf(row),
    clockInUtc: isoUtc(row.ClockInUtc),
    clockOutUtc: isoUtc(row.ClockOutUtc),
    isLate: row.IsLate === true,
    office: { id: row.HomeOfficeId, name: row.HomeOfficeName },
    shiftOffice:
      row.ShiftOfficeId !== null && row.ShiftOfficeName !== null
        ? { id: row.ShiftOfficeId, name: row.ShiftOfficeName }
        : null,
    leaveHalfDay: row.OnLeave ? row.LeaveHalfDay : null,
    holiday: row.HolidayName,
    onBreak:
      row.BreakReason && row.BreakStartUtc && !row.ClockOutUtc
        ? { reason: row.BreakReason, startUtc: isoUtc(row.BreakStartUtc) }
        : null,
    breakMinutes: row.BreakMinutes ?? 0,
  };
}

async function officeIdsFor(actor: AuthUser | null, officeId?: number): Promise<number[] | null> {
  return officeFilter(actor ? await scopeOf(actor) : ALL_OFFICES, officeId);
}

/** Attendance on a work date (today by default) for the employees the admin manages. */
export async function getLiveAttendance(
  actor: AuthUser,
  opts: { date?: string; officeId?: number } = {},
): Promise<LiveAttendanceRow[]> {
  const officeIds = await officeIdsFor(actor, opts.officeId);
  return (await repo.listLiveRows(opts.date ?? todayWorkDate(), { officeIds })).map(toLiveRow);
}

/** One live row (used for `attendance:updated`); null for non-employees. */
export async function getLiveRow(userId: number): Promise<LiveAttendanceRow | null> {
  const [row] = await repo.listLiveRows(todayWorkDate(), { userId });
  return row ? toLiveRow(row) : null;
}

/** Today's figures for the offices the admin manages; `actor` null means every office (realtime pushes). */
export async function getOverview(actor: AuthUser | null = null, officeId?: number): Promise<Overview> {
  const officeIds = await officeIdsFor(actor, officeId);
  const today = todayWorkDate();
  const [rows, todayTasks, yesterdayTasks] = await Promise.all([
    repo.listLiveRows(today, { officeIds }),
    taskCountsOnDate(today, { officeIds }),
    taskCountsOnDate(addDaysToWorkDate(today, -1), { officeIds }),
  ]);
  // inOffice = open shifts only; shifts already closed today are counted in clockedOut.
  const inOffice = rows.filter((r) => r.ClockInUtc !== null && r.ClockOutUtc === null).length;
  const clockedOut = rows.filter((r) => r.ClockInUtc !== null && r.ClockOutUtc !== null).length;
  const onBreak = rows.filter((r) => r.ClockOutUtc === null && r.BreakReason !== null).length;
  const late = rows.filter((r) => r.IsLate);
  const taskCompletionPct = percent(todayTasks.completed, todayTasks.total);
  return {
    totalEmployees: rows.length,
    inOffice,
    onBreak,
    inOfficePct: percent(inOffice, rows.length),
    clockedOut,
    late: { count: late.length, names: late.map((r) => r.Name) },
    onLeave: rows.filter((r) => r.OnLeave).length,
    onHoliday: rows.filter((r) => r.HolidayName && r.ClockInUtc === null).length,
    onWeekend: rows.filter((r) => r.WeekendOff && !r.HolidayName && r.ClockInUtc === null).length,
    holiday:
      rows.length > 0 && rows.every((r) => r.HolidayName === rows[0]!.HolidayName)
        ? rows[0]!.HolidayName
        : null,
    taskCompletionPct,
    taskCompletionDeltaPct:
      todayTasks.total === 0 || yesterdayTasks.total === 0
        ? null
        : taskCompletionPct - percent(yesterdayTasks.completed, yesterdayTasks.total),
  };
}

/** One person's attendance month (same shape as their own history), for an admin who manages them. */
export async function getUserHistory(actor: AuthUser, userId: number, month?: string) {
  const user = await findUserById(userId);
  if (!user) throw AppError.notFound('User not found');
  await assertUserInScope(actor, userId);
  const office = await findOfficeForUser(userId);
  return {
    user: userRef(user.UserId, user.Name),
    office: office ? { id: office.OfficeId, name: office.Name } : null,
    ...(await getHistory(userId, month)),
  };
}

async function requireEmployee(userId: number) {
  const user = await findUserById(userId);
  if (!user || !user.IsActive || user.Role !== 'EMPLOYEE') {
    throw AppError.validation('User must be an active employee', {
      fields: [{ field: 'userId', message: 'must be an active employee' }],
    });
  }
  return user;
}

const toSeconds = (iso: string) => new Date(Math.floor(Date.parse(iso) / 1000) * 1000);

export async function addManualAttendance(
  actor: AuthUser,
  input: ManualAttendanceInput,
): Promise<AttendanceDto> {
  const user = await requireEmployee(input.userId);
  await assertUserInScope(actor, input.userId);
  const office = await findOfficeForUser(input.userId);
  if (!office) throw AppError.notFound('No office is assigned to this user');
  const clockIn = toSeconds(input.clockInUtc);
  const clockOut = input.clockOutUtc ? toSeconds(input.clockOutUtc) : null;

  if (toWorkDate(clockIn) !== input.workDate) {
    throw AppError.validation('clockInUtc must fall on workDate (company time)', {
      fields: [{ field: 'clockInUtc', message: `falls on ${toWorkDate(clockIn)}, not ${input.workDate}` }],
    });
  }
  const now = Date.now();
  if (clockIn.getTime() > now || (clockOut && clockOut.getTime() > now)) {
    throw AppError.validation('Manual attendance cannot be in the future', {
      fields: [
        { field: clockIn.getTime() > now ? 'clockInUtc' : 'clockOutUtc', message: 'is in the future' },
      ],
    });
  }

  const overlap = () =>
    new AppError(409, 'ALREADY_CLOCKED_IN', 'An attendance record already exists for this user and date', {
      userId: input.userId,
      workDate: input.workDate,
    });

  let attendanceId: number;
  try {
    attendanceId = await withTransaction(async (tx) => {
      if (await attendanceRepo.findAttendanceByUserAndDate(input.userId, input.workDate, tx)) throw overlap();
      return attendanceRepo.insertManualAttendance(
        {
          userId: input.userId,
          officeId: office.OfficeId,
          workDate: input.workDate,
          clockInUtc: clockIn,
          clockOutUtc: clockOut,
          isLate: computeIsLate(
            clockIn,
            input.workDate,
            fromTimeColumn(user.ShiftStart),
            office.LateGraceMinutes,
          ),
          reason: input.reason,
          createdBy: actor.id,
          timezone: companyTimezone(),
        },
        tx,
      );
    });
  } catch (err) {
    // Same date inserted concurrently, or an open record while the user already has an open shift.
    if (isUniqueViolation(err)) throw overlap();
    throw err;
  }

  realtime.attendanceChanged(input.userId);
  void pushService.notifyUsers([input.userId], {
    title: 'Attendance recorded',
    body: `${input.workDate}: ${timeRange(clockIn, clockOut, companyTimezone())}. ${input.reason}`,
    data: { type: 'ATTENDANCE', attendanceId: String(attendanceId), workDate: input.workDate },
  });
  return toAttendanceDto((await attendanceRepo.findAttendanceById(attendanceId))!);
}

export async function listReports(actor: AuthUser, opts: { date?: string; officeId?: number } = {}) {
  const officeIds = await officeIdsFor(actor, opts.officeId);
  const rows = await repo.listReports(opts.date ?? todayWorkDate(), officeIds);
  return rows.map((r) => ({
    reportId: r.ReportId,
    user: userRef(r.UserId, r.Name),
    summary: r.Summary,
    blockers: r.Blockers,
    notes: r.Notes,
    submittedUtc: isoUtc(r.SubmittedUtc),
    durationMinutes: r.DurationMinutes,
  }));
}

// ---------- Attendance records (view, correct, delete) ----------

/** What admins see of the phones a shift was clocked in and out on (null for older and manual records). */
export interface AttendanceDevicesDto {
  clockIn: { name: string | null; platform: string | null; check: DeviceCheck } | null;
  clockOut: { name: string | null; platform: string | null } | null;
}

/** One time the person stepped out during the shift. */
export interface BreakDto {
  id: number;
  reason: string;
  note: string | null;
  startUtc: string;
  /** Null while they are still out. */
  endUtc: string | null;
  /** BACK_IN, CLOCK_OUT (clocked out while out), AUTO (the day ended) or ADMIN. */
  endedBy: string | null;
}

export type AdminAttendanceDto = AttendanceDto & {
  user: UserRef;
  devices: AttendanceDevicesDto;
  breaks: BreakDto[];
};

function devicesOf(record: AttendanceRow): AttendanceDevicesDto {
  return {
    clockIn:
      record.InDeviceCheck === null
        ? null
        : { name: record.InDeviceName, platform: record.InDevicePlatform, check: record.InDeviceCheck },
    clockOut:
      record.OutDeviceHash === null
        ? null
        : { name: record.OutDeviceName, platform: record.OutDevicePlatform },
  };
}

async function requireRecordInScope(actor: AuthUser, attendanceId: number) {
  const record = await attendanceRepo.findAttendanceById(attendanceId);
  if (!record) throw AppError.notFound('Attendance record not found');
  await assertUserInScope(actor, record.UserId);
  return record;
}

async function adminAttendanceDto(attendanceId: number): Promise<AdminAttendanceDto> {
  const record = await attendanceRepo.findAttendanceById(attendanceId);
  if (!record) throw AppError.notFound('Attendance record not found');
  const [user, breaks] = await Promise.all([findUserById(record.UserId), listBreaks([attendanceId])]);
  return {
    ...toAttendanceDto(record),
    user: userRef(record.UserId, user?.Name ?? ''),
    devices: devicesOf(record),
    breaks: (breaks.get(attendanceId) ?? []).map((b) => ({
      id: b.BreakId,
      reason: b.Reason,
      note: b.Note,
      startUtc: isoUtc(b.StartUtc),
      endUtc: isoUtc(b.EndUtc),
      endedBy: b.EndedBy,
    })),
  };
}

export async function getAttendanceRecord(
  actor: AuthUser,
  attendanceId: number,
): Promise<AdminAttendanceDto> {
  await requireRecordInScope(actor, attendanceId);
  return adminAttendanceDto(attendanceId);
}

const timeRange = (inUtc: Date, outUtc: Date | null, tz: string) =>
  `${toLocalTime(inUtc, tz)}${outUtc ? ` to ${toLocalTime(outUtc, tz)}` : ' (still open)'}`;

/**
 * Corrects the clock-in and/or clock-out time of any record (geofence or manual). The record keeps its work date;
 * lateness is worked out again. `clockOutUtc: null` reopens the shift (only when the person has no other open one).
 */
export async function correctAttendance(
  actor: AuthUser,
  attendanceId: number,
  input: CorrectAttendanceInput,
): Promise<AdminAttendanceDto> {
  const record = await requireRecordInScope(actor, attendanceId);
  const workDate = fromDateColumn(record.WorkDate);
  const clockIn = input.clockInUtc !== undefined ? toSeconds(input.clockInUtc) : record.ClockInUtc;
  const clockOut =
    input.clockOutUtc === undefined
      ? record.ClockOutUtc
      : input.clockOutUtc === null
        ? null
        : toSeconds(input.clockOutUtc);

  // The record's own timezone: a later change of the company timezone doesn't move its work date.
  const tz = shiftTimezone(record);
  if (toWorkDate(clockIn, tz) !== workDate) {
    throw AppError.validation('clockInUtc must fall on the record’s work date (company time)', {
      fields: [{ field: 'clockInUtc', message: `falls on ${toWorkDate(clockIn, tz)}, not ${workDate}` }],
    });
  }
  if (clockOut && clockOut.getTime() <= clockIn.getTime()) {
    throw AppError.validation('Clock-out must be after clock-in', {
      fields: [{ field: 'clockOutUtc', message: 'must be after clockInUtc' }],
    });
  }
  const now = Date.now();
  if (clockIn.getTime() > now || (clockOut && clockOut.getTime() > now)) {
    throw AppError.validation('Attendance cannot be in the future', {
      fields: [
        { field: clockIn.getTime() > now ? 'clockInUtc' : 'clockOutUtc', message: 'is in the future' },
      ],
    });
  }

  const user = await findUserById(record.UserId);
  const office =
    (record.OfficeId !== null ? await findOffice(record.OfficeId) : null) ??
    (await findOfficeForUser(record.UserId));
  const isLate =
    user && office
      ? computeIsLate(clockIn, workDate, fromTimeColumn(user.ShiftStart), office.LateGraceMinutes, tz)
      : record.IsLate;

  try {
    await attendanceRepo.updateAttendanceTimes(attendanceId, {
      clockInUtc: clockIn,
      clockOutUtc: clockOut,
      isLate,
      editedBy: actor.id,
      reason: input.reason,
    });
  } catch (err) {
    // Reopening while the person already has another open shift.
    if (isUniqueViolation(err)) {
      throw new AppError(409, 'ALREADY_CLOCKED_IN', 'This person already has an open shift', {
        userId: record.UserId,
      });
    }
    throw err;
  }

  realtime.attendanceChanged(record.UserId);
  void pushService.notifyUsers([record.UserId], {
    title: 'Attendance corrected',
    body: `${workDate}: ${timeRange(clockIn, clockOut, tz)}. ${input.reason}`,
    data: { type: 'ATTENDANCE', attendanceId: String(attendanceId), workDate },
  });
  return adminAttendanceDto(attendanceId);
}

/** Deletes a record (and its daily report), e.g. one made by mistake. */
export async function deleteAttendanceRecord(
  actor: AuthUser,
  attendanceId: number,
  reason?: string,
): Promise<{ id: number }> {
  const record = await requireRecordInScope(actor, attendanceId);
  await withTransaction((tx) => attendanceRepo.deleteAttendance(attendanceId, tx));
  const workDate = fromDateColumn(record.WorkDate);
  realtime.attendanceChanged(record.UserId);
  void pushService.notifyUsers([record.UserId], {
    title: 'Attendance record removed',
    body: reason ? `${workDate}: ${reason}` : `Your attendance for ${workDate} was removed by an admin.`,
    data: { type: 'ATTENDANCE', workDate },
  });
  return { id: attendanceId };
}
