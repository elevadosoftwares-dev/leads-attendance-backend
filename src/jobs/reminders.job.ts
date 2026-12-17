import { createRequest, fromDateColumn, fromTimeColumn, sql } from '../db/pool';
import { shiftTimezone } from '../modules/attendance/attendance.mapper';
import { pushService } from '../services/push.service';
import { logger } from '../utils/logger';
import { combineWorkDateAndTime, toLocalTime } from '../utils/time';

/** How long before a task part is due its person is reminded. */
export const DUE_SOON_MINUTES = 60;
/** How long after the end of their shift someone still clocked in is reminded to clock out. */
export const CLOCK_OUT_GRACE_MINUTES = 15;
/** Overdue reminders are only sent for parts that fell due within this window (not for an old backlog). */
const OVERDUE_LOOKBACK_HOURS = 12;

const UNFINISHED = `ta.Status IN (N'TODO', N'IN_PROGRESS', N'CARRIED_OVER')`;

interface ClaimedPart {
  TaskId: number;
  UserId: number;
  Title: string;
  DueUtc: Date;
}

/**
 * Claims (marks as reminded for their current due time) the unfinished parts matching `window`, so each is reminded
 * once per due time even with several servers or overlapping runs. A part whose due time moves is reminded again.
 */
async function claimParts(column: 'DueSoonRemindedFor' | 'OverdueRemindedFor', window: string, now: Date) {
  const request = await createRequest();
  const result = await request.input('now', sql.DateTime2(0), now).query<ClaimedPart>(
    `UPDATE ta SET ${column} = ta.DueUtc
       OUTPUT INSERTED.TaskId, INSERTED.UserId, t.Title, INSERTED.DueUtc
       FROM dbo.TaskAssignees ta
       JOIN dbo.Tasks t ON t.TaskId = ta.TaskId
       JOIN dbo.Users u ON u.UserId = ta.UserId
      WHERE ${UNFINISHED} AND u.IsActive = 1 AND ${window}
        AND (ta.${column} IS NULL OR ta.${column} <> ta.DueUtc)`,
  );
  return result.recordset;
}

function groupByUser(parts: ClaimedPart[]): Map<number, ClaimedPart[]> {
  const byUser = new Map<number, ClaimedPart[]>();
  for (const p of parts) byUser.set(p.UserId, [...(byUser.get(p.UserId) ?? []), p]);
  return byUser;
}

/** "Due at 17:00: Inspect landing gear" / "3 tasks are due within the hour". */
async function remindDueSoon(now: Date): Promise<number> {
  const parts = await claimParts(
    'DueSoonRemindedFor',
    `ta.DueUtc > @now AND ta.DueUtc <= DATEADD(MINUTE, ${DUE_SOON_MINUTES}, @now)`,
    now,
  );
  for (const [userId, mine] of groupByUser(parts)) {
    const first = mine[0]!;
    void pushService.notifyUsers([userId], {
      title: mine.length === 1 ? `Task due at ${toLocalTime(first.DueUtc)}` : `${mine.length} tasks due soon`,
      body:
        mine.length === 1
          ? `"${first.Title}" is due within the hour. Finish it or update its status.`
          : `${mine.map((p) => `"${p.Title}"`).join(', ')} are due within the hour.`,
      data:
        mine.length === 1
          ? { type: 'TASK_DUE_SOON', taskId: String(first.TaskId) }
          : { type: 'TASK_DUE_SOON' },
    });
  }
  return parts.length;
}

/** "Overdue: Inspect landing gear" — once, when a part passes its due time unfinished. */
async function remindOverdue(now: Date): Promise<number> {
  const parts = await claimParts(
    'OverdueRemindedFor',
    `ta.DueUtc <= @now AND ta.DueUtc > DATEADD(HOUR, -${OVERDUE_LOOKBACK_HOURS}, @now)`,
    now,
  );
  for (const [userId, mine] of groupByUser(parts)) {
    const first = mine[0]!;
    void pushService.notifyUsers([userId], {
      title: mine.length === 1 ? 'Task overdue' : `${mine.length} tasks overdue`,
      body:
        mine.length === 1
          ? `"${first.Title}" was due at ${toLocalTime(first.DueUtc)} and isn't done yet.`
          : `${mine.map((p) => `"${p.Title}"`).join(', ')} are past their due time.`,
      data:
        mine.length === 1 ? { type: 'TASK_OVERDUE', taskId: String(first.TaskId) } : { type: 'TASK_OVERDUE' },
    });
  }
  return parts.length;
}

interface OpenShiftRow {
  AttendanceId: number;
  UserId: number;
  WorkDate: Date;
  ShiftEnd: Date;
  Timezone: string | null;
  OnBreak: number;
  Unfinished: number;
}

/**
 * Someone still clocked in a while after their shift end: reminded once to clock out (with how many of today's tasks
 * are unfinished). The 23:59 auto clock-out still closes a forgotten shift.
 */
async function remindClockOut(now: Date): Promise<number[]> {
  const request = await createRequest();
  const open = (
    await request.query<OpenShiftRow>(
      `SELECT a.AttendanceId, a.UserId, a.WorkDate, u.ShiftEnd, a.Timezone,
              CASE WHEN EXISTS (SELECT 1 FROM dbo.AttendanceBreaks b
                                 WHERE b.AttendanceId = a.AttendanceId AND b.EndUtc IS NULL) THEN 1 ELSE 0 END AS OnBreak,
              (SELECT COUNT(*) FROM dbo.TaskAssignees ta
                WHERE ta.UserId = a.UserId AND ta.DueWorkDate <= a.WorkDate AND ${UNFINISHED}) AS Unfinished
         FROM dbo.Attendance a
         JOIN dbo.Users u ON u.UserId = a.UserId
        WHERE a.ClockOutUtc IS NULL AND a.ClockOutRemindedUtc IS NULL AND u.IsActive = 1`,
    )
  ).recordset;

  const reminded: number[] = [];
  for (const shift of open) {
    const end = combineWorkDateAndTime(
      fromDateColumn(shift.WorkDate),
      fromTimeColumn(shift.ShiftEnd),
      shiftTimezone(shift),
    );
    // An overnight shift (end before start) is left to the auto clock-out.
    if (now.getTime() < end.getTime() + CLOCK_OUT_GRACE_MINUTES * 60_000) continue;
    const claim = await createRequest();
    const claimed = await claim
      .input('id', sql.Int, shift.AttendanceId)
      .input('now', sql.DateTime2(0), now)
      .query(
        `UPDATE dbo.Attendance SET ClockOutRemindedUtc = @now
          WHERE AttendanceId = @id AND ClockOutRemindedUtc IS NULL AND ClockOutUtc IS NULL`,
      );
    if (claimed.rowsAffected[0] !== 1) continue;
    reminded.push(shift.UserId);
    const tasks =
      shift.Unfinished === 0
        ? ''
        : ` ${shift.Unfinished} ${shift.Unfinished === 1 ? 'task is' : 'tasks are'} not done yet: finish ${
            shift.Unfinished === 1 ? 'it' : 'them'
          } or carry ${shift.Unfinished === 1 ? 'it' : 'them'} over in your report.`;
    void pushService.notifyUsers(
      [shift.UserId],
      {
        title: shift.OnBreak ? "You're still stepped out" : 'Remember to clock out',
        body: shift.OnBreak
          ? `Your shift ended at ${toLocalTime(end, shiftTimezone(shift))}. Tap Back In or clock out for the day.${tasks}`
          : `Your shift ended at ${toLocalTime(end, shiftTimezone(shift))}. Submit your daily report and clock out.${tasks}`,
        data: { type: 'CLOCK_OUT_REMINDER' },
      },
      { inbox: false },
    );
  }
  return reminded;
}

/** Every 5 minutes: due-soon and overdue task reminders, and clock-out reminders. */
export async function runReminders(now: Date = new Date()): Promise<{
  dueSoon: number;
  overdue: number;
  clockOut: number[];
}> {
  const dueSoon = await remindDueSoon(now);
  const overdue = await remindOverdue(now);
  const clockOut = await remindClockOut(now);
  if (dueSoon + overdue + clockOut.length > 0) {
    logger.info({ dueSoon, overdue, clockOut: clockOut.length }, 'Reminders sent');
  }
  return { dueSoon, overdue, clockOut };
}
