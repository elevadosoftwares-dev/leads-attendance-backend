import { createRequest, dateParam, sql, type Queryable } from '../../db/pool';
import type { StoredDevice } from './device.repository';

export interface AttendanceRow {
  AttendanceId: number;
  UserId: number;
  WorkDate: Date;
  ClockInUtc: Date;
  ClockOutUtc: Date | null;
  DurationMinutes: number | null;
  Method: 'GEOFENCE' | 'MANUAL';
  IsLate: boolean;
  InDistanceMeters: number | null;
  OfficeId: number | null;
  OfficeName: string | null;
  ManualReason: string | null;
  EditedBy: number | null;
  EditedByName: string | null;
  EditedUtc: Date | null;
  EditReason: string | null;
  /** The company timezone the shift was recorded under; null for older records (use the current one). */
  Timezone: string | null;
  /** The phone clocked in and out on (hash, as the app named it); null for older and manual records. */
  InDeviceHash: string | null;
  InDeviceName: string | null;
  InDevicePlatform: string | null;
  InDeviceCheck: DeviceCheck | null;
  OutDeviceHash: string | null;
  OutDeviceName: string | null;
  OutDevicePlatform: string | null;
  /** Minutes of finished breaks (taken off the worked time). */
  BreakMinutes: number;
  /** The break in progress, if the person has stepped out. */
  OpenBreakReason: string | null;
  OpenBreakNote: string | null;
  OpenBreakStartUtc: Date | null;
  /** Closed for the person because they forgot to clock out (see migration 017). */
  MissedClockOut: boolean;
}

/** How a clock-in phone compared with the person's registered phone (see migration 014). */
export type DeviceCheck = 'MATCH' | 'REGISTERED' | 'MISMATCH' | 'OTHER_USER' | 'MISSING';

const ATTENDANCE_COLUMNS = `
  a.AttendanceId, a.UserId, a.WorkDate, a.ClockInUtc, a.ClockOutUtc,
  CASE WHEN a.ClockOutUtc IS NULL THEN NULL ELSE DATEDIFF(MINUTE, a.ClockInUtc, a.ClockOutUtc) - a.BreakMinutes END AS DurationMinutes,
  a.Method, a.IsLate, a.InDistanceMeters, a.OfficeId,
  (SELECT o.Name FROM dbo.Offices o WHERE o.OfficeId = a.OfficeId) AS OfficeName,
  a.ManualReason, a.EditedBy, a.EditedUtc, a.EditReason, a.Timezone,
  a.InDeviceHash, a.InDeviceName, a.InDevicePlatform, a.InDeviceCheck,
  a.OutDeviceHash, a.OutDeviceName, a.OutDevicePlatform, a.BreakMinutes, a.MissedClockOut,
  (SELECT b.Reason FROM dbo.AttendanceBreaks b WHERE b.AttendanceId = a.AttendanceId AND b.EndUtc IS NULL) AS OpenBreakReason,
  (SELECT b.Note FROM dbo.AttendanceBreaks b WHERE b.AttendanceId = a.AttendanceId AND b.EndUtc IS NULL) AS OpenBreakNote,
  (SELECT b.StartUtc FROM dbo.AttendanceBreaks b WHERE b.AttendanceId = a.AttendanceId AND b.EndUtc IS NULL) AS OpenBreakStartUtc,
  (SELECT e.Name FROM dbo.Users e WHERE e.UserId = a.EditedBy) AS EditedByName`;

/** The user's open shift, if any. `lock` takes an update lock for the rest of the transaction. */
export async function findOpenShift(
  userId: number,
  db?: Queryable,
  opts: { lock?: boolean } = {},
): Promise<AttendanceRow | null> {
  const request = await createRequest(db);
  const hint = opts.lock ? 'WITH (UPDLOCK, HOLDLOCK)' : '';
  const result = await request
    .input('userId', sql.Int, userId)
    .query<AttendanceRow>(
      `SELECT ${ATTENDANCE_COLUMNS} FROM dbo.Attendance a ${hint} WHERE a.UserId = @userId AND a.ClockOutUtc IS NULL`,
    );
  return result.recordset[0] ?? null;
}

export async function findAttendanceByUserAndDate(
  userId: number,
  workDate: string,
  db?: Queryable,
): Promise<AttendanceRow | null> {
  const request = await createRequest(db);
  const result = await request
    .input('userId', sql.Int, userId)
    .input('workDate', sql.Date, dateParam(workDate))
    .query<AttendanceRow>(
      `SELECT ${ATTENDANCE_COLUMNS} FROM dbo.Attendance a WHERE a.UserId = @userId AND a.WorkDate = @workDate`,
    );
  return result.recordset[0] ?? null;
}

export async function findAttendanceById(
  attendanceId: number,
  db?: Queryable,
): Promise<AttendanceRow | null> {
  const request = await createRequest(db);
  const result = await request
    .input('id', sql.Int, attendanceId)
    .query<AttendanceRow>(`SELECT ${ATTENDANCE_COLUMNS} FROM dbo.Attendance a WHERE a.AttendanceId = @id`);
  return result.recordset[0] ?? null;
}

export interface LocationFix {
  latitude: number;
  longitude: number;
  accuracy: number;
  distanceMeters: number;
}

export async function insertGeofenceClockIn(
  userId: number,
  officeId: number,
  workDate: string,
  clockInUtc: Date,
  isLate: boolean,
  location: LocationFix,
  timezone: string,
  device: { device: StoredDevice | null; check: DeviceCheck },
): Promise<number> {
  const request = await createRequest();
  const result = await request
    .input('userId', sql.Int, userId)
    .input('workDate', sql.Date, dateParam(workDate))
    .input('clockIn', sql.DateTime2(0), clockInUtc)
    .input('lat', sql.Decimal(9, 6), location.latitude)
    .input('lng', sql.Decimal(9, 6), location.longitude)
    .input('accuracy', sql.Decimal(9, 2), location.accuracy)
    .input('distance', sql.Decimal(12, 2), location.distanceMeters)
    .input('isLate', sql.Bit, isLate)
    .input('officeId', sql.Int, officeId)
    .input('timezone', sql.NVarChar(64), timezone)
    .input('deviceHash', sql.Char(64), device.device?.hash ?? null)
    .input('deviceName', sql.NVarChar(100), device.device?.name ?? null)
    .input('devicePlatform', sql.NVarChar(10), device.device?.platform ?? null)
    .input('deviceCheck', sql.NVarChar(12), device.check)
    .query<{ AttendanceId: number }>(
      `INSERT INTO dbo.Attendance (UserId, OfficeId, WorkDate, ClockInUtc, InLat, InLng, InAccuracy, InDistanceMeters,
                                   Method, IsLate, Timezone, InDeviceHash, InDeviceName, InDevicePlatform,
                                   InDeviceCheck)
       OUTPUT INSERTED.AttendanceId
       VALUES (@userId, @officeId, @workDate, @clockIn, @lat, @lng, @accuracy, @distance, N'GEOFENCE', @isLate,
               @timezone, @deviceHash, @deviceName, @devicePlatform, @deviceCheck)`,
    );
  return result.recordset[0]!.AttendanceId;
}

export async function closeShift(
  attendanceId: number,
  clockOutUtc: Date,
  location: LocationFix | null,
  db?: Queryable,
  device: StoredDevice | null = null,
): Promise<void> {
  const request = await createRequest(db);
  await request
    .input('id', sql.Int, attendanceId)
    .input('deviceHash', sql.Char(64), device?.hash ?? null)
    .input('deviceName', sql.NVarChar(100), device?.name ?? null)
    .input('devicePlatform', sql.NVarChar(10), device?.platform ?? null)
    .input('clockOut', sql.DateTime2(0), clockOutUtc)
    .input('lat', sql.Decimal(9, 6), location?.latitude ?? null)
    .input('lng', sql.Decimal(9, 6), location?.longitude ?? null)
    .input('accuracy', sql.Decimal(9, 2), location?.accuracy ?? null)
    .input('distance', sql.Decimal(12, 2), location?.distanceMeters ?? null)
    .query(
      `UPDATE dbo.Attendance
          SET ClockOutUtc = @clockOut, OutLat = @lat, OutLng = @lng, OutAccuracy = @accuracy,
              OutDistanceMeters = @distance, OutDeviceHash = @deviceHash, OutDeviceName = @deviceName,
              OutDevicePlatform = @devicePlatform, UpdatedUtc = SYSUTCDATETIME()
        WHERE AttendanceId = @id AND ClockOutUtc IS NULL`,
    );
}

export interface ManualAttendance {
  userId: number;
  officeId: number;
  workDate: string;
  clockInUtc: Date;
  clockOutUtc: Date | null;
  isLate: boolean;
  reason: string;
  createdBy: number;
  timezone: string;
}

export async function insertManualAttendance(record: ManualAttendance, db?: Queryable): Promise<number> {
  const request = await createRequest(db);
  const result = await request
    .input('userId', sql.Int, record.userId)
    .input('workDate', sql.Date, dateParam(record.workDate))
    .input('clockIn', sql.DateTime2(0), record.clockInUtc)
    .input('clockOut', sql.DateTime2(0), record.clockOutUtc)
    .input('isLate', sql.Bit, record.isLate)
    .input('reason', sql.NVarChar(500), record.reason)
    .input('createdBy', sql.Int, record.createdBy)
    .input('officeId', sql.Int, record.officeId)
    .input('timezone', sql.NVarChar(64), record.timezone)
    .query<{ AttendanceId: number }>(
      `INSERT INTO dbo.Attendance (UserId, OfficeId, WorkDate, ClockInUtc, ClockOutUtc, Method, IsLate, ManualReason,
                                   CreatedBy, Timezone)
       OUTPUT INSERTED.AttendanceId
       VALUES (@userId, @officeId, @workDate, @clockIn, @clockOut, N'MANUAL', @isLate, @reason, @createdBy,
               @timezone)`,
    );
  return result.recordset[0]!.AttendanceId;
}

export interface DailyReportInput {
  attendanceId: number;
  userId: number;
  summary: string;
  blockers: string | null;
  notes: string | null;
  submittedUtc: Date;
}

export async function insertDailyReport(report: DailyReportInput, db?: Queryable): Promise<number> {
  const request = await createRequest(db);
  const result = await request
    .input('attendanceId', sql.Int, report.attendanceId)
    .input('userId', sql.Int, report.userId)
    .input('summary', sql.NVarChar(2000), report.summary)
    .input('blockers', sql.NVarChar(2000), report.blockers)
    .input('notes', sql.NVarChar(2000), report.notes)
    .input('submitted', sql.DateTime2(0), report.submittedUtc)
    .query<{ ReportId: number }>(
      `INSERT INTO dbo.DailyReports (AttendanceId, UserId, Summary, Blockers, Notes, SubmittedUtc)
       OUTPUT INSERTED.ReportId
       VALUES (@attendanceId, @userId, @summary, @blockers, @notes, @submitted)`,
    );
  return result.recordset[0]!.ReportId;
}

export interface HistoryRow extends AttendanceRow {
  TasksTotal: number;
  TasksCompleted: number;
}

export async function listHistory(userId: number, from: string, to: string): Promise<HistoryRow[]> {
  const request = await createRequest();
  const result = await request
    .input('userId', sql.Int, userId)
    .input('from', sql.Date, dateParam(from))
    .input('to', sql.Date, dateParam(to))
    .query<HistoryRow>(
      `SELECT ${ATTENDANCE_COLUMNS}, ISNULL(t.Total, 0) AS TasksTotal, ISNULL(t.Completed, 0) AS TasksCompleted
         FROM dbo.Attendance a
         OUTER APPLY (
           SELECT COUNT(*) AS Total, SUM(CASE WHEN tk.Status = N'COMPLETED' THEN 1 ELSE 0 END) AS Completed
             FROM dbo.TaskAssignees tk
            WHERE tk.UserId = a.UserId AND tk.DueWorkDate = a.WorkDate
         ) t
        WHERE a.UserId = @userId AND a.WorkDate BETWEEN @from AND @to
        ORDER BY a.WorkDate DESC`,
    );
  return result.recordset;
}

/** Open shifts whose work date is on or before `workDate` (for the auto clock-out job). */
/** Flags a shift that was closed for the person because they forgot to clock out. */
export async function markMissedClockOut(attendanceId: number, db?: Queryable): Promise<void> {
  const request = await createRequest(db);
  await request
    .input('id', sql.Int, attendanceId)
    .query(
      'UPDATE dbo.Attendance SET MissedClockOut = 1, UpdatedUtc = SYSUTCDATETIME() WHERE AttendanceId = @id',
    );
}

export async function listOpenShiftsUpTo(workDate: string): Promise<AttendanceRow[]> {
  const request = await createRequest();
  const result = await request
    .input('workDate', sql.Date, dateParam(workDate))
    .query<AttendanceRow>(
      `SELECT ${ATTENDANCE_COLUMNS} FROM dbo.Attendance a WHERE a.ClockOutUtc IS NULL AND a.WorkDate <= @workDate`,
    );
  return result.recordset;
}

export async function hasDailyReport(attendanceId: number, db?: Queryable): Promise<boolean> {
  const request = await createRequest(db);
  const result = await request
    .input('id', sql.Int, attendanceId)
    .query<{ n: number }>('SELECT COUNT(*) AS n FROM dbo.DailyReports WHERE AttendanceId = @id');
  return result.recordset[0]!.n > 0;
}

export interface AttendanceCorrection {
  clockInUtc: Date;
  clockOutUtc: Date | null;
  isLate: boolean;
  editedBy: number;
  reason: string;
}

/** An admin's correction of the times; the latest correction is kept on the row. */
export async function updateAttendanceTimes(
  attendanceId: number,
  change: AttendanceCorrection,
  db?: Queryable,
): Promise<void> {
  const request = await createRequest(db);
  await request
    .input('id', sql.Int, attendanceId)
    .input('clockIn', sql.DateTime2(0), change.clockInUtc)
    .input('clockOut', sql.DateTime2(0), change.clockOutUtc)
    .input('isLate', sql.Bit, change.isLate)
    .input('editedBy', sql.Int, change.editedBy)
    .input('reason', sql.NVarChar(500), change.reason)
    .query(
      `UPDATE dbo.Attendance
          SET ClockInUtc = @clockIn, ClockOutUtc = @clockOut, IsLate = @isLate,
              EditedBy = @editedBy, EditedUtc = SYSUTCDATETIME(), EditReason = @reason, UpdatedUtc = SYSUTCDATETIME()
        WHERE AttendanceId = @id`,
    );
}

/** Deletes an attendance record together with its daily report. */
export async function deleteAttendance(attendanceId: number, db?: Queryable): Promise<void> {
  const request = await createRequest(db);
  await request.input('id', sql.Int, attendanceId).query(
    `DELETE FROM dbo.DailyReports WHERE AttendanceId = @id;
       DELETE FROM dbo.Attendance WHERE AttendanceId = @id;`,
  );
}
