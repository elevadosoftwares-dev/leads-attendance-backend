import { createRequest, dateParam, sql } from '../../db/pool';
import { officeClause } from '../offices/office-scope';

/** Active employees (by home office in `officeIds`; null = every office), sorted by name. */
export interface ReportPersonRow {
  UserId: number;
  Name: string;
  OfficeId: number;
  OfficeName: string;
}

export async function listEmployees(officeIds: number[] | null): Promise<ReportPersonRow[]> {
  const request = await createRequest();
  const offices = officeClause(request, 'u.OfficeId', officeIds);
  const result = await request.query<ReportPersonRow>(
    `SELECT u.UserId, u.Name, u.OfficeId, o.Name AS OfficeName
       FROM dbo.Users u JOIN dbo.Offices o ON o.OfficeId = u.OfficeId
      WHERE u.IsActive = 1 AND u.Role = N'EMPLOYEE' AND ${offices}
      ORDER BY u.Name, u.UserId`,
  );
  return result.recordset;
}

export interface ReportAttendanceRow {
  UserId: number;
  WorkDate: Date;
  IsLate: boolean;
  Method: 'GEOFENCE' | 'MANUAL';
  /** Null while the shift is open. Time away (breaks) is not counted. */
  Minutes: number | null;
  /** Minutes away on finished breaks. */
  BreakMinutes: number;
  /** Closed for the person because they forgot to clock out. */
  MissedClockOut: boolean;
}

export async function listAttendanceInRange(
  from: string,
  to: string,
  officeIds: number[] | null,
): Promise<ReportAttendanceRow[]> {
  const request = await createRequest();
  const offices = officeClause(request, 'u.OfficeId', officeIds);
  const result = await request
    .input('from', sql.Date, dateParam(from))
    .input('to', sql.Date, dateParam(to))
    .query<ReportAttendanceRow>(
      `SELECT a.UserId, a.WorkDate, a.IsLate, a.Method, a.BreakMinutes, a.MissedClockOut,
              CASE WHEN a.ClockOutUtc IS NULL THEN NULL ELSE DATEDIFF(MINUTE, a.ClockInUtc, a.ClockOutUtc) - a.BreakMinutes END AS Minutes
         FROM dbo.Attendance a JOIN dbo.Users u ON u.UserId = a.UserId
        WHERE a.WorkDate BETWEEN @from AND @to AND u.IsActive = 1 AND u.Role = N'EMPLOYEE' AND ${offices}`,
    );
  return result.recordset;
}

export interface ReportLeaveRow {
  LeaveId: number;
  UserId: number;
  Reason: string;
  FromDate: Date;
  ToDate: Date;
  Status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
  HalfDay: 'AM' | 'PM' | null;
  LeaveTypeCode: string;
  LeaveTypeName: string;
}

/** Leave of any status overlapping [from, to]. */
export async function listLeavesInRange(
  from: string,
  to: string,
  officeIds: number[] | null,
): Promise<ReportLeaveRow[]> {
  const request = await createRequest();
  const offices = officeClause(request, 'u.OfficeId', officeIds);
  const result = await request
    .input('from', sql.Date, dateParam(from))
    .input('to', sql.Date, dateParam(to))
    .query<ReportLeaveRow>(
      `SELECT l.LeaveId, l.UserId, l.FromDate, l.ToDate, l.Status, l.Reason, l.HalfDay,
              lt.Code AS LeaveTypeCode, lt.Name AS LeaveTypeName
         FROM dbo.Leaves l
         JOIN dbo.Users u ON u.UserId = l.UserId
         JOIN dbo.LeaveTypes lt ON lt.LeaveTypeId = l.LeaveTypeId
        WHERE l.FromDate <= @to AND l.ToDate >= @from AND u.IsActive = 1 AND u.Role = N'EMPLOYEE' AND ${offices}`,
    );
  return result.recordset;
}

export interface ReportTaskRow {
  UserId: number;
  Assigned: number;
  /** Marked done and approved (or finished before approvals existed). */
  Completed: number;
  /** Marked done, waiting for an admin's approval. */
  AwaitingApproval: number;
  InProgress: number;
  Todo: number;
  CarriedOver: number;
  Overdue: number;
  CompletedOnTime: number;
}

/** Each employee's own part of the tasks due in [from, to]. */
export async function taskCountsInRange(
  from: string,
  to: string,
  officeIds: number[] | null,
): Promise<ReportTaskRow[]> {
  const request = await createRequest();
  const offices = officeClause(request, 'u.OfficeId', officeIds);
  const result = await request
    .input('from', sql.Date, dateParam(from))
    .input('to', sql.Date, dateParam(to))
    .query<ReportTaskRow>(
      `SELECT ta.UserId,
              COUNT(*) AS Assigned,
              SUM(CASE WHEN ta.Status = N'COMPLETED' AND ISNULL(ta.ReviewStatus, N'APPROVED') = N'APPROVED'
                       THEN 1 ELSE 0 END) AS Completed,
              SUM(CASE WHEN ta.Status = N'COMPLETED' AND ta.ReviewStatus = N'PENDING' THEN 1 ELSE 0 END)
                AS AwaitingApproval,
              SUM(CASE WHEN ta.Status = N'IN_PROGRESS' THEN 1 ELSE 0 END) AS InProgress,
              SUM(CASE WHEN ta.Status = N'TODO' THEN 1 ELSE 0 END) AS Todo,
              SUM(CASE WHEN ta.Status = N'CARRIED_OVER' THEN 1 ELSE 0 END) AS CarriedOver,
              SUM(CASE WHEN ta.Status <> N'COMPLETED' AND ta.DueUtc < SYSUTCDATETIME() THEN 1 ELSE 0 END) AS Overdue,
              SUM(CASE WHEN ta.Status = N'COMPLETED' AND ISNULL(ta.ReviewStatus, N'APPROVED') = N'APPROVED'
                        AND ta.CompletedUtc <= ta.DueUtc THEN 1 ELSE 0 END) AS CompletedOnTime
         FROM dbo.TaskAssignees ta JOIN dbo.Users u ON u.UserId = ta.UserId
        WHERE ta.DueWorkDate BETWEEN @from AND @to AND u.IsActive = 1 AND u.Role = N'EMPLOYEE' AND ${offices}
        GROUP BY ta.UserId`,
    );
  return result.recordset;
}

export interface ReportAttendanceDetailRow extends ReportAttendanceRow {
  ClockInUtc: Date;
  ClockOutUtc: Date | null;
  /** Why an admin entered or last corrected the record. */
  ManualReason: string | null;
  EditReason: string | null;
  /** The office the person clocked in at (null for records made before offices were tracked). */
  SiteName: string | null;
  /** The timezone the shift was recorded under (null for older records). */
  Timezone: string | null;
}

/** Attendance in [from, to] with times, for the day-by-day reports. */
export async function listAttendanceDetailInRange(
  from: string,
  to: string,
  officeIds: number[] | null,
): Promise<ReportAttendanceDetailRow[]> {
  const request = await createRequest();
  const offices = officeClause(request, 'u.OfficeId', officeIds);
  const result = await request
    .input('from', sql.Date, dateParam(from))
    .input('to', sql.Date, dateParam(to))
    .query<ReportAttendanceDetailRow>(
      `SELECT a.UserId, a.WorkDate, a.IsLate, a.Method, a.ClockInUtc, a.ClockOutUtc, a.ManualReason, a.EditReason,
              a.Timezone, a.BreakMinutes, a.MissedClockOut,
              s.Name AS SiteName,
              CASE WHEN a.ClockOutUtc IS NULL THEN NULL ELSE DATEDIFF(MINUTE, a.ClockInUtc, a.ClockOutUtc) - a.BreakMinutes END AS Minutes
         FROM dbo.Attendance a
         JOIN dbo.Users u ON u.UserId = a.UserId
         LEFT JOIN dbo.Offices s ON s.OfficeId = a.OfficeId
        WHERE a.WorkDate BETWEEN @from AND @to AND u.IsActive = 1 AND u.Role = N'EMPLOYEE' AND ${offices}`,
    );
  return result.recordset;
}

export interface ReportAssignmentRow {
  UserId: number;
  TaskId: number;
  Title: string;
  Priority: 'LOW' | 'MEDIUM' | 'HIGH';
  Status: 'TODO' | 'IN_PROGRESS' | 'COMPLETED' | 'CARRIED_OVER';
  DueUtc: Date;
  DueWorkDate: Date;
  CompletedUtc: Date | null;
  ReviewStatus: 'PENDING' | 'APPROVED' | null;
}

/** Each employee's own part of every task due in [from, to], for the day-by-day task report. */
export async function listAssignmentsInRange(
  from: string,
  to: string,
  officeIds: number[] | null,
): Promise<ReportAssignmentRow[]> {
  const request = await createRequest();
  const offices = officeClause(request, 'u.OfficeId', officeIds);
  const result = await request
    .input('from', sql.Date, dateParam(from))
    .input('to', sql.Date, dateParam(to))
    .query<ReportAssignmentRow>(
      `SELECT ta.UserId, ta.TaskId, t.Title, t.Priority, ta.Status, ta.DueUtc, ta.DueWorkDate, ta.CompletedUtc,
              ta.ReviewStatus
         FROM dbo.TaskAssignees ta
         JOIN dbo.Tasks t ON t.TaskId = ta.TaskId
         JOIN dbo.Users u ON u.UserId = ta.UserId
        WHERE ta.DueWorkDate BETWEEN @from AND @to AND u.IsActive = 1 AND u.Role = N'EMPLOYEE' AND ${offices}
        ORDER BY ta.DueUtc, t.TaskId`,
    );
  return result.recordset;
}
