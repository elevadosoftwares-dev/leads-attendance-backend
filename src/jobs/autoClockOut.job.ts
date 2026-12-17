import { fromDateColumn, fromTimeColumn, withTransaction } from '../db/pool';
import { shiftTimezone } from '../modules/attendance/attendance.mapper';
import * as attendanceRepo from '../modules/attendance/attendance.repository';
import * as breaksRepo from '../modules/attendance/breaks.repository';
import { findUserById } from '../modules/users/users.repository';
import { pushService } from '../services/push.service';
import { realtime } from '../services/realtime.service';
import { logger } from '../utils/logger';
import { combineWorkDateAndTime, toLocalTime, toWorkDate } from '../utils/time';

export const AUTO_CLOCK_OUT_SUMMARY = 'Auto clock-out: no report submitted';
const AUTO_CLOCK_OUT_TIME = '23:59';

/**
 * When a shift is closed for someone who forgot to clock out: their scheduled shift end on the work date, so a
 * forgotten clock-out never adds hours (the clock-in time if they started after it). Overnight shifts (end before
 * start) keep 23:59.
 */
export function missedClockOutTime(
  workDate: string,
  clockInUtc: Date,
  shift: { start: string; end: string } | null,
  tz: string,
): Date {
  const time = shift && shift.end > shift.start ? shift.end : AUTO_CLOCK_OUT_TIME;
  const at = combineWorkDateAndTime(workDate, time, tz);
  return at < clockInUtc ? clockInUtc : at;
}

/**
 * Daily 23:59 SG: closes every shift still open at 23:59 of its work date (shifts left open from earlier days,
 * e.g. server downtime, too). Each is closed at the person's shift end and flagged as a missed clock-out; a
 * placeholder daily report is written and the person is told, so they can ask for the time they really left.
 * Returns the closed attendance ids.
 */
export async function runAutoClockOut(asOf: Date = new Date()): Promise<number[]> {
  const open = await attendanceRepo.listOpenShiftsUpTo(toWorkDate(asOf));
  const closed: number[] = [];
  const affectedUsers = new Set<number>();

  for (const shift of open) {
    const workDate = fromDateColumn(shift.WorkDate);
    // 23:59 in the timezone the shift was clocked in under (it may have changed since).
    const cutoff = combineWorkDateAndTime(workDate, AUTO_CLOCK_OUT_TIME, shiftTimezone(shift));
    if (cutoff.getTime() > asOf.getTime()) continue; // the day isn't over yet
    const user = await findUserById(shift.UserId);
    const tz = shiftTimezone(shift);
    const clockOut = missedClockOutTime(
      workDate,
      shift.ClockInUtc,
      user ? { start: fromTimeColumn(user.ShiftStart), end: fromTimeColumn(user.ShiftEnd) } : null,
      tz,
    );

    try {
      const didClose = await withTransaction(async (tx) => {
        const current = await attendanceRepo.findOpenShift(shift.UserId, tx, { lock: true });
        if (!current || current.AttendanceId !== shift.AttendanceId) return false; // closed meanwhile
        if (!(await attendanceRepo.hasDailyReport(shift.AttendanceId, tx))) {
          await attendanceRepo.insertDailyReport(
            {
              attendanceId: shift.AttendanceId,
              userId: shift.UserId,
              summary: AUTO_CLOCK_OUT_SUMMARY,
              blockers: null,
              notes: null,
              submittedUtc: clockOut,
            },
            tx,
          );
        }
        // Still stepped out: the break ends at the clock-out (or where it started, if that was later).
        const openBreak = await breaksRepo.findOpenBreak(shift.UserId, tx, { lock: true });
        if (openBreak) await breaksRepo.endBreak(openBreak.BreakId, clockOut, 'AUTO', null, tx);
        await attendanceRepo.closeShift(shift.AttendanceId, clockOut, null, tx);
        await attendanceRepo.markMissedClockOut(shift.AttendanceId, tx);
        // Only time away before the clock-out comes off the counted hours.
        await breaksRepo.recountBreakMinutes(shift.AttendanceId, tx);
        return true;
      });
      if (didClose) {
        closed.push(shift.AttendanceId);
        affectedUsers.add(shift.UserId);
        void pushService.notifyUsers([shift.UserId], {
          title: 'You didn’t clock out',
          body:
            `Your shift on ${workDate} was closed at ${toLocalTime(clockOut, tz)}, your shift end. ` +
            'If you left at another time, open the app to request a correction.',
          data: { type: 'MISSED_CLOCK_OUT', attendanceId: String(shift.AttendanceId) },
        });
        logger.info(
          { attendanceId: shift.AttendanceId, userId: shift.UserId, workDate },
          'Auto clock-out: shift closed',
        );
      }
    } catch (err) {
      logger.error({ err, attendanceId: shift.AttendanceId }, 'Auto clock-out failed for shift');
    }
  }

  if (affectedUsers.size > 0) realtime.attendanceChanged(...affectedUsers);
  logger.info({ count: closed.length }, 'Auto clock-out job finished');
  return closed;
}
