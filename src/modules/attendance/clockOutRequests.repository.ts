import { bindIntList, createRequest, type Queryable, sql } from '../../db/pool';

export type ClockOutRequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface ClockOutRequestRow {
  RequestId: number;
  AttendanceId: number;
  UserId: number;
  UserName: string;
  OfficeId: number;
  WorkDate: Date;
  ClockInUtc: Date;
  Timezone: string | null;
  RecordedClockOutUtc: Date;
  RequestedClockOutUtc: Date;
  Reason: string;
  Status: ClockOutRequestStatus;
  ReviewedBy: number | null;
  ReviewedByName: string | null;
  ReviewedUtc: Date | null;
  ReviewNote: string | null;
  CreatedUtc: Date;
}

const SELECT = `
  SELECT r.RequestId, r.AttendanceId, r.UserId, u.Name AS UserName, u.OfficeId, a.WorkDate, a.ClockInUtc, a.Timezone,
         r.RecordedClockOutUtc, r.RequestedClockOutUtc, r.Reason, r.Status, r.ReviewedBy, rv.Name AS ReviewedByName,
         r.ReviewedUtc, r.ReviewNote, r.CreatedUtc
    FROM dbo.ClockOutRequests r
    JOIN dbo.Attendance a ON a.AttendanceId = r.AttendanceId
    JOIN dbo.Users u ON u.UserId = r.UserId
    LEFT JOIN dbo.Users rv ON rv.UserId = r.ReviewedBy`;

export async function insertRequest(
  input: { attendanceId: number; userId: number; recorded: Date; requested: Date; reason: string },
  db?: Queryable,
): Promise<number> {
  const request = await createRequest(db);
  const result = await request
    .input('attendanceId', sql.Int, input.attendanceId)
    .input('userId', sql.Int, input.userId)
    .input('recorded', sql.DateTime2(0), input.recorded)
    .input('requested', sql.DateTime2(0), input.requested)
    .input('reason', sql.NVarChar(500), input.reason)
    .query<{ RequestId: number }>(
      `INSERT INTO dbo.ClockOutRequests (AttendanceId, UserId, RecordedClockOutUtc, RequestedClockOutUtc, Reason)
       OUTPUT INSERTED.RequestId
       VALUES (@attendanceId, @userId, @recorded, @requested, @reason)`,
    );
  return result.recordset[0]!.RequestId;
}

export async function findRequest(requestId: number, db?: Queryable): Promise<ClockOutRequestRow | null> {
  const request = await createRequest(db);
  const result = await request
    .input('id', sql.Int, requestId)
    .query<ClockOutRequestRow>(`${SELECT} WHERE r.RequestId = @id`);
  return result.recordset[0] ?? null;
}

/** The latest request for each of these shifts. */
export async function latestForAttendance(attendanceIds: number[]): Promise<Map<number, ClockOutRequestRow>> {
  const map = new Map<number, ClockOutRequestRow>();
  if (attendanceIds.length === 0) return map;
  const request = await createRequest();
  const list = bindIntList(request, 'att', [...new Set(attendanceIds)]);
  const result = await request.query<ClockOutRequestRow>(
    `${SELECT} WHERE r.AttendanceId IN (${list}) ORDER BY r.CreatedUtc DESC, r.RequestId DESC`,
  );
  for (const row of result.recordset) if (!map.has(row.AttendanceId)) map.set(row.AttendanceId, row);
  return map;
}

/** Requests with this status from people whose home office is one of `officeIds` (null: every office). */
export async function listRequests(
  status: ClockOutRequestStatus,
  officeIds: number[] | null,
): Promise<ClockOutRequestRow[]> {
  if (officeIds !== null && officeIds.length === 0) return [];
  const request = await createRequest();
  request.input('status', sql.NVarChar(10), status);
  const offices =
    officeIds === null ? '1 = 1' : `u.OfficeId IN (${bindIntList(request, 'office', officeIds)})`;
  const order = status === 'PENDING' ? 'r.CreatedUtc ASC' : 'r.ReviewedUtc DESC';
  const result = await request.query<ClockOutRequestRow>(
    `${SELECT} WHERE r.Status = @status AND ${offices} ORDER BY ${order}, r.RequestId`,
  );
  return result.recordset;
}

/** Decides a waiting request; false when it was no longer waiting. */
export async function decideRequest(
  requestId: number,
  status: Exclude<ClockOutRequestStatus, 'PENDING'>,
  reviewedBy: number,
  note: string | null,
  db?: Queryable,
): Promise<boolean> {
  const request = await createRequest(db);
  const result = await request
    .input('id', sql.Int, requestId)
    .input('status', sql.NVarChar(10), status)
    .input('by', sql.Int, reviewedBy)
    .input('note', sql.NVarChar(500), note)
    .query(
      `UPDATE dbo.ClockOutRequests
          SET Status = @status, ReviewedBy = @by, ReviewedUtc = SYSUTCDATETIME(), ReviewNote = @note
        WHERE RequestId = @id AND Status = N'PENDING'`,
    );
  return result.rowsAffected[0] === 1;
}

/** The person's latest missed clock-out on or after `fromDate`, if any. */
export async function latestMissedShiftId(userId: number, fromDate: Date): Promise<number | null> {
  const request = await createRequest();
  const result = await request
    .input('userId', sql.Int, userId)
    .input('from', sql.Date, fromDate)
    .query<{ AttendanceId: number }>(
      `SELECT TOP (1) AttendanceId FROM dbo.Attendance
        WHERE UserId = @userId AND MissedClockOut = 1 AND ClockOutUtc IS NOT NULL AND WorkDate >= @from
        ORDER BY WorkDate DESC, AttendanceId DESC`,
    );
  return result.recordset[0]?.AttendanceId ?? null;
}
