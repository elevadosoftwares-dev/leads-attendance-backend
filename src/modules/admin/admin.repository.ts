import { createRequest, dateParam, sql } from '../../db/pool';
import { officeClause } from '../offices/office-scope';

export interface LiveRow {
  UserId: number;
  Name: string;
  HomeOfficeId: number;
  HomeOfficeName: string;
  /** Where the shift was clocked in (null without a shift, or for old manual entries). */
  ShiftOfficeId: number | null;
  ShiftOfficeName: string | null;
  ClockInUtc: Date | null;
  ClockOutUtc: Date | null;
  IsLate: boolean | null;
  OnLeave: boolean;
  /** `AM`/`PM` when the approved leave covering the date is a half day. */
  LeaveHalfDay: 'AM' | 'PM' | null;
  /** The holiday on the date for the employee's office, if any. */
  HolidayName: string | null;
  /** The date is a Saturday or Sunday that is a day off for the employee's office (not made a working day). */
  WeekendOff: boolean;
  /** The break in progress, when the person has stepped out of an open shift. */
  BreakReason: string | null;
  BreakStartUtc: Date | null;
  /** Minutes of finished breaks in the shift. */
  BreakMinutes: number | null;
}

/**
 * Every active employee (in the given offices, by home office) with their attendance record on `workDate`
 * (if any), whether approved leave covers that date (and if it is a half day), and the holiday for their office.
 */
export async function listLiveRows(
  workDate: string,
  opts: { officeIds?: number[] | null; userId?: number } = {},
): Promise<LiveRow[]> {
  const request = await createRequest();
  const offices = officeClause(request, 'u.OfficeId', opts.officeIds ?? null);
  const result = await request
    .input('date', sql.Date, dateParam(workDate))
    .input('userId', sql.Int, opts.userId ?? null)
    .query<LiveRow>(
      `SELECT u.UserId, u.Name, u.OfficeId AS HomeOfficeId, ho.Name AS HomeOfficeName,
              a.OfficeId AS ShiftOfficeId, so.Name AS ShiftOfficeName,
              a.ClockInUtc, a.ClockOutUtc, a.IsLate, a.BreakMinutes,
              ob.Reason AS BreakReason, ob.StartUtc AS BreakStartUtc,
              CAST(CASE WHEN lv.LeaveId IS NULL THEN 0 ELSE 1 END AS BIT) AS OnLeave, lv.HalfDay AS LeaveHalfDay,
              hol.Name AS HolidayName,
              -- 1900-01-01 was a Monday, so 5 and 6 are Saturday and Sunday (whatever DATEFIRST is).
              CAST(CASE WHEN DATEDIFF(day, '19000101', @date) % 7 >= 5 AND ww.WorkingWeekendId IS NULL
                        THEN 1 ELSE 0 END AS BIT) AS WeekendOff
         FROM dbo.Users u
         OUTER APPLY (
           SELECT TOP (1) l.LeaveId, l.HalfDay FROM dbo.Leaves l
            WHERE l.UserId = u.UserId AND l.Status = N'APPROVED' AND @date BETWEEN l.FromDate AND l.ToDate
         ) lv
         OUTER APPLY (
           -- The office's own holiday first, then one for every office.
           SELECT TOP (1) h.Name FROM dbo.Holidays h
            WHERE h.HolidayDate = @date AND (h.OfficeId = u.OfficeId OR h.OfficeId IS NULL)
            ORDER BY CASE WHEN h.OfficeId IS NULL THEN 1 ELSE 0 END
         ) hol
         OUTER APPLY (
           SELECT TOP (1) w.WorkingWeekendId FROM dbo.WorkingWeekends w
            WHERE w.WorkDate = @date AND (w.OfficeId = u.OfficeId OR w.OfficeId IS NULL)
         ) ww
         JOIN dbo.Offices ho ON ho.OfficeId = u.OfficeId
         LEFT JOIN dbo.Attendance a ON a.UserId = u.UserId AND a.WorkDate = @date
         LEFT JOIN dbo.Offices so ON so.OfficeId = a.OfficeId
         OUTER APPLY (
           SELECT TOP (1) b.Reason, b.StartUtc FROM dbo.AttendanceBreaks b
            WHERE b.AttendanceId = a.AttendanceId AND b.EndUtc IS NULL
         ) ob
        WHERE u.IsActive = 1 AND u.Role = N'EMPLOYEE' AND (@userId IS NULL OR u.UserId = @userId)
          AND ${offices}
        ORDER BY u.Name, u.UserId`,
    );
  return result.recordset;
}

export interface ReportRow {
  ReportId: number;
  UserId: number;
  Name: string;
  Summary: string;
  Blockers: string | null;
  Notes: string | null;
  SubmittedUtc: Date;
  DurationMinutes: number | null;
}

export async function listReports(workDate: string, officeIds: number[] | null): Promise<ReportRow[]> {
  const request = await createRequest();
  const offices = officeClause(request, 'u.OfficeId', officeIds);
  const result = await request.input('date', sql.Date, dateParam(workDate)).query<ReportRow>(
    `SELECT r.ReportId, u.UserId, u.Name, r.Summary, r.Blockers, r.Notes, r.SubmittedUtc,
            CASE WHEN a.ClockOutUtc IS NULL THEN NULL ELSE DATEDIFF(MINUTE, a.ClockInUtc, a.ClockOutUtc) - a.BreakMinutes END
              AS DurationMinutes
       FROM dbo.DailyReports r
       JOIN dbo.Attendance a ON a.AttendanceId = r.AttendanceId
       JOIN dbo.Users u ON u.UserId = r.UserId
      WHERE a.WorkDate = @date AND ${offices}
      ORDER BY r.SubmittedUtc DESC, r.ReportId DESC`,
  );
  return result.recordset;
}
