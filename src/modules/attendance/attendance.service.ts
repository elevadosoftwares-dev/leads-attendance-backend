import { env } from '../../config/env';
import { fromDateColumn, fromTimeColumn, isUniqueViolation, withTransaction } from '../../db/pool';
import { realtime } from '../../services/realtime.service';
import { AppError } from '../../utils/AppError';
import { percent } from '../../utils/format';
import { haversineMeters } from '../../utils/geo';
import {
  combineWorkDateAndTime,
  companyTimezone,
  computeIsLate,
  currentMonth,
  elapsedMinutes,
  isoUtc,
  monthRange,
  addDaysToWorkDate,
  nextWorkDate,
  nowUtc,
  toLocalTime,
  toWorkDate,
  todayWorkDate,
} from '../../utils/time';
import {
  findOffice,
  findOfficeForUser,
  listClockInOffices,
  toOfficeDto,
  type OfficeDto,
  type OfficeRow,
} from '../offices/offices.repository';
import { toTaskSummary, toTaskSummaryWithAssignee } from '../tasks/tasks.mapper';
import { listLiveRows } from '../admin/admin.repository';
import { holidayCalendar } from '../holidays/holiday-calendar';
import { listHolidays } from '../holidays/holidays.repository';
import { listWorkingWeekends } from '../holidays/working-weekends.repository';
import { approvedLeavesInRange } from '../leaves/leaves.service';
import * as tasksRepo from '../tasks/tasks.repository';
import type { TaskSummary } from '../tasks/tasks.types';
import { findUserById } from '../users/users.repository';
import { correctionOf, shiftTimezone, toAttendanceDto, type AttendanceDto } from './attendance.mapper';
import * as repo from './attendance.repository';
import * as breaksRepo from './breaks.repository';
import { latestMissedClockOut, latestRequests, type MissedClockOutView } from './clockOutRequests.service';
import * as devices from './device.service';
import type { BackInInput, ClockInInput, ClockOutInput, StepOutInput } from './attendance.schemas';

export type AttendanceStatus = 'NOT_CLOCKED_IN' | 'CLOCKED_IN' | 'CLOCKED_OUT';

const noOpenShift = () => new AppError(404, 'NO_OPEN_SHIFT', 'You are not clocked in');
const alreadyClockedIn = (message = 'You are already clocked in') =>
  new AppError(409, 'ALREADY_CLOCKED_IN', message);

async function requireOffice(
  userId: number,
  db?: Parameters<typeof findOfficeForUser>[1],
): Promise<OfficeRow> {
  const office = await findOfficeForUser(userId, db);
  if (!office) throw AppError.notFound('No office is assigned to your account');
  return office;
}

/** Distance from the reported fix to the office; the client's own distance is never trusted. */
function distanceToOffice(input: { latitude: number; longitude: number }, office: OfficeRow): number {
  return haversineMeters(input.latitude, input.longitude, Number(office.Latitude), Number(office.Longitude));
}

function assertNotMocked(input: { isMocked: boolean }): void {
  if (input.isMocked) {
    throw new AppError(
      422,
      'MOCK_LOCATION',
      'Mock locations are not allowed. Disable any location-spoofing app.',
    );
  }
}

/** Each office sets the worst GPS accuracy it accepts (50 m unless the super admin changed it). */
function assertAccuracy(input: { accuracy: number }, office: OfficeRow): void {
  if (input.accuracy > office.MaxAccuracyMeters) {
    throw new AppError(
      422,
      'LOW_ACCURACY',
      `GPS accuracy is too low (±${Math.round(input.accuracy)} m, needs ±${office.MaxAccuracyMeters} m or better). Move near a window or door and try again.`,
      { accuracy: input.accuracy, maxAccuracy: office.MaxAccuracyMeters },
    );
  }
}

function assertInsideGeofence(distance: number, office: OfficeRow): void {
  if (distance > office.RadiusMeters) {
    throw new AppError(422, 'OUTSIDE_GEOFENCE', 'You are outside the office geofence', {
      distanceMeters: Math.round(distance),
      radiusMeters: office.RadiusMeters,
    });
  }
}

/** Order matters: mocked location, then accuracy, then distance. */
export function validateGeofenceFix(input: ClockInInput, office: OfficeRow): number {
  assertNotMocked(input);
  assertAccuracy(input, office);
  const distance = distanceToOffice(input, office);
  assertInsideGeofence(distance, office);
  return distance;
}

/**
 * The office to clock in at: among the offices the employee may use (home office and linked offices), the one
 * whose geofence the fix is inside, closest first. When it is inside none, the error names the nearest one.
 */
export function pickClockInOffice(
  input: ClockInInput,
  offices: OfficeRow[],
): { office: OfficeRow; distance: number } {
  if (offices.length === 0) throw AppError.notFound('No active office is assigned to your account');
  assertNotMocked(input);
  const ranked = offices
    .map((office) => ({ office, distance: distanceToOffice(input, office) }))
    .sort((a, b) => a.distance - b.distance);
  // Accuracy is judged by the office the fix would count for: the closest one whose geofence it is
  // inside, else the nearest. It is checked before distance, as a rough fix can't place anyone.
  const inside = ranked.filter((r) => r.distance <= r.office.RadiusMeters);
  const accepted = inside.find((r) => input.accuracy <= r.office.MaxAccuracyMeters);
  if (accepted) return accepted;
  const nearest = ranked[0]!;
  assertAccuracy(input, (inside[0] ?? nearest).office);
  throw new AppError(422, 'OUTSIDE_GEOFENCE', 'You are outside the office geofence', {
    distanceMeters: Math.round(nearest.distance),
    radiusMeters: nearest.office.RadiusMeters,
    officeId: nearest.office.OfficeId,
    officeName: nearest.office.Name,
  });
}

async function attendanceStatus(userId: number, today: string) {
  const open = await repo.findOpenShift(userId);
  if (open) return { status: 'CLOCKED_IN' as const, record: open };
  const todays = await repo.findAttendanceByUserAndDate(userId, today);
  if (todays) return { status: 'CLOCKED_OUT' as const, record: todays };
  return { status: 'NOT_CLOCKED_IN' as const, record: null };
}

export interface TodayView {
  date: string;
  /** The home office. */
  office: OfficeDto;
  /** Every office the employee may clock in at (home office first). */
  offices: OfficeDto[];
  attendance: { status: AttendanceStatus; record: AttendanceDto | null };
  tasks: { total: number; completed: number; preview: TaskSummary[] };
  /** Today's holiday for the employee's office, if any. */
  holiday: string | null;
  /** Today is a Saturday or Sunday off for the employee's office (false when it was made a working day). */
  weekendOff: boolean;
  /** Approved leave covering today: `halfDay` is AM/PM for a half day, null for the whole day. */
  leave: { halfDay: 'AM' | 'PM' | null } | null;
  /** The latest shift of the last week that was closed because the person forgot to clock out, and its request. */
  missedClockOut: MissedClockOutView | null;
}

/** Holiday and leave for one employee on a date. */
async function dayContext(userId: number, date: string) {
  const [row] = await listLiveRows(date, { userId });
  return {
    holiday: row?.HolidayName ?? null,
    weekendOff: row?.WeekendOff ?? false,
    leave: row?.OnLeave ? { halfDay: row.LeaveHalfDay } : null,
  };
}

export async function getToday(userId: number): Promise<TodayView> {
  const date = todayWorkDate();
  const [office, offices, attendance, tasks, context, missedClockOut] = await Promise.all([
    requireOffice(userId),
    listClockInOffices(userId),
    attendanceStatus(userId, date),
    tasksRepo.listTasksForAssigneeOnDate(userId, date),
    dayContext(userId, date),
    latestMissedClockOut(userId),
  ]);
  return {
    date,
    office: toOfficeDto(office),
    offices: offices.map(toOfficeDto),
    attendance: {
      status: attendance.status,
      record: attendance.record ? toAttendanceDto(attendance.record) : null,
    },
    tasks: {
      total: tasks.length,
      completed: tasks.filter((t) => t.Status === 'COMPLETED').length,
      // Already ordered with unfinished tasks first.
      preview: tasks.slice(0, 3).map(toTaskSummary),
    },
    ...context,
    missedClockOut,
  };
}

export async function clockIn(userId: number, input: ClockInInput): Promise<AttendanceDto> {
  const user = await findUserById(userId);
  if (!user || !user.IsActive) throw AppError.unauthorized('Account is not active');

  if (await repo.findOpenShift(userId)) throw alreadyClockedIn();

  const { office, distance } = pickClockInOffice(input, await listClockInOffices(userId));

  const now = nowUtc();
  const workDate = toWorkDate(now);
  if (await repo.findAttendanceByUserAndDate(userId, workDate)) {
    throw alreadyClockedIn('You have already completed a shift today');
  }

  // Nobody is late on a holiday or a weekend day off, or when the morning was taken as a half day of leave.
  const context = await dayContext(userId, workDate);
  const isLate =
    context.holiday === null &&
    !context.weekendOff &&
    context.leave?.halfDay !== 'AM' &&
    computeIsLate(now, workDate, fromTimeColumn(user.ShiftStart), office.LateGraceMinutes);
  // The phone is checked, never refused: anything odd is flagged for admins.
  const device = devices.toStoredDevice(input.device);
  const deviceCheck = await devices.checkClockInDevice(user, device);
  let attendanceId: number;
  try {
    attendanceId = await repo.insertGeofenceClockIn(
      userId,
      office.OfficeId,
      workDate,
      now,
      isLate,
      {
        latitude: input.latitude,
        longitude: input.longitude,
        accuracy: input.accuracy,
        distanceMeters: distance,
      },
      companyTimezone(),
      { device, check: deviceCheck.check },
    );
  } catch (err) {
    // A concurrent clock-in won the race: the open-shift / one-per-day unique indexes reject this one.
    if (isUniqueViolation(err)) throw alreadyClockedIn();
    throw err;
  }

  await devices.afterClockIn(userId, device, deviceCheck.check);
  const record = await repo.findAttendanceById(attendanceId);
  realtime.attendanceChanged(userId);
  void devices.alertIfShared({
    user,
    action: 'clocked in',
    attendanceId,
    workDate,
    device,
    owners: deviceCheck.owners,
  });
  return toAttendanceDto(record!);
}

/**
 * Steps out of an open shift for a while (permission, lunch, personal, official work) without clocking out. The
 * shift stays open; the time away is not counted as worked. Back in needs a fix inside the geofence.
 */
export async function stepOut(userId: number, input: StepOutInput): Promise<AttendanceDto> {
  const attendanceId = await withTransaction(async (tx) => {
    const open = await repo.findOpenShift(userId, tx, { lock: true });
    if (!open) throw noOpenShift();
    if (await breaksRepo.findOpenBreak(userId, tx, { lock: true })) {
      throw new AppError(
        409,
        'ALREADY_ON_BREAK',
        'You have already stepped out; tap Back in when you return',
      );
    }
    try {
      await breaksRepo.insertBreak(
        {
          attendanceId: open.AttendanceId,
          userId,
          reason: input.reason,
          note: input.note,
          startUtc: nowUtc(),
        },
        tx,
      );
    } catch (err) {
      // A concurrent step-out won the race (one open break per person).
      if (isUniqueViolation(err)) {
        throw new AppError(
          409,
          'ALREADY_ON_BREAK',
          'You have already stepped out; tap Back in when you return',
        );
      }
      throw err;
    }
    return open.AttendanceId;
  });
  realtime.attendanceChanged(userId);
  return toAttendanceDto((await repo.findAttendanceById(attendanceId))!);
}

/** Comes back from a break: checked like a clock-in (no mock location, good accuracy, inside a geofence). */
export async function backIn(userId: number, input: BackInInput): Promise<AttendanceDto> {
  const { distance } = pickClockInOffice(input, await listClockInOffices(userId));
  const attendanceId = await withTransaction(async (tx) => {
    const open = await breaksRepo.findOpenBreak(userId, tx, { lock: true });
    if (!open) throw new AppError(404, 'NOT_ON_BREAK', 'You have not stepped out');
    await breaksRepo.endBreak(
      open.BreakId,
      nowUtc(),
      'BACK_IN',
      {
        latitude: input.latitude,
        longitude: input.longitude,
        accuracy: input.accuracy,
        distanceMeters: distance,
      },
      tx,
    );
    return open.AttendanceId;
  });
  realtime.attendanceChanged(userId);
  return toAttendanceDto((await repo.findAttendanceById(attendanceId))!);
}

export async function getCurrentShift(userId: number) {
  const open = await repo.findOpenShift(userId);
  if (!open) throw noOpenShift();
  const tasks = await tasksRepo.listTasksForAssigneeOnDate(userId, fromDateColumn(open.WorkDate));
  return {
    attendance: toAttendanceDto(open),
    // Worked so far: finished breaks and a break in progress are not counted.
    elapsedMinutes: Math.max(
      0,
      elapsedMinutes(open.ClockInUtc, new Date()) -
        (open.BreakMinutes ?? 0) -
        (open.OpenBreakStartUtc ? elapsedMinutes(open.OpenBreakStartUtc, new Date()) : 0),
    ),
    tasks: tasks.map(toTaskSummary),
  };
}

/**
 * Submits the daily report and clocks out, atomically: report insert, task carry-over and the
 * shift close either all commit or all roll back.
 */
export async function clockOut(
  userId: number,
  input: ClockOutInput,
): Promise<{ attendance: AttendanceDto; reportId: number }> {
  const now = nowUtc();
  const carryOverIds = [...new Set(input.carryOverTaskIds)];
  const device = devices.toStoredDevice(input.device);

  const { attendanceId, reportId, workDate } = await withTransaction(async (tx) => {
    const open = await repo.findOpenShift(userId, tx, { lock: true });
    if (!open) throw noOpenShift();

    // Location is always recorded and mocked fixes are always rejected. Accuracy and the geofence
    // only matter when CLOCK_OUT_REQUIRES_GEOFENCE=true: otherwise a rough indoor fix is enough.
    // Distance from the office the shift was clocked in at (the home office for older records).
    const office =
      (open.OfficeId !== null ? await findOffice(open.OfficeId, tx) : null) ??
      (await requireOffice(userId, tx));
    assertNotMocked(input);
    const distance = distanceToOffice(input, office);
    if (env.CLOCK_OUT_REQUIRES_GEOFENCE) {
      assertAccuracy(input, office);
      assertInsideGeofence(distance, office);
    }

    // Clocking out while stepped out ends the break there: the time away is still not counted as worked.
    const openBreak = await breaksRepo.findOpenBreak(userId, tx, { lock: true });
    if (openBreak) await breaksRepo.endBreak(openBreak.BreakId, now, 'CLOCK_OUT', null, tx);

    const reportId = await repo.insertDailyReport(
      {
        attendanceId: open.AttendanceId,
        userId,
        summary: input.summary,
        blockers: input.blockers,
        notes: input.notes,
        submittedUtc: now,
      },
      tx,
    );

    if (carryOverIds.length > 0) {
      const shiftDate = fromDateColumn(open.WorkDate);
      // Every assignment of these tasks; only the employee's own part is carried over.
      const assignments = await tasksRepo.lockAssignmentsByIds(carryOverIds, tx);
      const existing = new Set(assignments.map((a) => a.TaskId));
      const missing = carryOverIds.filter((id) => !existing.has(id));
      if (missing.length > 0) {
        throw AppError.validation('Some tasks to carry over do not exist', {
          fields: [{ field: 'carryOverTaskIds', message: `unknown task ids: ${missing.join(', ')}` }],
        });
      }
      const tasks = assignments.filter((a) => a.UserId === userId);
      if (tasks.length !== carryOverIds.length) {
        throw AppError.forbidden('You can only carry over your own tasks');
      }
      const completed = tasks.filter((t) => t.Status === 'COMPLETED').map((t) => t.TaskId);
      if (completed.length > 0) {
        throw AppError.validation('Completed tasks cannot be carried over', {
          fields: [{ field: 'carryOverTaskIds', message: `already completed: ${completed.join(', ')}` }],
        });
      }
      const nextDate = await nextWorkingDay(shiftDate, (await findOfficeForUser(userId))?.OfficeId ?? null);
      for (const task of tasks) {
        // Same local time of day, on the next work day (never earlier than the current due date).
        const currentDue = fromDateColumn(task.DueWorkDate);
        const dueDate = currentDue > nextDate ? currentDue : nextDate;
        const dueUtc = combineWorkDateAndTime(dueDate, toLocalTime(task.DueUtc));
        await tasksRepo.carryOverTask(task.TaskId, userId, dueUtc, dueDate, tx);
      }
    }

    await repo.closeShift(
      open.AttendanceId,
      now,
      {
        latitude: input.latitude,
        longitude: input.longitude,
        accuracy: input.accuracy,
        distanceMeters: distance,
      },
      tx,
      device,
    );
    return { attendanceId: open.AttendanceId, reportId, workDate: fromDateColumn(open.WorkDate) };
  });

  const record = await repo.findAttendanceById(attendanceId);
  realtime.attendanceChanged(userId);
  // A clock-out on the clock-in phone was already checked at clock-in; only a different phone is news.
  if (device && device.hash !== record?.InDeviceHash) {
    const user = await findUserById(userId);
    if (user) void devices.alertIfShared({ user, action: 'clocked out', attendanceId, workDate, device });
  }
  if (carryOverIds.length > 0) {
    const rows = await Promise.all(carryOverIds.map((id) => tasksRepo.findTaskById(id)));
    const assignees = await tasksRepo.listAssignees(carryOverIds);
    realtime.tasksChanged(
      rows.filter((r) => r !== null).map((r) => toTaskSummaryWithAssignee(r, assignees.get(r.TaskId) ?? [])),
    );
  }
  return { attendance: toAttendanceDto(record!), reportId };
}

/**
 * The next working day after `date` for the office: skips Saturdays and Sundays off and holidays (the plain next
 * weekday if nothing is found within three weeks).
 */
async function nextWorkingDay(date: string, officeId: number | null): Promise<string> {
  const from = addDaysToWorkDate(date, 1);
  const to = addDaysToWorkDate(date, 21);
  const calendar = await holidayCalendar(from, to);
  for (let d = from; d <= to; d = addDaysToWorkDate(d, 1)) {
    if (calendar.isWorkingDay(d, officeId)) return d;
  }
  return nextWorkDate(date);
}

export async function getHistory(userId: number, month: string = currentMonth()) {
  const { from, to } = monthRange(month);
  const office = await findOfficeForUser(userId);
  const officeIds = office ? [office.OfficeId] : [];
  const [rows, taskCounts, leaves, holidays, workingWeekends] = await Promise.all([
    repo.listHistory(userId, from, to),
    tasksRepo.taskCountsInRange(userId, from, to),
    approvedLeavesInRange(userId, from, to),
    listHolidays(from, to, officeIds),
    listWorkingWeekends(from, to, officeIds),
  ]);
  const requests = await latestRequests(rows.filter((r) => r.MissedClockOut).map((r) => r.AttendanceId));
  const closed = rows.filter((r) => r.DurationMinutes !== null);
  const avgMinutes =
    closed.length === 0
      ? 0
      : Math.round(closed.reduce((sum, r) => sum + (r.DurationMinutes ?? 0), 0) / closed.length);

  return {
    month,
    stats: { avgMinutes, taskCompletionRate: percent(taskCounts.completed, taskCounts.total) },
    days: rows.map((r) => ({
      id: r.AttendanceId,
      workDate: fromDateColumn(r.WorkDate),
      clockInUtc: isoUtc(r.ClockInUtc),
      clockOutUtc: isoUtc(r.ClockOutUtc),
      durationMinutes: r.DurationMinutes,
      method: r.Method,
      isLate: r.IsLate,
      office: r.OfficeId !== null && r.OfficeName !== null ? { id: r.OfficeId, name: r.OfficeName } : null,
      tasksCompleted: r.TasksCompleted,
      tasksTotal: r.TasksTotal,
      manualReason: r.ManualReason,
      correction: correctionOf(r),
      timezone: shiftTimezone(r),
      breakMinutes: r.BreakMinutes ?? 0,
      missedClockOut: Boolean(r.MissedClockOut),
      clockOutRequest: requests.get(r.AttendanceId) ?? null,
    })),
    leaves: leaves.map((l) => ({
      id: l.id,
      fromDate: l.fromDate,
      toDate: l.toDate,
      reason: l.reason,
      leaveType: l.leaveType,
      halfDay: l.halfDay,
      leaveDays: l.leaveDays,
    })),
    /** Holidays for the employee's office in the month. */
    holidays: holidays.map((h) => ({ date: fromDateColumn(h.HolidayDate), name: h.Name })),
    /** Saturdays and Sundays in the month that are working days for the employee's office. */
    workingWeekends: [...new Set(workingWeekends.map((w) => fromDateColumn(w.WorkDate)))],
  };
}
