import { bindIntList, createRequest, sql, type Queryable } from '../../db/pool';
import type { LocationFix } from './attendance.repository';

export const BREAK_REASONS = ['PERMISSION', 'LUNCH', 'PERSONAL', 'OFFICIAL'] as const;
export type BreakReason = (typeof BREAK_REASONS)[number];

/** How a break ended: the person came back, clocked out while out, the shift was closed for them, or an admin. */
export type BreakEndedBy = 'BACK_IN' | 'CLOCK_OUT' | 'AUTO' | 'ADMIN';

export interface BreakRow {
  BreakId: number;
  AttendanceId: number;
  UserId: number;
  Reason: BreakReason;
  Note: string | null;
  StartUtc: Date;
  EndUtc: Date | null;
  EndedBy: BreakEndedBy | null;
}

const COLUMNS = 'BreakId, AttendanceId, UserId, Reason, Note, StartUtc, EndUtc, EndedBy';

/** The person's break in progress, if any. `lock` holds it for the rest of the transaction. */
export async function findOpenBreak(
  userId: number,
  db?: Queryable,
  opts: { lock?: boolean } = {},
): Promise<BreakRow | null> {
  const request = await createRequest(db);
  const hint = opts.lock ? 'WITH (UPDLOCK, HOLDLOCK)' : '';
  const result = await request
    .input('userId', sql.Int, userId)
    .query<BreakRow>(
      `SELECT ${COLUMNS} FROM dbo.AttendanceBreaks ${hint} WHERE UserId = @userId AND EndUtc IS NULL`,
    );
  return result.recordset[0] ?? null;
}

export async function insertBreak(
  b: { attendanceId: number; userId: number; reason: BreakReason; note: string | null; startUtc: Date },
  db: Queryable,
): Promise<number> {
  const request = await createRequest(db);
  const result = await request
    .input('attendanceId', sql.Int, b.attendanceId)
    .input('userId', sql.Int, b.userId)
    .input('reason', sql.NVarChar(20), b.reason)
    .input('note', sql.NVarChar(500), b.note)
    .input('start', sql.DateTime2(0), b.startUtc)
    .query<{ BreakId: number }>(
      `INSERT INTO dbo.AttendanceBreaks (AttendanceId, UserId, Reason, Note, StartUtc)
       OUTPUT INSERTED.BreakId
       VALUES (@attendanceId, @userId, @reason, @note, @start)`,
    );
  return result.recordset[0]!.BreakId;
}

/**
 * Ends a break at `endUtc` (never before it started) and adds its minutes to the shift's BreakMinutes, which is
 * taken off the worked time. Elapsed seconds, rounded to the nearest minute (DATEDIFF(MINUTE) counts minute
 * boundaries crossed, so a 40-minute break could read 39 or 41).
 */
export async function endBreak(
  breakId: number,
  endUtc: Date,
  endedBy: BreakEndedBy,
  location: LocationFix | null,
  db: Queryable,
): Promise<void> {
  const request = await createRequest(db);
  await request
    .input('id', sql.Int, breakId)
    .input('end', sql.DateTime2(0), endUtc)
    .input('endedBy', sql.NVarChar(12), endedBy)
    .input('lat', sql.Decimal(9, 6), location?.latitude ?? null)
    .input('lng', sql.Decimal(9, 6), location?.longitude ?? null)
    .input('accuracy', sql.Decimal(9, 2), location?.accuracy ?? null)
    .input('distance', sql.Decimal(12, 2), location?.distanceMeters ?? null)
    .query(
      `UPDATE dbo.AttendanceBreaks
          SET EndUtc = CASE WHEN @end < StartUtc THEN StartUtc ELSE @end END, EndedBy = @endedBy,
              EndLat = @lat, EndLng = @lng, EndAccuracy = @accuracy, EndDistanceMeters = @distance
        WHERE BreakId = @id AND EndUtc IS NULL;
       UPDATE a
          SET BreakMinutes = (SELECT (ISNULL(SUM(DATEDIFF(SECOND, b.StartUtc, b.EndUtc)), 0) + 30) / 60
                                FROM dbo.AttendanceBreaks b
                               WHERE b.AttendanceId = a.AttendanceId AND b.EndUtc IS NOT NULL),
              UpdatedUtc = SYSUTCDATETIME()
         FROM dbo.Attendance a
        WHERE a.AttendanceId = (SELECT AttendanceId FROM dbo.AttendanceBreaks WHERE BreakId = @id)`,
    );
}

/**
 * Recounts a closed shift's BreakMinutes, counting only time away up to its clock-out (after a missed clock-out
 * was closed early, or the clock-out time was corrected).
 */
export async function recountBreakMinutes(attendanceId: number, db?: Queryable): Promise<void> {
  const request = await createRequest(db);
  await request.input('id', sql.Int, attendanceId).query(
    `UPDATE a
        SET BreakMinutes = ISNULL(x.Minutes, 0), UpdatedUtc = SYSUTCDATETIME()
       FROM dbo.Attendance a
       OUTER APPLY (
         SELECT (SUM(DATEDIFF(SECOND, b.StartUtc,
                     CASE WHEN b.EndUtc > s.ClockOutUtc THEN s.ClockOutUtc ELSE b.EndUtc END)) + 30) / 60 AS Minutes
           FROM dbo.AttendanceBreaks b
           JOIN dbo.Attendance s ON s.AttendanceId = b.AttendanceId
          WHERE b.AttendanceId = a.AttendanceId AND b.EndUtc IS NOT NULL AND b.StartUtc < s.ClockOutUtc
       ) x
      WHERE a.AttendanceId = @id AND a.ClockOutUtc IS NOT NULL`,
  );
}

/** Breaks of these shifts, oldest first. */
export async function listBreaks(attendanceIds: number[]): Promise<Map<number, BreakRow[]>> {
  const map = new Map<number, BreakRow[]>();
  if (attendanceIds.length === 0) return map;
  const request = await createRequest();
  const list = bindIntList(request, 'a', [...new Set(attendanceIds)]);
  const result = await request.query<BreakRow>(
    `SELECT ${COLUMNS} FROM dbo.AttendanceBreaks WHERE AttendanceId IN (${list}) ORDER BY StartUtc, BreakId`,
  );
  for (const row of result.recordset) {
    const rows = map.get(row.AttendanceId) ?? [];
    rows.push(row);
    map.set(row.AttendanceId, rows);
  }
  return map;
}
